import { Route, type PipelineBus } from "./pipeline-bus.js";
import type {
  VadAudioPacket,
  VadSpeechActivityPacket,
  VadSpeechEndedPacket,
  VadSpeechStartedPacket,
} from "./packets.js";
import { PrimarySpeakerGate } from "./primary-speaker-gate.js";
import { TtsPlayoutClock } from "./tts-playout-clock.js";
import { TimerScheduler, type Scheduler } from "./scheduler.js";
import * as make from "./packet-factories.js";

const PROVIDER_INTERRUPT_TIMER = "turn_arbiter.provider_interrupt";

type TurnInterruptionState =
  | { kind: "idle" }
  | {
      kind: "pending";
      userContextId: string;
      interruptedContextId: string;
      firstSpeechMs: number;
      awaitingAudio: boolean;
    };

type PendingTurnInterruption = Extract<TurnInterruptionState, { kind: "pending" }>;

const BACKCHANNELS = new Set([
  "yeah",
  "yep",
  "yup",
  "uh huh",
  "uhhuh",
  "uh-huh",
  "mhm",
  "mm hmm",
  "mm-hmm",
  "mmhmm",
  "okay",
  "ok",
  "right",
  "sure",
  "uh",
  "um",
  "hmm",
  "i see",
  "got it",
  "gotcha",
  "oh",
]);

export function isBackchannel(text: string): boolean {
  const norm = text
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, "")
    .trim()
    .replace(/\s+/g, " ");
  if (!norm) return false;
  return BACKCHANNELS.has(norm);
}

export function isAcknowledgement(text: string, phrases: readonly string[]): boolean {
  const norm = text
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, "")
    .trim()
    .replace(/\s+/g, " ");
  if (!norm) return false;
  return phrases.some((p) => {
    const pNorm = p
      .toLowerCase()
      .replace(/[^a-z\s'-]/g, "")
      .trim()
      .replace(/\s+/g, " ");
    return pNorm === norm;
  });
}

export interface TurnArbiterDeps {
  readonly bus: PipelineBus;
  readonly primarySpeakerGate: PrimarySpeakerGate;
  readonly ttsPlayout: TtsPlayoutClock;
  readonly minInterruptionMs: number;
  readonly onInterrupt?: (interruptedContextId: string, source: "vad") => void;
  readonly pauseThenResolveBargeIn?: boolean;
  readonly scheduler?: Scheduler;
}

export class TurnArbiter {
  private turnInterruption: TurnInterruptionState = { kind: "idle" };
  private latestInterimText = "";
  private latestInterimConfidence: number | null = null;
  private ducked = false;
  private localSpeechContextId: string | null = null;
  private readonly scheduler: Scheduler;

  constructor(private readonly deps: TurnArbiterDeps) {
    this.scheduler = deps.scheduler ?? new TimerScheduler();
  }

  noteInterimEvidence(text: string, confidence?: number): void {
    this.latestInterimText = text;
    this.latestInterimConfidence = typeof confidence === "number" ? confidence : null;
  }

  onSpeechStarted(pkt: VadSpeechStartedPacket, interruptedContextId: string): void {
    const { minInterruptionMs, bus, primarySpeakerGate } = this.deps;
    this.localSpeechContextId = pkt.contextId;

    if (this.pendingFor(pkt.contextId)) return;

    if (minInterruptionMs <= 0) {
      if (this.shouldDeferImmediateBargeInForSpeakerGate()) {
        this.resetInterimEvidence();
        this.transitionToPending(pkt, interruptedContextId, true);
        return;
      }
      bus.push(Route.Background, make.metric(interruptedContextId, "vaqi.interruption", "1"));
      this.decideInterrupt(interruptedContextId);
      return;
    }

    this.resetInterimEvidence();
    this.transitionToPending(pkt, interruptedContextId, false);
  }

  onSpeechActivity(pkt: VadSpeechActivityPacket): void {
    const pending = this.pendingFor(pkt.contextId);
    if (!pending) return;
    if (pkt.timestampMs - pending.firstSpeechMs < this.deps.minInterruptionMs) return;
    this.tryCommit(pkt.timestampMs);
  }

  onProviderSttEvidence(userContextId: string, timestampMs: number, interruptedContextId: string): void {
    const state = this.turnInterruption;
    if (state.kind === "pending") {
      if (state.userContextId !== userContextId) return;
      this.tryCommit(timestampMs);
      return;
    }
    const evidence = { contextId: userContextId, timestampMs };
    const { minInterruptionMs } = this.deps;
    if (minInterruptionMs <= 0) {
      const awaitingAudio = this.shouldDeferImmediateBargeInForSpeakerGate();
      this.transitionToPending(evidence, interruptedContextId, awaitingAudio);
      if (!awaitingAudio) this.tryCommit(timestampMs);
      return;
    }
    this.transitionToPending(evidence, interruptedContextId, false);
    this.scheduler.schedule(PROVIDER_INTERRUPT_TIMER, minInterruptionMs, () => {
      const pending = this.pendingFor(userContextId);
      if (!pending) return;
      this.tryCommit(pending.firstSpeechMs + minInterruptionMs, (id) => this.emitInterruptDetected(id));
    });
  }

  onSpeechEnded(pkt: VadSpeechEndedPacket, hasActiveTts: boolean): void {
    this.localSpeechContextId = null;
    const pending = this.pendingFor(pkt.contextId);
    if (pending) {
      const durationMs = pkt.timestampMs - pending.firstSpeechMs;
      if (durationMs >= this.deps.minInterruptionMs) {
        if (
          this.deps.primarySpeakerGate.isEnabled() &&
          this.deps.primarySpeakerGate.hasProfile() &&
          !this.deps.primarySpeakerGate.shouldCommitBargeIn(pending.userContextId)
        ) {
          this.suppress(pending, "interrupt.suppressed_non_primary", durationMs);
        } else {
          this.tryCommit(pkt.timestampMs);
        }
      } else {
        this.suppress(pending, "interrupt.suppressed_short_speech", durationMs);
      }
      return;
    }

    if (!hasActiveTts) {
      this.deps.primarySpeakerGate.lockProfileFromFirstTurn();
    }
  }

  observeBargeInAudio(pkt: VadAudioPacket): boolean {
    const pending = this.pendingFor(pkt.contextId);
    if (!pending) return false;

    this.deps.primarySpeakerGate.observeBargeInChunk(pkt.audio);
    if (pending.awaitingAudio) {
      this.setAwaitingAudio(false);
      this.tryCommit(pkt.timestampMs);
    }
    return true;
  }

  emitInterruptDetected(interruptedContextId: string): void {
    this.deps.bus.push(Route.Critical, make.interruptDetected(interruptedContextId, Date.now(), "vad"));
  }

  commitClientInterrupt(interruptedContextId: string): void {
    if (!this.deps.ttsPlayout.isActive(interruptedContextId)) return;
    this.cancelProviderTimer();
    this.turnInterruption = { kind: "idle" };
    this.ducked = false;
    this.deps.primarySpeakerGate.resetBargeInWindow();
    this.deps.bus.push(Route.Background, make.metric(interruptedContextId, "interrupt.committed_after_ms", "0"));
    this.deps.bus.push(Route.Background, make.metric(interruptedContextId, "vaqi.interruption", "1"));
    this.deps.bus.push(Route.Background, make.metric(interruptedContextId, "interrupt.latency_ms", "0"));
    this.deps.bus.push(Route.Critical, make.interruptDetected(interruptedContextId, Date.now(), "client"));
  }

  clear(): void {
    this.cancelProviderTimer();
    this.turnInterruption = { kind: "idle" };
    this.resetInterimEvidence();
    this.ducked = false;
  }

  private cancelProviderTimer(): void {
    this.scheduler.cancel(PROVIDER_INTERRUPT_TIMER);
  }

  private resetInterimEvidence(): void {
    this.latestInterimText = "";
    this.latestInterimConfidence = null;
  }

  private pendingFor(userContextId: string): PendingTurnInterruption | null {
    const state = this.turnInterruption;
    if (state.kind !== "pending" || state.userContextId !== userContextId) return null;
    return state;
  }

  private transitionToPending(
    pkt: Pick<VadSpeechStartedPacket, "contextId" | "timestampMs">,
    interruptedContextId: string,
    awaitingAudio: boolean,
  ): void {
    this.cancelProviderTimer();
    this.deps.primarySpeakerGate.beginBargeInWindow();
    this.turnInterruption = {
      kind: "pending",
      userContextId: pkt.contextId,
      interruptedContextId,
      firstSpeechMs: pkt.timestampMs,
      awaitingAudio,
    };
    if (this.deps.pauseThenResolveBargeIn && this.deps.ttsPlayout.isActive(interruptedContextId) && !this.ducked) {
      this.deps.bus.push(Route.Main, make.interactionDuck(interruptedContextId, pkt.timestampMs));
      this.ducked = true;
    }
  }

  private setAwaitingAudio(awaitingAudio: boolean): void {
    const state = this.turnInterruption;
    if (state.kind !== "pending") return;
    this.turnInterruption = { ...state, awaitingAudio };
  }

  private shouldDeferImmediateBargeInForSpeakerGate(): boolean {
    const gate = this.deps.primarySpeakerGate;
    return gate.isEnabled() && gate.hasProfile();
  }

  private tryCommit(
    nowMs: number,
    interrupt: (interruptedContextId: string) => void = (id) => this.decideInterrupt(id),
  ): void {
    const pending = this.turnInterruption.kind === "pending" ? this.turnInterruption : null;
    if (!pending) return;
    if (nowMs - pending.firstSpeechMs < this.deps.minInterruptionMs) return;

    const gate = this.deps.primarySpeakerGate;
    if (gate.isEnabled() && gate.hasProfile() && !gate.shouldCommitBargeIn(pending.userContextId)) {
      this.suppress(pending, "interrupt.suppressed_non_primary", nowMs - pending.firstSpeechMs);
      return;
    }

    const sustainedMs = nowMs - pending.firstSpeechMs;
    if (this.latestInterimConfidence !== null && this.latestInterimConfidence < 0.5) {
      this.suppress(pending, "interrupt.suppressed_low_confidence", sustainedMs);
      return;
    }
    if (this.latestInterimText && isBackchannel(this.latestInterimText)) {
      this.suppress(pending, "interrupt.suppressed_backchannel", sustainedMs);
      return;
    }
    this.cancelProviderTimer();
    this.turnInterruption = { kind: "idle" };
    gate.resetBargeInWindow();
    const wasDucked = this.ducked;
    this.ducked = false;

    const { bus, ttsPlayout } = this.deps;
    if (!ttsPlayout.isActive(pending.interruptedContextId)) {
      if (wasDucked) bus.push(Route.Main, make.interactionResume(pending.interruptedContextId, nowMs));
      this.resetInterimEvidence();
      bus.push(
        Route.Background,
        make.metric(pending.interruptedContextId, "interrupt.gate_resolved_after_tts_end", String(sustainedMs)),
      );
      return;
    }

    bus.push(
      Route.Background,
      make.metric(pending.interruptedContextId, "interrupt.committed_after_ms", String(sustainedMs)),
    );
    bus.push(Route.Background, make.metric(pending.interruptedContextId, "vaqi.interruption", "1"));
    bus.push(
      Route.Background,
      make.metric(pending.interruptedContextId, "interrupt.latency_ms", String(sustainedMs)),
    );
    interrupt(pending.interruptedContextId);
    this.resetInterimEvidence();
  }

  private decideInterrupt(interruptedContextId: string): void {
    if (this.deps.onInterrupt) {
      this.deps.onInterrupt(interruptedContextId, "vad");
      return;
    }
    this.emitInterruptDetected(interruptedContextId);
  }

  private suppress(
    pending: PendingTurnInterruption,
    metricName: string,
    durationMs: number,
  ): void {
    this.cancelProviderTimer();
    const stillSpeaking = this.localSpeechContextId === pending.userContextId;
    if (metricName === "interrupt.suppressed_non_primary" && stillSpeaking) {
      this.deps.primarySpeakerGate.beginBargeInWindow();
      this.turnInterruption = { ...pending };
    } else {
      this.turnInterruption = { kind: "idle" };
      this.deps.primarySpeakerGate.resetBargeInWindow();
      if (this.ducked) {
        this.deps.bus.push(Route.Main, make.interactionResume(pending.interruptedContextId, Date.now()));
        this.ducked = false;
      }
    }
    this.deps.bus.push(
      Route.Background,
      make.metric(pending.interruptedContextId, metricName, String(durationMs)),
    );
    this.resetInterimEvidence();
  }
}

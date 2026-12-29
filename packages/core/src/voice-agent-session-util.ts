import type { AudioEncoding } from "./media-plane.js";
import { Route, type PipelineBus } from "./pipeline-bus.js";
import type { SttResultPacket } from "./packets.js";
import { ErrorCategory, SessionState } from "./packets.js";
import type { VoicePlugin } from "./plugin-contract.js";
import { DeadlineTimer, TimerScheduler, type Scheduler } from "./scheduler.js";
import { TtsPlayoutClock } from "./tts-playout-clock.js";
import { audioBytesPerSample } from "./audio-envelope.js";
import * as make from "./packet-factories.js";

export function estimateAudioDurationMs(audio: Uint8Array, sampleRate: number, encoding: AudioEncoding): number {
  return (audio.length / audioBytesPerSample(encoding) / sampleRate) * 1000;
}

export function requireTtsAudioSampleRate(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error("tts.audio sampleRateHz must be a positive integer");
  }
  return value;
}

export function languageFromTranscripts(transcripts: readonly SttResultPacket[]): string {
  for (const transcript of transcripts) {
    if (transcript.language) {
      return transcript.language;
    }
  }
  return "";
}

interface ForceFinalizableSttPlugin extends VoicePlugin {
  forceFinalize(contextId?: string): void;
}

export function findForceFinalizableSttPlugin(
  plugins: ReadonlyMap<string, VoicePlugin>,
): ForceFinalizableSttPlugin | null {
  for (const name of ["stt", "deepgram"]) {
    const plugin = plugins.get(name);
    if (isForceFinalizableSttPlugin(plugin)) {
      return plugin;
    }
  }

  for (const plugin of plugins.values()) {
    if (isForceFinalizableSttPlugin(plugin)) {
      return plugin;
    }
  }

  return null;
}

function isForceFinalizableSttPlugin(
  plugin: VoicePlugin | undefined,
): plugin is ForceFinalizableSttPlugin {
  return (
    typeof plugin === "object" &&
    plugin !== null &&
    "forceFinalize" in plugin &&
    typeof plugin.forceFinalize === "function"
  );
}

const UNFINISHED_WORDS_LIMIT_MS = 5_000;

export interface VoiceSessionWatchdogsDeps {
  readonly bus: PipelineBus;
  readonly plugins: ReadonlyMap<string, VoicePlugin>;
  readonly ttsPlayout: TtsPlayoutClock;
  readonly sttForceFinalizeTimeoutMs: number;
  readonly vaqiMissedResponseMs: number;
  readonly ttsStallMs: number;
  readonly inputCadenceTimeoutMs: number;
  readonly getSessionState: () => SessionState;
  readonly isGenerationInterrupted: (contextId: string) => boolean;
  readonly isGenerating: (contextId: string) => boolean;
  readonly onVaqiMissedResponseFired: (contextId: string) => void;
  readonly onWordsLeftUnfinished: () => void;
  readonly scheduler?: Scheduler;
  readonly now?: () => number;
}

export class VoiceSessionWatchdogs {
  private readonly scheduler: Scheduler;
  private readonly sttForceFinalize: DeadlineTimer;
  private readonly ttsStall: DeadlineTimer;
  private readonly inputCadence: DeadlineTimer;
  private pendingSttContextId = "";
  private hasUnfinishedWords = false;
  private readonly forceFinalizedContexts = new Set<string>();
  private vaqiMissedResponseScheduled = false;
  private vaqiMissedResponseContextId = "";
  private vaqiMissedResponseStartMs = 0;
  private ttsStallContextId = "";
  private inputCadenceContextId = "";

  constructor(private readonly deps: VoiceSessionWatchdogsDeps) {
    this.scheduler = deps.scheduler ?? new TimerScheduler();
    const now = deps.now ?? (() => Date.now());
    this.sttForceFinalize = new DeadlineTimer(this.scheduler, "voice.watchdog.stt_force_finalize", now, () =>
      this.fireSttForceFinalize(),
    );
    this.ttsStall = new DeadlineTimer(this.scheduler, "voice.watchdog.tts_stall", now, () => this.fireTtsStall());
    this.inputCadence = new DeadlineTimer(this.scheduler, "voice.watchdog.input_cadence", now, () =>
      this.fireInputCadenceStall(),
    );
  }

  dispose(): void {
    this.clearSttForceFinalize();
    this.clearVaqiMissedResponseTimer();
    this.clearTtsStallTimer();
    this.clearInputCadenceWatchdog();
    this.forceFinalizedContexts.clear();
  }

  noteUnfinishedWords(contextId: string): void {
    this.hasUnfinishedWords = true;
    this.armSttForceFinalize(contextId, Math.min(UNFINISHED_WORDS_LIMIT_MS, this.deps.sttForceFinalizeTimeoutMs));
  }

  scheduleSttForceFinalize(contextId: string): void {
    if (!this.hasUnfinishedWords) this.armSttForceFinalize(contextId, this.deps.sttForceFinalizeTimeoutMs);
  }

  private armSttForceFinalize(contextId: string, limitMs: number): void {
    if (this.deps.getSessionState() !== SessionState.Ready) return;
    if (limitMs <= 0) return;

    this.pendingSttContextId = contextId;
    this.sttForceFinalize.arm(limitMs);
  }

  private fireSttForceFinalize(): void {
    const contextId = this.pendingSttContextId;
    this.forceFinalizedContexts.add(contextId);
    this.deps.bus.push(Route.Background, make.metric(contextId, "stt.force_finalized", "1"));
    const plugin = findForceFinalizableSttPlugin(this.deps.plugins);
    plugin?.forceFinalize(contextId);
    if (!this.hasUnfinishedWords) return;
    this.hasUnfinishedWords = false;
    if (!plugin) this.deps.bus.push(Route.Main, { kind: "stt.finalize", contextId, timestampMs: Date.now() });
    this.deps.onWordsLeftUnfinished();
  }

  wasForceFinalized(contextId: string): boolean {
    return this.forceFinalizedContexts.has(contextId);
  }

  clearForceFinalized(contextId: string): void {
    this.forceFinalizedContexts.delete(contextId);
  }

  clearSttForceFinalizeIfContext(contextId: string): void {
    if (this.pendingSttContextId === contextId) {
      this.clearSttForceFinalize();
    }
  }

  startVaqiMissedResponseTimer(contextId: string, startMs: number): void {
    if (this.deps.vaqiMissedResponseMs <= 0) return;
    this.clearVaqiMissedResponseTimer();
    this.vaqiMissedResponseContextId = contextId;
    this.vaqiMissedResponseStartMs = startMs;
    this.vaqiMissedResponseScheduled = true;
    this.scheduler.schedule("voice.watchdog.vaqi_missed_response", this.deps.vaqiMissedResponseMs, () => {
      this.vaqiMissedResponseScheduled = false;
      const cid = this.vaqiMissedResponseContextId;
      const elapsedMs = Date.now() - this.vaqiMissedResponseStartMs;
      this.vaqiMissedResponseContextId = "";
      this.vaqiMissedResponseStartMs = 0;
      this.deps.onVaqiMissedResponseFired(cid);
      this.deps.bus.push(Route.Background, make.metric(cid, "vaqi.missed_response", String(elapsedMs)));
    });
  }

  clearVaqiIfContext(contextId: string): void {
    if (this.vaqiMissedResponseContextId === contextId) {
      this.clearVaqiMissedResponseTimer();
    }
  }

  armTtsStallTimer(contextId: string): void {
    if (this.deps.ttsStallMs <= 0) return;
    this.ttsStallContextId = contextId;
    this.ttsStall.arm(this.deps.ttsStallMs);
  }

  private fireTtsStall(): void {
    const cid = this.ttsStallContextId;
    if (this.deps.isGenerating(cid)) {
      this.armTtsStallTimer(cid);
      return;
    }
    this.ttsStallContextId = "";
    if (this.deps.isGenerationInterrupted(cid)) return;
    if (!this.deps.ttsPlayout.isActive(cid)) return;
    this.deps.ttsPlayout.release(cid);
    this.deps.bus.push(Route.Background, make.metric(cid, "tts.stall_detected", String(this.deps.ttsStallMs)));
    this.deps.bus.push(
      Route.Critical,
      make.ttsError(
        cid,
        Date.now(),
        new Error(`TTS output stalled: no audio or tts.end for ${String(this.deps.ttsStallMs)}ms`),
        ErrorCategory.NetworkTimeout,
        true,
      ),
    );
  }

  clearTtsStallTimerFor(contextId: string): void {
    if (this.ttsStallContextId === contextId) this.clearTtsStallTimer();
  }

  scheduleInputCadenceWatchdog(contextId: string): void {
    if (this.deps.inputCadenceTimeoutMs <= 0) return;
    if (this.deps.getSessionState() !== SessionState.Ready) return;

    this.inputCadenceContextId = contextId;
    this.inputCadence.arm(this.deps.inputCadenceTimeoutMs);
  }

  private fireInputCadenceStall(): void {
    const cid = this.inputCadenceContextId;
    if (this.deps.getSessionState() !== SessionState.Ready) return;

    this.deps.bus.push(
      Route.Background,
      make.metric(cid, "input.cadence_stall_ms", String(this.deps.inputCadenceTimeoutMs)),
    );
    this.deps.bus.push(Route.Critical, {
      kind: "pipeline.error",
      contextId: cid,
      timestampMs: Date.now(),
      component: "pipeline",
      category: ErrorCategory.NetworkTimeout,
      cause: new Error("inbound audio stalled"),
      isRecoverable: true,
    });

    this.scheduleInputCadenceWatchdog(cid);
  }

  clearInputCadenceWatchdog(): void {
    this.inputCadence.clear();
    this.inputCadenceContextId = "";
  }

  clearSttForceFinalize(): void {
    this.sttForceFinalize.clear();
    this.hasUnfinishedWords = false;
    this.pendingSttContextId = "";
  }

  private clearVaqiMissedResponseTimer(): void {
    if (this.vaqiMissedResponseScheduled) {
      this.scheduler.cancel("voice.watchdog.vaqi_missed_response");
      this.vaqiMissedResponseScheduled = false;
    }
    this.vaqiMissedResponseContextId = "";
    this.vaqiMissedResponseStartMs = 0;
  }

  private clearTtsStallTimer(): void {
    this.ttsStall.clear();
    this.ttsStallContextId = "";
  }
}

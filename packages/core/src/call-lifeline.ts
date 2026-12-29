import type { CallControl, CarrierAnswer } from "./call-control.js";
import { categorizeSttError, isRecoverable } from "./error-handler.js";
import { LastWords, type CallAction, type CallEvent } from "./last-words.js";
import {
  ErrorCategory,
  InitStage,
  type CallTransferPacket,
  type DisconnectRequestedPacket,
  type InterruptionDetectedPacket,
  type SessionAnnouncementPacket,
  type VoiceErrorPacket,
} from "./packets.js";
import * as make from "./packet-factories.js";
import { Route, type PipelineBus } from "./pipeline-bus.js";
import { waitForRetryDelay, type RetryConfig } from "./retry.js";
import { DeadlineTimer, type Scheduler } from "./scheduler.js";
import type { TtsPlayoutClock } from "./tts-playout-clock.js";

const SILENCE_LIMIT_MS = 5_000;
const MAX_FAILED_REPLIES_IN_A_ROW = 3;
const LATE_WORDS_LIMIT_MS = 3_000;
const LAST_WORDS_LIMIT_MS = 1_000;
const LONG_SPEECH_MS = 1_500;
const MAX_UNHEARD_SPEECHES_IN_A_ROW = 2;
const RESTART_RETRY: RetryConfig = { maxAttempts: Infinity, baseDelayMs: 250, maxDelayMs: 1_000 };
const LATE_WORDS_TIMER = "voice.late_words";
const HAS_WORDS = /[\p{L}\p{N}]/u;

export interface CallLifelineDeps {
  readonly bus: PipelineBus;
  readonly scheduler: Scheduler;
  readonly playout: TtsPlayoutClock;
  readonly firstAudioLimitMs: () => number;
  readonly lines: {
    readonly sorry: string;
    readonly repeat: string;
    readonly goodbye: string;
    readonly transferFailed: string;
  };
  readonly canHear: () => boolean;
  readonly canSpeak: () => boolean;
  readonly isGenerating: () => boolean;
  readonly isCallerSpeaking: () => boolean;
  readonly callControl: () => CallControl;
  readonly restart: (stage: InitStage.STT | InitStage.TTS) => Promise<void>;
  readonly onEnding: () => void;
  readonly onSpeechLost: (contextId: string) => void;
  readonly end: (reason: string) => void;
}

interface Ending {
  readonly reason: string;
  readonly failed: boolean;
  readonly announcement?: string;
  readonly transfer?: CallTransferPacket;
}

export class CallLifeline {
  private readonly lastWords = new LastWords();
  private readonly silenceTimer: DeadlineTimer;
  private readonly events: CallEvent[] = [];
  private isHandlingEvents = false;
  private isDisposed = false;
  private waitingGoodbye: SessionAnnouncementPacket | null = null;
  private readonly owedSpeech = new Map<string, { hasSound: boolean }>();
  private awaitedLine: string | "all" | null = null;
  private announcements = 0;
  private finishedPlayouts = 0;
  private requested: Ending | null = null;
  private failureReason = "";
  private hasLostWords = false;
  private failedReplies = 0;
  private readonly restartedAtMs = new Map<VoiceErrorPacket["component"], number>();
  private callerStartedAtMs: number | null = null;
  private wasReplyCutShort = false;
  private unheardSpeeches = 0;

  constructor(private readonly deps: CallLifelineDeps) {
    this.silenceTimer = new DeadlineTimer(deps.scheduler, "voice.lifeline", () => Date.now(), () => this.tell("time_up"));
  }

  get isEnding(): boolean {
    return this.lastWords.isEnding;
  }

  get canSpeak(): boolean {
    return this.deps.canSpeak() && !this.isEnding;
  }

  get ending(): Ending | null {
    return this.requested;
  }

  dispose(): void {
    this.isDisposed = true;
    this.lastWords.on("caller_leaves");
    this.silenceTimer.clear();
    this.deps.scheduler.cancel(LATE_WORDS_TIMER);
    for (const contextId of this.owedSpeech.keys()) this.deps.scheduler.cancel(firstAudioTimerKey(contextId));
    this.owedSpeech.clear();
  }

  requestEnd({ reason, announcement }: DisconnectRequestedPacket): void {
    if (this.isEnding) return;
    this.requested = { reason, failed: false, ...(announcement ? { announcement } : {}) };
    this.tell("end_call");
  }

  requestTransfer(transfer: CallTransferPacket): void {
    if (this.isEnding || !this.deps.callControl().transfer) return;
    const { announcement } = transfer;
    this.requested = { reason: "transferred", failed: false, transfer, ...(announcement ? { announcement } : {}) };
    this.tell("transfer");
  }

  noteFailure(failure: VoiceErrorPacket, canRecover: boolean): void {
    const { component, category, contextId, isRecovered } = failure;
    if (failure.timestampMs < (this.restartedAtMs.get(component) ?? 0)) return;
    this.failureReason = `${component}_error: ${category}`;
    if (component === "tts") {
      this.hasLostWords ||= this.owedSpeech.has(contextId);
      this.forgetSpeech(contextId);
      if (isRecovered) this.sayAfterRecovery();
      else this.tell(canRecover ? "voice_fails" : "voice_lost");
    } else if (component === "stt") {
      if (!this.lastWords.isWaiting) this.hasLostWords ||= this.deps.isCallerSpeaking() || !this.isAgentBusy();
      this.tell(canRecover ? "hearing_fails" : "hearing_lost");
    } else if (!canRecover) {
      this.tell("cannot_go_on");
    } else if ((component === "llm" || component === "bridge") && !isRecovered) {
      this.failedReplies += 1;
      if (this.failedReplies >= MAX_FAILED_REPLIES_IN_A_ROW) this.tell("cannot_go_on");
    }
    this.checkSilence();
  }

  noteReply(): void {
    this.failedReplies = 0;
  }

  oweSpeech(contextId: string, text: string): void {
    if (!HAS_WORDS.test(text) || this.owedSpeech.has(contextId)) return;
    this.owedSpeech.set(contextId, { hasSound: false });
  }

  noteReplyGenerated(contextId: string, spokenText: string): void {
    if (this.isDisposed) return;
    const owed = this.owedSpeech.get(contextId);
    const limitMs = this.deps.firstAudioLimitMs();
    if (!spokenText || !this.deps.canSpeak()) this.forgetSpeech(contextId);
    else if (owed && !owed.hasSound && limitMs > 0) {
      this.deps.scheduler.schedule(firstAudioTimerKey(contextId), limitMs, () =>
        this.reportSilentVoice(contextId, `no audio within ${String(limitMs)} ms`),
      );
    }
    this.checkSilence();
  }

  noteSound(contextId: string): void {
    const owed = this.owedSpeech.get(contextId);
    if (!owed || owed.hasSound) return;
    owed.hasSound = true;
    this.deps.scheduler.cancel(firstAudioTimerKey(contextId));
    this.tell("voice_heard");
  }

  notePlayout(): void {
    this.silenceTimer.postpone(this.remainingPlayoutMs() + SILENCE_LIMIT_MS);
  }

  noteSpeechEnd(contextId: string): void {
    const owed = this.owedSpeech.get(contextId);
    if (owed && !owed.hasSound && this.deps.canSpeak()) {
      this.reportSilentVoice(contextId, "a reply ended without any audio");
      return;
    }
    this.forgetSpeech(contextId);
    this.checkSilence();
  }

  forgetSpeech(contextId: string): void {
    this.deps.scheduler.cancel(firstAudioTimerKey(contextId));
    this.owedSpeech.delete(contextId);
  }

  noteVoiceCleared(unsent: ReadonlySet<string>): void {
    for (const contextId of [...this.owedSpeech.keys()]) if (!unsent.has(contextId)) this.forgetSpeech(contextId);
    this.checkSilence();
  }

  checkSilence(): void {
    const line = this.awaitedLine;
    if (line === null || this.isStillTalking(line)) return;
    const goodbye = this.waitingGoodbye;
    if (goodbye) {
      this.waitingGoodbye = null;
      this.speak(goodbye);
      return;
    }
    this.awaitedLine = null;
    const playouts = (this.finishedPlayouts += 1);
    const played = (): void => {
      if (playouts === this.finishedPlayouts) this.tell("played");
    };
    const heard = this.deps.callControl().whenHeard?.();
    if (heard) void heard.then(played, played);
    else played();
  }

  announce(purpose: SessionAnnouncementPacket["purpose"], text: string): void {
    this.announcements += 1;
    if (purpose !== "repeat") this.awaitedLine = null;
    this.deps.bus.push(Route.Main, {
      kind: "session.announcement",
      contextId: `announcement-${String(this.announcements)}`,
      timestampMs: Date.now(),
      purpose,
      text,
    });
  }

  handleAnnouncement(announcement: SessionAnnouncementPacket): void {
    const { contextId, purpose, text } = announcement;
    if (purpose !== "repeat") this.awaitedLine = purpose === "goodbye" ? "all" : contextId;
    if (text) {
      if (purpose === "goodbye" && this.deps.isGenerating()) this.waitingGoodbye = announcement;
      else this.speak(announcement);
    }
    this.checkSilence();
  }

  private speak({ contextId, text }: SessionAnnouncementPacket): void {
    this.oweSpeech(contextId, text);
    this.deps.bus.push(Route.Main, make.llmDelta(contextId, Date.now(), text), make.llmDone(contextId, Date.now(), text));
  }

  noteCallerStarted(timestampMs: number): void {
    this.callerStartedAtMs = timestampMs;
    this.deps.scheduler.cancel(LATE_WORDS_TIMER);
  }

  noteCallerStopped(timestampMs: number): void {
    if (this.isEnding || this.callerStartedAtMs === null || !this.deps.canHear() || !this.deps.canSpeak()) return;
    const isLong = timestampMs - this.callerStartedAtMs >= LONG_SPEECH_MS;
    this.deps.scheduler.schedule(LATE_WORDS_TIMER, LATE_WORDS_LIMIT_MS, () => this.handleUnheardSpeech(isLong));
  }

  noteCallerWords(): void {
    this.callerStartedAtMs = null;
    this.unheardSpeeches = 0;
    this.deps.scheduler.cancel(LATE_WORDS_TIMER);
    this.tell("words_heard");
  }

  noteInterruption({ source }: InterruptionDetectedPacket): void {
    this.wasReplyCutShort = source === "vad" || source === "word";
  }

  noteTurnEnd(): void {
    this.wasReplyCutShort = false;
  }

  noteWordsLeftUnfinished(): void {
    if (this.isEnding || !this.deps.canSpeak()) return;
    this.deps.scheduler.schedule(LATE_WORDS_TIMER, LAST_WORDS_LIMIT_MS, () => this.handleUnheardSpeech(false));
  }

  private handleUnheardSpeech(isLong: boolean): void {
    if (this.lastWords.isWaiting) return;
    if (isLong) this.unheardSpeeches += 1;
    if (this.unheardSpeeches >= MAX_UNHEARD_SPEECHES_IN_A_ROW) {
      this.unheardSpeeches = 0;
      this.wasReplyCutShort = false;
      this.hasLostWords = !this.isAgentBusy();
      this.failureReason = "stt_error: no_words";
      this.tell("hearing_doubtful");
      return;
    }
    if (!this.wasReplyCutShort) return;
    this.wasReplyCutShort = false;
    if (this.deps.lines.repeat) this.announce("repeat", this.deps.lines.repeat);
    else this.deps.bus.push(Route.Main, make.startIdleTimeout("", Date.now()));
  }

  private reportSilentVoice(contextId: string, problem: string): void {
    this.deps.bus.push(
      Route.Critical,
      make.ttsError(contextId, Date.now(), new Error(`TTS is silent: ${problem}`), ErrorCategory.NetworkTimeout, true),
    );
  }

  private loseUnfinishedSpeech(): void {
    for (const contextId of [...this.owedSpeech.keys()]) {
      this.hasLostWords = true;
      this.forgetSpeech(contextId);
      this.deps.onSpeechLost(contextId);
    }
  }

  private sayAfterRecovery(): void {
    if (this.hasLostWords && this.deps.lines.sorry && !this.isEnding) this.announce("repeat", this.deps.lines.sorry);
    this.hasLostWords = false;
  }

  private isAgentBusy(): boolean {
    return this.isStillTalking("all");
  }

  private isStillTalking(line: string | "all"): boolean {
    const { playout } = this.deps;
    if (line !== "all") return this.owedSpeech.has(line) || playout.isActive(line);
    return this.deps.isGenerating() || this.owedSpeech.size > 0 || playout.activeContexts().length > 0;
  }

  private remainingPlayoutMs(): number {
    const { playout } = this.deps;
    const nowMs = Date.now();
    return Math.max(0, ...playout.activeContexts().map((contextId) => (playout.playoutEnd(contextId) ?? nowMs) - nowMs));
  }

  private tell(event: CallEvent): void {
    this.events.push(event);
    if (this.isHandlingEvents) return;
    this.isHandlingEvents = true;
    try {
      for (let next = this.events.shift(); next; next = this.events.shift()) {
        const actions = this.lastWords.on(next);
        if (!this.lastWords.isWaiting) this.silenceTimer.clear();
        else if (actions.length > 0) this.silenceTimer.arm(this.remainingPlayoutMs() + SILENCE_LIMIT_MS);
        for (const action of actions) this.perform(action);
      }
    } finally {
      this.isHandlingEvents = false;
    }
  }

  private perform(action: CallAction): void {
    const { lines } = this.deps;
    const control = this.deps.callControl();
    switch (action) {
      case "restart_hearing":
        void this.restart(InitStage.STT, "stt").then(() => this.tell("hearing_ready"), () => this.tell("hearing_lost"));
        return;
      case "restart_voice":
        this.loseUnfinishedSpeech();
        void this.restart(InitStage.TTS, "tts").then(() => this.tell("voice_ready"), () => this.tell("voice_lost"));
        return;
      case "say_sorry":
        if (this.hasLostWords) this.announce("sorry", lines.sorry);
        else this.tell("played");
        this.hasLostWords = false;
        return;
      case "say_transfer_failed":
        this.requested = null;
        this.announce("transfer_failed", lines.transferFailed);
        return;
      case "say_goodbye":
        if (this.lastWords.exit === "rescue") this.blameFailure();
        this.deps.onEnding();
        this.announce("goodbye", (this.requested?.failed ? lines.goodbye : this.requested?.announcement) ?? "");
        return;
      case "transfer": {
        const { transfer } = this.requested ?? {};
        this.ask(transfer && control.transfer ? () => control.transfer!(transfer) : undefined, "refused");
        return;
      }
      case "rescue":
        this.blameFailure();
        this.deps.onEnding();
        this.ask(control.rescue, "refused");
        return;
      case "hang_up":
        this.ask(control.hangUp, "accepted");
        return;
      case "close":
        this.deps.end(this.requested?.reason ?? this.failureReason);
    }
  }

  private async restart(stage: InitStage.STT | InitStage.TTS, component: "stt" | "tts"): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.deps.restart(stage);
        break;
      } catch (err) {
        if (!this.lastWords.isWaiting || !isRecoverable(categorizeSttError(err))) throw err;
        await waitForRetryDelay(attempt, RESTART_RETRY);
      }
    }
    this.restartedAtMs.set(component, Date.now());
  }

  private blameFailure(): void {
    if (!this.requested?.failed) this.requested = { reason: this.failureReason, failed: true };
  }

  private ask(command: (() => Promise<CarrierAnswer>) | undefined, answerWithoutOne: CarrierAnswer): void {
    if (!command) this.tell(answerWithoutOne);
    else void command().then((answer) => this.tell(answer), () => this.tell("answer_lost"));
  }
}

function firstAudioTimerKey(contextId: string): string {
  return `voice.first_audio:${contextId}`;
}

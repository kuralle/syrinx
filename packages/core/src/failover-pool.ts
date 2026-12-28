import { audioBytesPerSample } from "./audio-envelope.js";
import {
  StreamingPcm16Resampler,
  closeStreamingResamplers,
  decodeALawToPcm16,
  decodeMuLawToPcm16,
  pcm16SamplesToBytes,
  streamingResampler,
} from "./audio/index.js";
import { categorizeLlmError, categorizeSttError, categorizeTtsError } from "./error-handler.js";
import {
  FailoverPool,
  type Attempt,
  type FailoverCandidate,
  type FailoverPoolOptions,
} from "./failover-candidate.js";
import type { AudioEncoding } from "./media-plane.js";
import * as make from "./packet-factories.js";
import {
  ErrorCategory,
  type AudioFormat,
  type EndOfSpeechPacket,
  type FinalizeSttPacket,
  type SpeechToTextAudioPacket,
  type SttResultPacket,
  type TextToSpeechAudioPacket,
  type TextToSpeechDonePacket,
  type TextToSpeechTextPacket,
  type UserAudioReceivedPacket,
  type UserTextReceivedPacket,
  type VoiceErrorPacket,
  type VoicePacket,
} from "./packets.js";
import { Route, type PipelineBus } from "./pipeline-bus.js";
import type { EndpointingCapability, PluginConfig, SttReconfigure, SttReconfigurePartial, VoicePlugin } from "./plugin-contract.js";
import { RingBuffer } from "./ring-buffer.js";
import { TimerScheduler, type Scheduler } from "./scheduler.js";
import { TurnTranscriptStitcher } from "./turn-transcript-stitcher.js";

const DEFAULT_REPLAY_FRAMES = 150;
const MAX_TRACKED_TTS_CONTEXTS = 64;
const SESSION_PCM16: AudioFormat = { encoding: "pcm_s16le", sampleRateHz: 16_000, channels: 1 };
const COMPANDED_RATE_HZ = 8_000;

export interface SttFailoverPoolOptions extends FailoverPoolOptions {
  readonly replayBufferFrames?: number;
  readonly scheduler?: Scheduler;
}

export interface TtsFailoverPoolOptions extends FailoverPoolOptions {
  readonly firstByteTimeoutMs?: number;
  readonly scheduler?: Scheduler;
}

export interface DuplexFailoverPoolOptions extends FailoverPoolOptions {
  readonly replayBufferFrames?: number;
  readonly scheduler?: Scheduler;
}

const PLAYOUT_IDLE_TIMER_KEY = "voice.failover.duplex_playout_idle";
const DUPLEX_ERROR_KINDS: ReadonlySet<string> = new Set(["llm.error", "stt.error", "tts.error", "pipeline.error"]);

export class SttFailoverPool extends FailoverPool {
  protected readonly slot = "stt";
  protected readonly capturedKinds: ReadonlySet<string> = new Set(["stt.audio", "stt.finalize"]);
  private readonly turnInput: RingBuffer<SpeechToTextAudioPacket | FinalizeSttPacket>;
  private readonly resamplers = new Map<string, StreamingPcm16Resampler>();
  private readonly transcript = new TurnTranscriptStitcher();
  private reconfigured: SttReconfigurePartial | null = null;
  private evictedFrames = 0;
  private endpointing: { readonly capability: EndpointingCapability | undefined } | null = null;

  constructor(opts: SttFailoverPoolOptions) {
    super(opts);
    this.turnInput = new RingBuffer(opts.replayBufferFrames ?? DEFAULT_REPLAY_FRAMES);
  }

  get endpointingCapability(): EndpointingCapability | undefined {
    this.endpointing ??= { capability: this.sharedEndpointing() };
    return this.endpointing.capability;
  }

  private sharedEndpointing(): EndpointingCapability | undefined {
    const capabilities = this.idlePlugins().map((plugin) => plugin.endpointingCapability);
    const [primary] = capabilities;
    if (capabilities.some((capability) => capability?.owner !== primary?.owner)) {
      throw new Error("SttFailoverPool candidates must agree on who owns endpointing");
    }
    if (!primary) return undefined;
    const shared: EndpointingCapability = {
      owner: primary.owner,
      ...(capabilities.every((capability) => capability?.supportsSpeculative) ? { supportsSpeculative: true } : {}),
    };
    if (capabilities.some((capability) => !capability?.disableConfig)) return shared;
    return {
      ...shared,
      disableConfig: Object.assign({}, ...capabilities.map((capability) => capability?.disableConfig)) as PluginConfig,
    };
  }

  get sttReconfigure(): SttReconfigure | undefined {
    if (!this.activePlugin().sttReconfigure) return undefined;
    return {
      reconfigure: (partial) => {
        this.reconfigured = { ...this.reconfigured, ...partial };
        this.current?.plugin.sttReconfigure?.reconfigure(partial);
      },
    };
  }

  protected subscribe(bus: PipelineBus): void {
    this.listen(bus, "stt.audio", (pkt) => {
      this.remember({ ...pkt, audio: pkt.audio.slice() });
      this.reviveIfDown(pkt.contextId);
      this.deliverLive(pkt);
    });
    this.listen(bus, "stt.finalize", (pkt) => {
      this.remember(pkt);
      this.deliverLive(pkt);
    });
    this.listen(bus, "turn.change", ({ contextId }) => {
      this.keepTurnInput((pkt) => pkt.contextId === contextId);
      this.reviveIfDown(contextId);
    });
    this.listen(bus, "eos.turn_complete", ({ contextId }) => this.settle(contextId));
  }

  protected override configFor(candidate: FailoverCandidate, plugin: VoicePlugin, config: PluginConfig): PluginConfig {
    const disable = plugin.endpointingCapability?.disableConfig ?? {};
    const disabled = Object.entries(disable).every(([key, value]) => config[key] === value);
    return { ...super.configFor(candidate, plugin, config), ...(disabled ? disable : {}) };
  }

  protected isProviderError(packet: VoicePacket): packet is VoiceErrorPacket {
    return packet.kind === "stt.error";
  }

  protected categorize(err: unknown): ErrorCategory {
    return categorizeSttError(err);
  }

  protected handleOutput(bus: PipelineBus, attempt: Attempt, route: Route, packet: VoicePacket): void {
    if (this.isProviderError(packet)) {
      if (packet.category !== ErrorCategory.InvalidInput && this.failOver(attempt, packet)) return;
      bus.push(route, packet);
      return;
    }
    if (packet.kind === "stt.result") {
      this.recordSuccess(attempt);
      const result = this.withoutReplayedWords(bus, packet as SttResultPacket);
      if (result) bus.push(route, result);
      if ((packet as SttResultPacket).isTurnFinal === true) this.settle(packet.contextId);
      return;
    }
    if (packet.kind === "eos.turn_complete") {
      bus.push(route, this.wholeTurn(packet as EndOfSpeechPacket));
      this.settle(packet.contextId);
      return;
    }
    bus.push(route, packet);
  }

  protected replayThenGoLive(attempt: Attempt): void {
    if (this.reconfigured) attempt.plugin.sttReconfigure?.reconfigure(this.reconfigured);
    this.transcript.startReplay();
    const input = this.turnInput.toArray();
    if (this.evictedFrames > 0 && input[0]) {
      this.bus?.push(
        Route.Background,
        make.metric(input[0].contextId, "failover.stt.replay_truncated_frames", String(this.evictedFrames)),
      );
    }
    for (const packet of input) this.deliver(attempt, packet);
    this.goLive(attempt);
  }

  protected onExhausted(bus: PipelineBus, cause: VoiceErrorPacket): void {
    bus.push(Route.Critical, cause);
  }

  protected override onClose(): void {
    this.turnInput.clear();
    this.evictedFrames = 0;
    this.transcript.clear();
    closeStreamingResamplers(this.resamplers);
  }

  private remember(packet: SpeechToTextAudioPacket | FinalizeSttPacket): void {
    if (this.turnInput.push(packet)) this.evictedFrames += 1;
  }

  private settle(contextId: string): void {
    this.keepTurnInput((pkt) => pkt.contextId !== contextId);
    this.transcript.settle(contextId);
  }

  private keepTurnInput(keep: (packet: VoicePacket) => boolean): void {
    const kept = this.turnInput.toArray().filter(keep);
    this.turnInput.clear();
    this.evictedFrames = 0;
    for (const packet of kept) this.turnInput.push(packet);
  }

  private deliverLive(packet: SpeechToTextAudioPacket | FinalizeSttPacket): void {
    if (this.current?.phase === "live") this.deliver(this.current, packet);
  }

  private deliver(attempt: Attempt, packet: SpeechToTextAudioPacket | FinalizeSttPacket): void {
    void attempt.bus.deliver(packet.kind === "stt.audio" ? this.inAcceptedFormat(attempt.plugin, packet) : packet);
  }

  private inAcceptedFormat(plugin: VoicePlugin, packet: SpeechToTextAudioPacket): SpeechToTextAudioPacket {
    const accepted = plugin.audioCapabilities?.supportedInputFormats ?? [SESSION_PCM16];
    const encoding = packet.encoding ?? "pcm_s16le";
    if (accepted.length === 0 || accepted.some((format) => format.encoding === encoding)) return packet;
    const target = accepted.find((format) => format.encoding === "pcm_s16le") ?? accepted[0]!;
    const targetIsPcm = target.encoding === "pcm_s16le";
    const pcmRateHz = targetIsPcm ? target.sampleRateHz : SESSION_PCM16.sampleRateHz;
    const pcm = this.toPcm16(packet.audio, encoding, pcmRateHz);
    const audio = targetIsPcm ? pcm : this.compand(pcm, target);
    return make.sttAudio(packet.contextId, packet.timestampMs, audio, target.encoding);
  }

  private toPcm16(audio: Uint8Array, encoding: AudioEncoding, rateHz: number): Uint8Array {
    if (encoding === "pcm_s16le") return audio;
    const resampler = streamingResampler(this.resamplers, COMPANDED_RATE_HZ, rateHz);
    if (encoding === "mulaw") return resampler.fromMuLaw(audio);
    if (encoding === "alaw") return resampler.fromALaw(audio);
    throw new Error(`SttFailoverPool cannot convert ${encoding} audio for the backup provider`);
  }

  private compand(pcm: Uint8Array, target: AudioFormat): Uint8Array {
    const resampler = streamingResampler(this.resamplers, SESSION_PCM16.sampleRateHz, target.sampleRateHz);
    if (target.encoding === "mulaw") return resampler.toMuLaw(pcm);
    if (target.encoding === "alaw") return resampler.toALaw(pcm);
    throw new Error(`SttFailoverPool cannot convert audio to ${target.encoding} for the backup provider`);
  }

  private withoutReplayedWords(bus: PipelineBus, packet: SttResultPacket): SttResultPacket | null {
    const text = this.transcript.segment(packet.contextId, packet.text);
    if (text === packet.text) return packet;
    bus.push(Route.Background, make.metric(packet.contextId, "failover.stt.overlap_trimmed", packet.text));
    return text === "" && packet.isTurnFinal !== true ? null : { ...packet, text };
  }

  private wholeTurn(packet: EndOfSpeechPacket): EndOfSpeechPacket {
    const text = this.transcript.turn(packet.contextId, packet.text);
    return text === packet.text ? packet : { ...packet, text };
  }
}

type TtsInput = TextToSpeechTextPacket | TextToSpeechDonePacket;

interface TtsContext {
  status: "pending" | "speaking" | "passthrough" | "dropped";
  input: TtsInput[];
  timerArmed: boolean;
}

const DEFAULT_FIRST_AUDIO_LIMIT_MS = 3000;

export class TtsFailoverPool extends FailoverPool {
  protected readonly slot = "tts";
  protected readonly capturedKinds: ReadonlySet<string> = new Set(["tts.text", "tts.done"]);
  private readonly contexts = new Map<string, TtsContext>();
  private readonly firstByteTimeoutMs: number | undefined;
  private readonly scheduler: Scheduler;
  private replayQueue: TtsInput[] = [];
  private primaryFormats: readonly AudioFormat[] | undefined;

  constructor(opts: TtsFailoverPoolOptions) {
    super(opts);
    this.firstByteTimeoutMs = opts.firstByteTimeoutMs;
    this.scheduler = opts.scheduler ?? new TimerScheduler();
  }

  get watchesFirstAudio(): boolean {
    return this.firstByteTimeoutMs !== 0;
  }

  protected subscribe(bus: PipelineBus): void {
    const accept = (pkt: TtsInput): Promise<void> | undefined => this.accept(pkt);
    this.listenSerially(bus, "tts.text", accept);
    this.listenSerially(bus, "tts.done", accept);
    this.listen(bus, "interrupt.tts", () => {
      this.replayQueue = [];
      for (const contextId of this.contexts.keys()) this.release(contextId, "passthrough");
    });
  }

  protected isProviderError(packet: VoicePacket): packet is VoiceErrorPacket {
    return packet.kind === "tts.error";
  }

  protected categorize(err: unknown): ErrorCategory {
    return categorizeTtsError(err);
  }

  protected handleOutput(bus: PipelineBus, attempt: Attempt, route: Route, packet: VoicePacket): void {
    if (this.isProviderError(packet)) {
      this.handleError(bus, attempt, packet);
      return;
    }
    if (packet.kind === "tts.audio") {
      const audio = this.inNegotiatedFormat(packet as TextToSpeechAudioPacket);
      const context = this.contexts.get(packet.contextId);
      if (context?.status === "pending" && audio.audio.byteLength > 0) this.release(packet.contextId, "speaking");
      bus.push(route, audio);
      return;
    }
    if (packet.kind === "tts.end") {
      if (this.isSilent(packet.contextId)) {
        const cause = new Error(`${attempt.candidate.id} ended a reply without any audio`);
        this.handleError(bus, attempt, make.ttsError(packet.contextId, Date.now(), cause, ErrorCategory.NetworkTimeout, true));
        return;
      }
      if (this.contexts.get(packet.contextId)?.status === "speaking") this.recordSuccess(attempt);
      this.release(packet.contextId, "passthrough");
      this.contexts.delete(packet.contextId);
    }
    bus.push(route, packet);
  }

  private isSilent(contextId: string): boolean {
    const context = this.contexts.get(contextId);
    return (
      context?.status === "pending" &&
      context.input.some((packet) => packet.kind === "tts.text" && /[\p{L}\p{N}]/u.test(packet.text))
    );
  }

  protected async replayThenGoLive(attempt: Attempt): Promise<void> {
    this.primaryFormats ??= attempt.plugin.audioCapabilities?.supportedOutputFormats ?? [];
    this.replayQueue = [...this.contexts.values()].flatMap(({ status, input }) => (status === "pending" ? input : []));
    for (let packet = this.replayQueue.shift(); packet; packet = this.replayQueue.shift()) {
      if (attempt.bus.retired) return;
      await this.speak(attempt, packet);
    }
    this.goLive(attempt);
  }

  protected onExhausted(bus: PipelineBus, cause: VoiceErrorPacket): void {
    this.dropPending();
    bus.push(Route.Critical, cause);
  }

  protected override onClose(): void {
    for (const contextId of this.contexts.keys()) this.cancelFirstByteTimer(contextId);
    this.contexts.clear();
    this.replayQueue = [];
  }

  private accept(packet: TtsInput): Promise<void> | undefined {
    const context = this.contexts.get(packet.contextId) ?? this.track(packet.contextId);
    if (context.status === "dropped") return undefined;
    if (context.status === "pending") context.input.push(packet);
    this.reviveIfDown(packet.contextId);
    if (this.current?.phase === "live") return this.speak(this.current, packet);
    this.replayQueue.push(packet);
    return undefined;
  }

  private speak(attempt: Attempt, packet: TtsInput): Promise<void> | undefined {
    const context = this.contexts.get(packet.contextId);
    if (!context || context.status === "dropped") return undefined;
    if (context.status === "pending") this.armFirstByteTimer(packet, context);
    return attempt.bus.deliver(packet);
  }

  private track(contextId: string): TtsContext {
    if (this.contexts.size >= MAX_TRACKED_TTS_CONTEXTS) {
      const oldest = this.contexts.keys().next().value as string;
      this.cancelFirstByteTimer(oldest);
      this.contexts.delete(oldest);
    }
    const context: TtsContext = { status: "pending", input: [], timerArmed: false };
    this.contexts.set(contextId, context);
    return context;
  }

  private release(contextId: string, status: Exclude<TtsContext["status"], "pending">): void {
    const context = this.contexts.get(contextId);
    if (!context || context.status === "dropped") return;
    this.cancelFirstByteTimer(contextId);
    context.status = status;
    context.input = [];
  }

  private dropPending(): void {
    for (const [contextId, { status }] of this.contexts) {
      if (status === "pending") this.release(contextId, "dropped");
    }
  }

  private handleError(bus: PipelineBus, attempt: Attempt, packet: VoiceErrorPacket): void {
    if (packet.category === ErrorCategory.InvalidInput) {
      this.release(packet.contextId, "passthrough");
      bus.push(Route.Critical, packet);
      return;
    }
    for (const contextId of this.contexts.keys()) this.cancelFirstByteTimer(contextId);
    if (!this.failOver(attempt, packet)) {
      this.release(packet.contextId, "passthrough");
      bus.push(Route.Critical, packet);
      return;
    }
    for (const [contextId, { status }] of this.contexts) {
      if (status !== "speaking") continue;
      this.release(contextId, "dropped");
      bus.push(Route.Critical, { ...packet, contextId, isRecoverable: true, isRecovered: true });
      bus.push(Route.Main, { kind: "tts.end", contextId, timestampMs: Date.now() });
    }
  }

  private armFirstByteTimer({ kind, contextId }: TtsInput, context: TtsContext): void {
    const isWholeReplySent = kind === "tts.done" && this.isSilent(contextId);
    const limitMs = this.firstByteTimeoutMs ?? (isWholeReplySent ? DEFAULT_FIRST_AUDIO_LIMIT_MS : 0);
    if (limitMs <= 0 || context.timerArmed) return;
    context.timerArmed = true;
    this.scheduler.schedule(firstByteTimerKey(contextId), limitMs, () => {
      context.timerArmed = false;
      const { bus, current } = this;
      if (!bus || !current) return;
      const cause = new Error(`${current.candidate.id} produced no audio within ${String(limitMs)} ms`);
      this.handleError(bus, current, make.ttsError(contextId, Date.now(), cause, ErrorCategory.NetworkTimeout, true));
    });
  }

  private cancelFirstByteTimer(contextId: string): void {
    const context = this.contexts.get(contextId);
    if (!context?.timerArmed) return;
    context.timerArmed = false;
    this.scheduler.cancel(firstByteTimerKey(contextId));
  }

  private inNegotiatedFormat(packet: TextToSpeechAudioPacket): TextToSpeechAudioPacket {
    const { audio, encoding = "pcm_s16le", sampleRateHz } = packet;
    if (encoding !== "mulaw" && encoding !== "alaw") return packet;
    if (this.primaryFormats?.some((f) => f.encoding === encoding && f.sampleRateHz === sampleRateHz)) return packet;
    const samples = encoding === "mulaw" ? decodeMuLawToPcm16(audio) : decodeALawToPcm16(audio);
    return { ...packet, audio: pcm16SamplesToBytes(samples), encoding: "pcm_s16le" };
  }
}

export class DuplexFailoverPool extends FailoverPool {
  protected readonly slot = "duplex";
  protected readonly capturedKinds: ReadonlySet<string> = new Set(["user.audio_received", "user.text_received"]);
  private readonly heldInput: RingBuffer<UserAudioReceivedPacket | UserTextReceivedPacket>;
  private readonly scheduler: Scheduler;
  private readonly playoutEndMs = new Map<string, number>();
  private readonly generating = new Set<string>();
  private resolvePlayoutIdle: (() => void) | null = null;

  constructor(opts: DuplexFailoverPoolOptions) {
    super(opts);
    this.heldInput = new RingBuffer(opts.replayBufferFrames ?? DEFAULT_REPLAY_FRAMES);
    this.scheduler = opts.scheduler ?? new TimerScheduler();
  }

  injectContext(text: string): void {
    const plugin = this.activePlugin() as VoicePlugin & { injectContext?: (text: string) => void };
    if (plugin.injectContext) plugin.injectContext(text);
    else console.warn("DuplexFailoverPool: context injection requested but the active provider does not support it");
  }

  protected subscribe(bus: PipelineBus): void {
    this.listen(bus, "user.audio_received", (pkt) => this.accept(pkt));
    this.listen(bus, "user.text_received", (pkt) => this.accept(pkt));
    this.listen(bus, "interrupt.tts", ({ contextId }) => this.finishPlayout(contextId));
    this.listen(bus, "tts.playout_progress", ({ contextId, complete }) => {
      if (complete) this.finishPlayout(contextId);
    });
  }

  protected isProviderError(packet: VoicePacket): packet is VoiceErrorPacket {
    return DUPLEX_ERROR_KINDS.has(packet.kind);
  }

  protected categorize(err: unknown): ErrorCategory {
    return categorizeLlmError(err);
  }

  protected handleOutput(bus: PipelineBus, attempt: Attempt, route: Route, packet: VoicePacket): void {
    if (this.isProviderError(packet)) {
      this.handleError(bus, attempt, packet);
      return;
    }
    if (packet.kind === "tts.audio") this.noteAssistantAudio(packet as TextToSpeechAudioPacket);
    if (packet.kind === "tts.end" && this.generating.delete(packet.contextId)) this.recordSuccess(attempt);
    bus.push(route, packet);
  }

  protected override beforeReplacement(): Promise<void> | undefined {
    const remainingMs = this.playoutRemainingMs();
    if (remainingMs <= 0) return undefined;
    return new Promise((resolve) => {
      this.resolvePlayoutIdle = resolve;
      this.scheduler.schedule(PLAYOUT_IDLE_TIMER_KEY, remainingMs, () => this.releasePlayout());
    });
  }

  protected replayThenGoLive(attempt: Attempt): void {
    for (let packet = this.heldInput.shift(); packet; packet = this.heldInput.shift()) void attempt.bus.deliver(packet);
    this.goLive(attempt);
  }

  protected onExhausted(bus: PipelineBus, cause: VoiceErrorPacket): void {
    this.heldInput.clear();
    bus.push(Route.Critical, cause);
  }

  protected override onClose(): void {
    this.releasePlayout();
    this.heldInput.clear();
  }

  private accept(packet: UserAudioReceivedPacket | UserTextReceivedPacket): void {
    this.reviveIfDown(packet.contextId);
    if (this.current?.phase === "live") void this.current.bus.deliver(packet);
    else this.heldInput.push(packet.kind === "user.audio_received" ? { ...packet, audio: packet.audio.slice() } : packet);
  }

  private handleError(bus: PipelineBus, attempt: Attempt, packet: VoiceErrorPacket): void {
    const survivable = packet.isRecoverable && this.playoutRemainingMs() > 0;
    if (survivable) this.breaker.recordFailure(attempt.candidate, packet.category);
    if (survivable || packet.category === ErrorCategory.InvalidInput || !this.failOver(attempt, packet)) {
      bus.push(Route.Critical, packet);
      return;
    }
    for (const contextId of this.generating) {
      bus.push(Route.Main, { kind: "tts.end", contextId, timestampMs: Date.now() });
    }
    this.generating.clear();
  }

  private noteAssistantAudio({ contextId, audio, sampleRateHz, encoding = "pcm_s16le" }: TextToSpeechAudioPacket): void {
    const durationMs = (audio.byteLength / audioBytesPerSample(encoding) / sampleRateHz) * 1000;
    const now = Date.now();
    this.generating.add(contextId);
    for (const [id, endMs] of this.playoutEndMs) if (endMs <= now) this.playoutEndMs.delete(id);
    this.playoutEndMs.set(contextId, Math.max(now, this.playoutEndMs.get(contextId) ?? 0) + durationMs);
  }

  private playoutRemainingMs(): number {
    return Math.max(0, ...this.playoutEndMs.values()) - Date.now();
  }

  private finishPlayout(contextId: string): void {
    this.playoutEndMs.delete(contextId);
    if (this.playoutRemainingMs() <= 0) this.releasePlayout();
  }

  private releasePlayout(): void {
    this.scheduler.cancel(PLAYOUT_IDLE_TIMER_KEY);
    this.playoutEndMs.clear();
    this.resolvePlayoutIdle?.();
    this.resolvePlayoutIdle = null;
  }
}

function firstByteTimerKey(contextId: string): string {
  return `voice.failover.tts_first_byte:${contextId}`;
}

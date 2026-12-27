import {
  Route,
  SYRINX_AUDIO_ENVELOPE_NAME,
  TurnEpochMap,
  encodeSyrinxAudioEnvelope,
  type AudioMode,
  type VoiceAgentSession,
} from "@kuralle-syrinx/core";
import { closeStreamingResamplers, type StreamingPcm16Resampler } from "@kuralle-syrinx/core/audio";
import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";
import { BackgroundAudioMixer, wireBackgroundAudio, type BackgroundAudioConfig } from "./background-audio.js";
import { decodeStrictBase64 } from "./base64.js";
import { BROWSER_OPUS_FRAME_DURATION_MS, BROWSER_OPUS_SAMPLE_RATE_HZ, BrowserOpusLink } from "./browser-opus.js";
import { applyControlMessage, changeTurn, parseClientMessage } from "./client-message.js";
import type { ConnectionErrorCategory, ConnectionLimits, ConnectionProtocol, SessionLink } from "./connection.js";
import {
  decodeInboundBinaryAudio,
  rememberContextSampleRate,
  resampleAudioBytes,
  socketDataToBytes,
} from "./inbound-audio.js";
import { parseJsonRecord } from "./json-message.js";
import { wireTelephonyOutboundPipeline, type TelephonyOutboundHandle } from "./outbound-playout-pipeline.js";
import { forwardSessionEvents, sendInterruption } from "./session-events.js";
import type { AudioSequenceState, ManagedSession, SessionStore } from "./session-store.js";
import { closeSocket, sendCapped, sendJsonCapped, socketDataToText } from "./socket-io.js";
import { gapValue, requireTtsAudioSampleRate, samplesPerFrame, splitFrames } from "./transport-helpers.js";
import { announceTurnEpoch } from "./turn-epoch.js";
import { TurnMetricsTracker } from "./turn-metrics.js";
import { onUserTurnEnd } from "./user-turn-end.js";

export type BrowserPlayout =
  | { readonly mode: "paced"; readonly frameDurationMs: number; readonly maxQueuedMs: number }
  | { readonly mode: "client" };

export interface BrowserProtocolOptions {
  readonly socket: ManagedSocket;
  readonly sessionId: string;
  readonly sessionStore: SessionStore;
  readonly limits: ConnectionLimits;
  readonly playout: BrowserPlayout;
  readonly contextId?: () => string;
  readonly inputSampleRateHz: number;
  readonly outputSampleRateHz: number;
  readonly rawBinaryInput?: boolean;
  readonly binaryAudioEnvelope?: boolean;
  readonly browserOpusDownlink?: boolean;
  readonly audioMode?: AudioMode;
  readonly backgroundAudio?: BackgroundAudioConfig;
}

type WireFrame = {
  readonly payload: Uint8Array;
  readonly encoding: "pcm_s16le" | "opus";
  readonly sampleRateHz: number;
  readonly durationMs: number;
};

export class BrowserProtocol implements ConnectionProtocol {
  readonly sessionId: string;
  readonly initialContextId: string;
  readonly ended = false;
  private readonly newContextId: () => string;
  private readonly resamplers = new Map<string, StreamingPcm16Resampler>();
  private readonly turnEpochs = new TurnEpochMap("server");
  private readonly sequences = new Map<string, number>();
  private readonly opus: BrowserOpusLink;
  private readonly binaryEnvelope: boolean;
  private managed!: ManagedSession;
  private outbound: TelephonyOutboundHandle | null = null;

  constructor(private readonly options: BrowserProtocolOptions) {
    this.sessionId = options.sessionId;
    this.newContextId = options.contextId ?? (() => `turn-${crypto.randomUUID()}`);
    this.initialContextId = this.newContextId();
    this.binaryEnvelope = options.binaryAudioEnvelope ?? true;
    const allowDownlink = (options.browserOpusDownlink ?? true) && this.binaryEnvelope;
    this.opus = new BrowserOpusLink(
      allowDownlink,
      options.audioMode,
      allowDownlink && options.playout.mode === "paced",
    );
  }

  wire({ session, managed, resumed, disposers }: SessionLink): void {
    const { backgroundAudio, playout } = this.options;
    this.managed = managed;
    const clientPlayout = playout.mode === "client";
    new TurnMetricsTracker(session, (message) => this.send(message), managed.turnMetricsTurns, {
      finalizeOnTtsEnd: clientPlayout,
    }).wire(disposers);
    forwardSessionEvents(session, disposers, (message) => this.send(message));
    disposers.push(
      onUserTurnEnd(session.bus, ({ contextId }) => {
        this.options.sessionStore.update(managed.id, (stored) => {
          stored.endedContextId = contextId;
        });
      }),
    );
    const mixer = backgroundAudio ? new BackgroundAudioMixer(backgroundAudio) : undefined;
    if (clientPlayout) this.wireClientPlayout(session, disposers, mixer);
    else this.wirePacedPlayout(session, disposers, playout, mixer);
    this.sendReady(resumed);
  }

  receive(data: SocketData, isBinary: boolean): void {
    this.options.sessionStore.update(this.managed.id, (stored) => {
      stored.currentContextId = isBinary
        ? this.receiveBinary(stored, socketDataToBytes(data))
        : this.receiveJson(stored, socketDataToText(data));
    });
  }

  onDisconnect(): void {
    this.opus.close();
    closeStreamingResamplers(this.resamplers);
  }

  drainAndClose(deadlineMs: number): Promise<void> {
    if (this.outbound) return this.outbound.drainAndClose(deadlineMs);
    closeSocket(this.options.socket, 1001, "server going away");
    return Promise.resolve();
  }

  errorMessage(category: ConnectionErrorCategory, message: string): unknown {
    const component = category === "startup_timeout" || category === "initialization" ? "session" : "transport";
    return { type: "error", component, category, message };
  }

  private receiveBinary(stored: ManagedSession, data: Uint8Array): string {
    const { inputSampleRateHz, rawBinaryInput } = this.options;
    const inbound = decodeInboundBinaryAudio(
      data,
      inputSampleRateHz,
      rawBinaryInput ?? false,
      this.turnEpochs,
      inputSampleRateHz,
      this.resamplers,
      (wire, sampleRateHz) => this.opus.decode(wire, sampleRateHz),
    );
    return this.receiveAudio(stored, inbound, "websocket_binary_audio_turn");
  }

  private receiveJson(stored: ManagedSession, text: string): string {
    const message = parseClientMessage(parseJsonRecord(text, "Websocket JSON message"));
    if (message.type === "codec_capability") {
      this.opus.negotiate(message.downlinkEncoding === "opus", message.audioMode);
      return stored.currentContextId;
    }
    if (message.type === "audio") {
      return this.receiveAudio(
        stored,
        { ...message, audio: decodeStrictBase64(message.audio, "audio") },
        "websocket_audio_turn",
      );
    }
    return applyControlMessage(stored.session, message, stored.currentContextId, this.newContextId, this.turnEpochs);
  }

  private receiveAudio(
    { session, currentContextId, endedContextId, contextSampleRates, inputSequence }: ManagedSession,
    inbound: {
      readonly audio: Uint8Array;
      readonly sampleRateHz: number;
      readonly contextId?: string;
      readonly sequence?: number;
      readonly turnEpoch?: number;
    },
    turnReason: string,
  ): string {
    const { inputSampleRateHz } = this.options;
    const contextId =
      inbound.contextId ?? (currentContextId === endedContextId ? this.newContextId() : currentContextId);
    changeTurn(session, contextId, currentContextId, turnReason);
    rememberContextSampleRate(contextSampleRates, contextId, inbound.sampleRateHz);
    rememberInputSequence(session, inputSequence, contextId, inbound.sequence);
    const audio = resampleAudioBytes(inbound.audio, inbound.sampleRateHz, inputSampleRateHz, this.resamplers);
    session.media.pushInbound(audio, inputSampleRateHz, contextId, Date.now(), "pcm_s16le", inbound.turnEpoch);
    return contextId;
  }

  private sendReady(resumed: boolean): void {
    const { limits, inputSampleRateHz, outputSampleRateHz, playout, rawBinaryInput } = this.options;
    const turnId = this.managed.currentContextId;
    this.send({
      type: "ready",
      sessionId: this.managed.id,
      turnId,
      turnEpoch: this.turnEpochs.epochFor(turnId),
      resumed,
      resumeWindowMs: limits.resumeWindowMs,
      maxSessionDurationMs: limits.maxSessionDurationMs,
      audio: {
        inputSampleRateHz,
        outputSampleRateHz,
        encoding: playout.mode === "paced" ? "opus" : "pcm_s16le",
        supportedInputCodecs: ["pcm_s16le", "opus"],
        channels: 1,
        ...(playout.mode === "paced" ? { targetFrameDurationMs: playout.frameDurationMs } : {}),
        binaryEnvelope: this.binaryEnvelope ? SYRINX_AUDIO_ENVELOPE_NAME : undefined,
        rawBinaryInput: rawBinaryInput ?? false,
        maxInboundMessageBytes: limits.maxInboundMessageBytes,
      },
    });
  }

  private wireClientPlayout(
    session: VoiceAgentSession,
    disposers: Array<() => void>,
    mixer: BackgroundAudioMixer | undefined,
  ): void {
    if (mixer) wireBackgroundAudio(session, mixer);
    const interrupted = new Set<string>();
    disposers.push(
      session.bus.on("turn.change", ({ contextId }) => {
        interrupted.delete(contextId);
      }),
      session.bus.on("eos.turn_complete", ({ contextId }) => {
        interrupted.delete(contextId);
      }),
      session.bus.on("tts.audio", ({ contextId, audio, sampleRateHz }) => {
        if (interrupted.has(contextId)) return;
        const rateHz = requireTtsAudioSampleRate(sampleRateHz);
        const mixed = mixer ? mixer.mix(audio, rateHz) : audio;
        const frames = this.opus.downlinkActive ? this.opusFrames(mixed, rateHz) : [pcmFrame(mixed, rateHz)];
        for (const frame of frames) this.sendAudio(contextId, frame);
      }),
      session.bus.on("tts.end", ({ contextId }) => {
        if (interrupted.has(contextId)) return;
        for (const frame of this.flushOpus()) this.sendAudio(contextId, frame);
        this.endPlayout(contextId);
      }),
      session.bus.on("interrupt.tts", ({ contextId }) => {
        interrupted.add(contextId);
        this.interrupt(session, contextId);
      }),
    );
  }

  private wirePacedPlayout(
    session: VoiceAgentSession,
    disposers: Array<() => void>,
    { frameDurationMs, maxQueuedMs }: Extract<BrowserPlayout, { mode: "paced" }>,
    mixer: BackgroundAudioMixer | undefined,
  ): void {
    const { outputSampleRateHz } = this.options;
    const frameBytes = samplesPerFrame(outputSampleRateHz, frameDurationMs) * 2;
    const queued = (contextId: string, frames: readonly WireFrame[]) =>
      frames.map((frame) => ({ contextId, send: () => this.sendAudio(contextId, frame) }));
    let currentContextId = "";
    disposers.push(
      session.bus.on("turn.change", ({ contextId }) => {
        currentContextId = contextId;
      }),
    );
    this.outbound = wireTelephonyOutboundPipeline({
      session,
      socket: this.options.socket,
      disposers,
      outboundFrameDurationMs: frameDurationMs,
      maxQueuedOutputAudioMs: maxQueuedMs,
      ...(mixer ? { backgroundAudio: mixer } : {}),
      callbacks: {
        carrierLabel: "browser",
        getContextId: () => currentContextId,
        isActive: () => true,
        encodeFrames: (audio, sampleRateHz, contextId) => {
          const pcm = resampleAudioBytes(audio, sampleRateHz, outputSampleRateHz, this.resamplers);
          const frames = this.opus.downlinkActive
            ? this.opusFrames(pcm, outputSampleRateHz)
            : splitFrames(pcm, frameBytes).map((frame) => pcmFrame(frame, outputSampleRateHz));
          return queued(contextId, frames);
        },
        onInterrupt: (contextId) => this.interrupt(session, contextId),
        onDrain: (contextId, playout, progress) => {
          playout.enqueue(queued(contextId, this.flushOpus()));
          playout.enqueueControl(() => {
            progress.complete(contextId);
            this.endPlayout(contextId);
          });
        },
        onStop: (reason) => {
          session.bus.push(Route.Background, {
            kind: "metric.conversation",
            contextId: currentContextId,
            timestampMs: Date.now(),
            name: `browser.${reason}_playout_stopped`,
            value: "1",
          });
        },
        onClear: () => {
          this.sequences.clear();
          this.opus.reset();
        },
      },
    });
  }

  private opusFrames(pcm: Uint8Array, sampleRateHz: number): WireFrame[] {
    return this.opus.encode(pcm, sampleRateHz, this.resamplers).map(opusFrame);
  }

  private flushOpus(): WireFrame[] {
    return this.opus.downlinkActive ? this.opus.flush().map(opusFrame) : [];
  }

  private interrupt(session: VoiceAgentSession, contextId: string): void {
    this.sequences.delete(contextId);
    this.opus.reset();
    sendInterruption(session, contextId, (message) => this.send(message));
  }

  private endPlayout(contextId: string): void {
    this.sequences.delete(contextId);
    this.send({ type: "tts_end", ...(contextId ? { turnId: contextId } : {}) });
  }

  private sendAudio(contextId: string, { payload, encoding, sampleRateHz, durationMs }: WireFrame): boolean {
    if (this.binaryEnvelope && !announceTurnEpoch(this.turnEpochs, contextId, (message) => this.send(message))) {
      return false;
    }
    const sequence = (this.sequences.get(contextId) ?? 0) + 1;
    this.sequences.set(contextId, sequence);
    const described = this.send({
      type: "tts_chunk",
      turnId: contextId,
      sequence,
      sampleRateHz,
      encoding,
      channels: 1,
      byteLength: payload.byteLength,
      durationMs,
    });
    if (!described) return false;
    const wire = this.binaryEnvelope
      ? encodeSyrinxAudioEnvelope(
          {
            sequence,
            turnEpoch: this.turnEpochs.epochFor(contextId),
            sampleRateHz,
            encoding,
            durationMs,
            audioMode: this.opus.audioMode,
          },
          payload,
        )
      : payload;
    return sendCapped(this.options.socket, wire, this.options.limits.maxBufferedAmountBytes);
  }

  private send(message: object): boolean {
    return sendJsonCapped(this.options.socket, message, this.options.limits.maxBufferedAmountBytes);
  }
}

function opusFrame(payload: Uint8Array): WireFrame {
  return {
    payload,
    encoding: "opus",
    sampleRateHz: BROWSER_OPUS_SAMPLE_RATE_HZ,
    durationMs: BROWSER_OPUS_FRAME_DURATION_MS,
  };
}

function pcmFrame(payload: Uint8Array, sampleRateHz: number): WireFrame {
  return {
    payload,
    encoding: "pcm_s16le",
    sampleRateHz,
    durationMs: Math.round((payload.byteLength / 2 / sampleRateHz) * 1000),
  };
}

function rememberInputSequence(
  session: VoiceAgentSession,
  state: AudioSequenceState,
  contextId: string,
  sequence: number | undefined,
): void {
  if (sequence === undefined) return;
  const previous = state.lastSequence;
  if (previous !== null && sequence <= previous) {
    throw new Error(`Websocket audio sequence must increase monotonically: ${String(previous)} -> ${String(sequence)}`);
  }
  if (previous !== null && sequence > previous + 1) {
    session.bus.push(Route.Background, {
      kind: "metric.conversation",
      contextId,
      timestampMs: Date.now(),
      name: "websocket.audio_sequence_gap",
      value: gapValue(previous + 1, sequence),
    });
  }
  state.lastSequence = sequence;
}

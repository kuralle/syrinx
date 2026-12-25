import {
  Route,
  SYRINX_AUDIO_ENVELOPE_NAME,
  TurnEpochMap,
  encodeSyrinxAudioEnvelope,
  type AudioMode,
  type TextToSpeechAudioPacket,
  type TextToSpeechEndPacket,
  type TextToSpeechPlayoutProgressPacket,
  type UserAudioReceivedPacket,
  type UserTextReceivedPacket,
  type VoiceAgentSession,
  type VoiceAgentSessionEvents,
} from "@kuralle-syrinx/core";
import { TimerScheduler, type Scheduler } from "@kuralle-syrinx/core";
import { type StreamingPcm16Resampler } from "@kuralle-syrinx/core/audio";
import {
  BackgroundAudioMixer,
  wireBackgroundAudio,
  type BackgroundAudioConfig,
} from "./background-audio.js";
export type { BackgroundAudioConfig, BackgroundAudioSource } from "./background-audio.js";
import {
  createWorkersInboundSocket,
  type WorkersDurableObjectWebSocketContext,
  type WorkersInboundSocketController,
} from "@kuralle-syrinx/ws/workers";
import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";
import {
  BROWSER_OPUS_FRAME_DURATION_MS,
  BROWSER_OPUS_SAMPLE_RATE_HZ,
  BrowserOpusLink,
  parseCodecCapability,
  type CodecCapabilityMessage,
} from "./browser-opus.js";
import { announceTurnEpoch, parseTurnChange, type TurnChangeMessage } from "./turn-epoch.js";
import {
  type AudioSequenceState,
  type ManagedSession,
  type SessionStore,
} from "./session-store.js";
import {
  decodeInboundBinaryAudio,
  rememberContextSampleRate,
  resampleAudioBytes,
  socketDataToBytes,
} from "./inbound-audio.js";
import { TurnMetricsTracker, type TurnTimestampState } from "./turn-metrics.js";

export interface EdgeRecorder {
  onUserAudio(contextId: string, audio: Uint8Array, sampleRateHz: number): void;
  onAssistantAudio(contextId: string, audio: Uint8Array, sampleRateHz: number): void;
  finalize(meta: { sessionId: string; closedAtMs: number }): void | Promise<void>;
}

export interface VoiceEdgeWebSocketOptions {
  readonly createSession: (request: Request) => VoiceAgentSession | Promise<VoiceAgentSession>;
  readonly recorder?: EdgeRecorder;
  readonly sessionId?: (request: Request) => string;
  readonly contextId?: () => string;
  readonly inputSampleRateHz?: number;
  readonly outputSampleRateHz?: number;
  readonly startupTimeoutMs?: number;
  readonly maxSessionDurationMs?: number;
  readonly maxInboundMessageBytes?: number;
  readonly resumeWindowMs?: number;
  readonly keepAliveIntervalMs?: number;
  readonly idleTimeoutMs?: number;
  readonly rawBinaryInput?: boolean;
  readonly browserOpusDownlink?: boolean;
  readonly audioMode?: AudioMode;
  readonly backgroundAudio?: BackgroundAudioConfig;
  readonly sessionStore: SessionStore;
  readonly scheduler?: Scheduler;
}

export interface VoiceEdgeWebSocketUpgrade {
  readonly response: Response;
  readonly controller?: WorkersInboundSocketController;
}

type ClientMessage =
  | TurnChangeMessage
  | { readonly type: "text"; readonly text: string; readonly contextId?: string }
  | { readonly type: "audio"; readonly audio: string; readonly contextId?: string; readonly sampleRateHz: number; readonly sequence?: number }
  | { readonly type: "client_interrupt"; readonly assistantContextId?: string; readonly contextId?: string }
  | { readonly type: "playout_progress"; readonly contextId?: string; readonly playedOutMs: number; readonly complete?: boolean }
  | CodecCapabilityMessage
  | { readonly type: "ping" };

interface EdgeConnectionState {
  managed: ManagedSession | null;
  readonly initialContextId: string;
  readonly streamingResamplers: Map<string, StreamingPcm16Resampler>;
  readonly turnEpochs: TurnEpochMap;
  readonly opus: BrowserOpusLink;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_SESSION_DURATION_MS = 30 * 60_000;
const DEFAULT_MAX_INBOUND_MESSAGE_BYTES = 2 * 1024 * 1024;
const DEFAULT_RESUME_WINDOW_MS = 15_000;
const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const KEEP_ALIVE_KEY = "voice.edge.keep_alive";

export function createVoiceEdgeWebSocketResponse(
  request: Request,
  options: VoiceEdgeWebSocketOptions,
  ctx?: WorkersDurableObjectWebSocketContext,
): Response {
  return createVoiceEdgeWebSocketUpgrade(request, options, ctx).response;
}

export function createVoiceEdgeWebSocketUpgrade(
  request: Request,
  options: VoiceEdgeWebSocketOptions,
  ctx?: WorkersDurableObjectWebSocketContext,
): VoiceEdgeWebSocketUpgrade {
  const inbound = createWorkersInboundSocket(ctx);
  void runVoiceEdgeWebSocketConnection(inbound.socket, request, options);
  return { response: inbound.response, controller: inbound.controller };
}

export async function runVoiceEdgeWebSocketConnection(
  socket: ManagedSocket,
  request: Request,
  options: VoiceEdgeWebSocketOptions,
): Promise<void> {
  const scheduler = options.scheduler ?? new TimerScheduler();
  const contextIdFn = options.contextId ?? defaultContextId;
  const inputSampleRateHz = positiveInteger(options.inputSampleRateHz) ?? 16000;
  const outputSampleRateHz = positiveInteger(options.outputSampleRateHz) ?? 16000;
  const startupTimeoutMs = nonNegativeInteger(options.startupTimeoutMs) ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const maxSessionDurationMs = nonNegativeInteger(options.maxSessionDurationMs) ?? DEFAULT_MAX_SESSION_DURATION_MS;
  const maxInboundMessageBytes = positiveInteger(options.maxInboundMessageBytes) ?? DEFAULT_MAX_INBOUND_MESSAGE_BYTES;
  const resumeWindowMs = nonNegativeInteger(options.resumeWindowMs) ?? DEFAULT_RESUME_WINDOW_MS;
  const keepAliveIntervalMs = nonNegativeInteger(options.keepAliveIntervalMs) ?? DEFAULT_KEEP_ALIVE_INTERVAL_MS;
  const idleTimeoutMs = nonNegativeInteger(options.idleTimeoutMs) ?? DEFAULT_IDLE_TIMEOUT_MS;
  const rawBinaryInput = options.rawBinaryInput ?? false;
  const state: EdgeConnectionState = {
    managed: null,
    initialContextId: contextIdFn(),
    streamingResamplers: new Map(),
    turnEpochs: new TurnEpochMap("server"),
    opus: new BrowserOpusLink(options.browserOpusDownlink ?? true, options.audioMode, false),
  };
  const disposers: Array<() => void> = [() => state.opus.close()];
  const pendingMessages: Array<{ data: SocketData; isBinary: boolean; byteLength: number }> = [];
  let pendingMessageBytes = 0;
  let ready = false;
  let closed = false;
  let maxSessionTimedOut = false;
  let lastClientMessageMs = Date.now();
  let session: VoiceAgentSession | null = null;

  const sendError = (message: string): void => {
    sendJson(socket, {
      type: "error",
      component: "transport",
      category: "invalid_input",
      message,
    });
  };

  const processMessage = (data: SocketData, isBinary: boolean): void => {
    if (!session || !state.managed) return;
    const managed = state.managed;
    options.sessionStore.update(managed.id, (stored) => {
      stored.currentContextId = handleClientMessage(
        session!,
        data,
        isBinary,
        stored.currentContextId,
        contextIdFn,
        inputSampleRateHz,
        rawBinaryInput,
        stored.contextSampleRates,
        stored.inputSequence,
        state,
      );
    });
  };

  socket.onMessage((data, isBinary) => {
    try {
      lastClientMessageMs = Date.now();
      const byteLength = socketDataByteLength(data);
      if (byteLength > maxInboundMessageBytes) {
        sendError(`Websocket message exceeds maxInboundMessageBytes (${String(maxInboundMessageBytes)})`);
        socket.dispose();
        return;
      }
      if (!ready) {
        pendingMessageBytes += byteLength;
        if (pendingMessageBytes > maxInboundMessageBytes) {
          sendError(`Pending websocket input exceeds maxInboundMessageBytes (${String(maxInboundMessageBytes)}) before session ready`);
          socket.dispose();
          return;
        }
        pendingMessages.push({ data: cloneSocketData(data), isBinary, byteLength });
        return;
      }
      processMessage(data, isBinary);
    } catch (err) {
      sendError(err instanceof Error ? err.message : String(err));
    }
  });

  const teardownConnection = (): void => {
    if (closed) return;
    closed = true;
    for (const dispose of disposers.splice(0)) dispose();
    if (state.managed) {
      state.managed.connectionCount = Math.max(0, state.managed.connectionCount - 1);
      void options.sessionStore.release(state.managed.id, maxSessionTimedOut ? 0 : resumeWindowMs);
    }
    if (options.recorder) {
      void Promise.resolve(
        options.recorder.finalize({ sessionId: state.managed?.id ?? "unknown", closedAtMs: Date.now() }),
      ).catch(() => undefined);
    }
  };
  socket.onClose(teardownConnection);
  socket.onError(teardownConnection);

  try {
    const requestedSessionId = sanitizeSessionId(
      options.sessionId?.(request) ?? sessionIdFromRequest(request) ?? defaultSessionId(),
    );
    let admissionStartedAtMs: number | undefined;
    let admissionEndedAtMs: number | undefined;
    const leased = await withScheduledTimeout(
      options.sessionStore.lease(requestedSessionId, async () => {
        admissionStartedAtMs = Date.now();
        const sess = await options.createSession(request);
        if (closed) {
          await sess.close().catch(() => undefined);
          throw new Error("websocket session startup aborted");
        }
        await sess.start();
        admissionEndedAtMs = Date.now();
        if (closed) {
          await sess.close().catch(() => undefined);
          throw new Error("websocket session startup aborted");
        }
        return {
          id: requestedSessionId,
          session: sess,
          currentContextId: state.initialContextId,
          contextSampleRates: new Map(),
          inputSequence: { lastSequence: null },
          turnMetricsTurns: new Map(),
          closeTimer: null,
          connectionCount: 1,
        };
      }),
      startupTimeoutMs,
      scheduler,
      "voice.edge.startup_timeout",
    );
    state.managed = leased.managed;
    session = leased.managed.session;
    if (closed) {
      await options.sessionStore.release(leased.managed.id, 0);
      return;
    }
    wireEdgeSessionEvents(
      session,
      socket,
      disposers,
      outputSampleRateHz,
      leased.managed.turnMetricsTurns,
      state,
      options.recorder,
      options.backgroundAudio ? new BackgroundAudioMixer(options.backgroundAudio) : undefined,
    );
    if (options.recorder) {
      const recorder = options.recorder;
      disposers.push(
        session.bus.on("user.audio_received", (pkt) => {
          const audio = pkt as UserAudioReceivedPacket;
          recorder.onUserAudio(audio.contextId, audio.audio, inputSampleRateHz);
        }),
      );
    }
    if (maxSessionDurationMs > 0) {
      scheduler.schedule("voice.edge.max_session_duration", maxSessionDurationMs, () => {
        maxSessionTimedOut = true;
        sendJson(socket, {
          type: "error",
          component: "transport",
          category: "session_timeout",
          message: "Websocket max session duration exceeded",
        });
        socket.dispose();
      });
      disposers.push(() => scheduler.cancel("voice.edge.max_session_duration"));
    }
    if (keepAliveIntervalMs > 0) {
      const heartbeat = (): void => {
        if (closed) return;
        if (idleTimeoutMs > 0 && Date.now() - lastClientMessageMs > idleTimeoutMs) {
          sendJson(socket, {
            type: "error",
            component: "transport",
            category: "idle_timeout",
            message: `Websocket idle for more than idleTimeoutMs (${String(idleTimeoutMs)})`,
          });
          socket.dispose();
          return;
        }
        scheduler.schedule(KEEP_ALIVE_KEY, keepAliveIntervalMs, heartbeat);
      };
      scheduler.schedule(KEEP_ALIVE_KEY, keepAliveIntervalMs, heartbeat);
      disposers.push(() => scheduler.cancel(KEEP_ALIVE_KEY));
    }
    sendJson(socket, {
      type: "ready",
      sessionId: leased.managed.id,
      turnId: leased.managed.currentContextId,
      turnEpoch: state.turnEpochs.epochFor(leased.managed.currentContextId),
      resumed: leased.resumed,
      resumeWindowMs,
      maxSessionDurationMs,
      audio: {
        inputSampleRateHz,
        outputSampleRateHz,
        encoding: "pcm_s16le",
        supportedInputCodecs: ["pcm_s16le", "opus"],
        channels: 1,
        binaryEnvelope: SYRINX_AUDIO_ENVELOPE_NAME,
        rawBinaryInput,
        maxInboundMessageBytes,
      },
    });
    const readyAtMs = Date.now();
    ready = true;
    session.noteSessionStart({
      ...(admissionStartedAtMs !== undefined ? { admissionStartedAtMs } : {}),
      ...(admissionEndedAtMs !== undefined ? { admissionEndedAtMs } : {}),
      readyAtMs,
    });
    for (const pending of pendingMessages.splice(0)) {
      pendingMessageBytes -= pending.byteLength;
      processMessage(pending.data, pending.isBinary);
    }
  } catch (err) {
    sendJson(socket, {
      type: "error",
      component: "session",
      category: "initialization",
      message: err instanceof Error ? err.message : String(err),
    });
    socket.dispose();
  }
}

function wireEdgeSessionEvents(
  session: VoiceAgentSession,
  socket: ManagedSocket,
  disposers: Array<() => void>,
  outputSampleRateHz: number,
  turnMetricsTurns: Map<string, TurnTimestampState>,
  { opus, streamingResamplers, turnEpochs }: EdgeConnectionState,
  recorder?: EdgeRecorder,
  backgroundAudio?: BackgroundAudioMixer,
): void {
  if (backgroundAudio) wireBackgroundAudio(session, backgroundAudio);

  const turnMetrics = new TurnMetricsTracker(
    session,
    (message) => sendJson(socket, message),
    turnMetricsTurns,
    { finalizeOnTtsEnd: true },
  );
  turnMetrics.wire(disposers);
  const onSession = <K extends keyof VoiceAgentSessionEvents>(
    event: K,
    handler: VoiceAgentSessionEvents[K],
  ): void => {
    session.on(event, handler);
    disposers.push(() => session.off(event, handler));
  };

  onSession("user_input_final", (event) => {
    if (!event.text.trim()) return;
    sendJson(socket, { type: "stt_output", turnId: event.turnId, transcript: event.text, confidence: event.confidence });
  });
  onSession("agent_text_delta", (event) => {
    sendJson(socket, { type: "agent_chunk", turnId: event.turnId, text: event.delta });
  });
  onSession("tool_call_cue", (event) => {
    sendJson(socket, {
      type: `tool_call_${event.phase}`,
      turnId: event.turnId,
      toolId: event.toolId,
      toolName: event.toolName,
      ...(event.afterMs !== undefined ? { afterMs: event.afterMs } : {}),
    });
  });
  onSession("agent_finished", (event) => {
    sendJson(socket, { type: "agent_end", turnId: event.turnId });
  });
  onSession("error", (event) => {
    sendJson(socket, { type: "error", component: event.stage, category: event.category, message: event.message });
  });

  const ttsSequences = new Map<string, number>();
  const sendAudio = (
    contextId: string,
    audio: Uint8Array,
    encoding: "pcm_s16le" | "opus",
    sampleRateHz: number,
    durationMs: number,
  ): void => {
    const sequence = (ttsSequences.get(contextId) ?? 0) + 1;
    ttsSequences.set(contextId, sequence);
    announceTurnEpoch(turnEpochs, contextId, (message) => {
      sendJson(socket, message);
      return true;
    });
    sendJson(socket, {
      type: "tts_chunk",
      turnId: contextId,
      sequence,
      sampleRateHz,
      encoding,
      channels: 1,
      byteLength: audio.byteLength,
      durationMs,
    });
    socket.send(encodeSyrinxAudioEnvelope(
      {
        sequence,
        turnEpoch: turnEpochs.epochFor(contextId),
        sampleRateHz,
        encoding,
        durationMs,
        audioMode: opus.audioMode,
      },
      audio,
    ));
  };
  const sendOpus = (contextId: string, packets: readonly Uint8Array[]): void => {
    for (const packet of packets) {
      sendAudio(contextId, packet, "opus", BROWSER_OPUS_SAMPLE_RATE_HZ, BROWSER_OPUS_FRAME_DURATION_MS);
    }
  };
  disposers.push(
    session.bus.on("tts.audio", (pkt) => {
      const audio = pkt as TextToSpeechAudioPacket;
      const ttsSampleRate = requireTtsAudioSampleRate(audio.sampleRateHz) ?? outputSampleRateHz;
      recorder?.onAssistantAudio(audio.contextId, audio.audio, ttsSampleRate);
      const wireAudio = backgroundAudio ? backgroundAudio.mix(audio.audio, ttsSampleRate) : audio.audio;
      if (opus.downlinkActive) {
        sendOpus(audio.contextId, opus.encode(wireAudio, ttsSampleRate, streamingResamplers));
        return;
      }
      sendAudio(audio.contextId, wireAudio, "pcm_s16le", ttsSampleRate, pcm16DurationMs(wireAudio, ttsSampleRate));
    }),
    session.bus.on("tts.end", (pkt) => {
      const end = pkt as TextToSpeechEndPacket;
      sendOpus(end.contextId, opus.flush());
      ttsSequences.delete(end.contextId);
      sendJson(socket, { type: "tts_end", ...(end.contextId ? { turnId: end.contextId } : {}) });
    }),
    session.bus.on("eos.turn_complete", (pkt) => {
      const turn = pkt as { contextId: string; text?: string };
      const committedUser = session
        .committedTranscript(turn.contextId)
        .find((message) => message.role === "user");
      sendJson(socket, {
        type: "turn_complete",
        turnId: turn.contextId,
        transcript: committedUser?.text ?? turn.text ?? "",
      });
    }),
    session.bus.on("interrupt.detected", (pkt) => {
      const interrupt = pkt as { contextId: string };
      ttsSequences.delete(interrupt.contextId);
      opus.reset();
      const committedAssistant = [...session.committedTranscript(interrupt.contextId)]
        .reverse()
        .find((message) => message.role === "assistant");
      sendJson(socket, { type: "audio_clear", turnId: interrupt.contextId, reason: "barge_in" });
      sendJson(socket, {
        type: "agent_interrupted",
        turnId: interrupt.contextId,
        reason: "barge_in",
        ...(committedAssistant?.text ? { text: committedAssistant.text } : {}),
      });
    }),
  );
}

function handleClientMessage(
  session: VoiceAgentSession,
  data: SocketData,
  isBinary: boolean,
  currentContextId: string,
  contextId: () => string,
  inputSampleRateHz: number,
  rawBinaryInput: boolean,
  contextSampleRates: Map<string, number>,
  inputSequence: AudioSequenceState,
  { opus, streamingResamplers, turnEpochs }: EdgeConnectionState,
): string {
  if (isBinary) {
    const binaryAudio = decodeInboundBinaryAudio(
      socketDataToBytes(data),
      inputSampleRateHz,
      rawBinaryInput,
      turnEpochs,
      inputSampleRateHz,
      streamingResamplers,
      (wire, sampleRateHz) => opus.decode(wire, sampleRateHz),
    );
    const nextContextId = binaryAudio.contextId ?? currentContextId;
    if (nextContextId !== currentContextId) {
      session.bus.push(Route.Main, {
        kind: "turn.change",
        contextId: nextContextId,
        previousContextId: currentContextId,
        reason: "websocket_binary_audio_turn",
        timestampMs: Date.now(),
      });
    }
    rememberContextSampleRate(contextSampleRates, nextContextId, binaryAudio.sampleRateHz);
    rememberInputSequence(session, inputSequence, nextContextId, binaryAudio.sequence);
    const audio = resampleAudioBytes(binaryAudio.audio, binaryAudio.sampleRateHz, inputSampleRateHz, streamingResamplers);
    session.media.pushInbound(audio, inputSampleRateHz, nextContextId, Date.now(), "pcm_s16le", binaryAudio.turnEpoch);
    return nextContextId;
  }
  const message = parseClientMessage(JSON.parse(typeof data === "string" ? data : textDecoder.decode(data)));
  if (message.type === "ping") return currentContextId;
  if (message.type === "codec_capability") {
    opus.negotiate(message.downlinkEncoding === "opus", message.audioMode);
    return currentContextId;
  }
  if (message.type === "turn_change") {
    turnEpochs.register(message.turnEpoch, message.turnId);
    return currentContextId;
  }
  if (message.type === "client_interrupt") {
    const interruptedContextId = message.assistantContextId ?? message.contextId ?? currentContextId;
    if (interruptedContextId) session.requestClientInterrupt(interruptedContextId);
    return currentContextId;
  }
  if (message.type === "playout_progress") {
    const progressContextId = message.contextId ?? currentContextId;
    if (progressContextId) {
      session.bus.push(Route.Main, {
        kind: "tts.playout_progress",
        contextId: progressContextId,
        timestampMs: Date.now(),
        playedOutMs: message.playedOutMs,
        complete: message.complete ?? false,
      } satisfies TextToSpeechPlayoutProgressPacket);
    }
    return currentContextId;
  }
  if (message.type === "text") {
    const nextContextId = message.contextId ?? contextId();
    session.bus.push(Route.Main, {
      kind: "turn.change",
      contextId: nextContextId,
      previousContextId: currentContextId,
      reason: "websocket_text_turn",
      timestampMs: Date.now(),
    });
    session.bus.push(Route.Main, {
      kind: "user.text_received",
      contextId: nextContextId,
      timestampMs: Date.now(),
      text: message.text,
    } satisfies UserTextReceivedPacket);
    return nextContextId;
  }
  const nextContextId = message.contextId ?? currentContextId;
  if (nextContextId !== currentContextId) {
    session.bus.push(Route.Main, {
      kind: "turn.change",
      contextId: nextContextId,
      previousContextId: currentContextId,
      reason: "websocket_audio_turn",
      timestampMs: Date.now(),
    });
  }
  rememberContextSampleRate(contextSampleRates, nextContextId, message.sampleRateHz);
  rememberInputSequence(session, inputSequence, nextContextId, message.sequence);
  const audio = resampleAudioBytes(decodeBase64(message.audio), message.sampleRateHz, inputSampleRateHz, streamingResamplers);
  session.media.pushInbound(audio, inputSampleRateHz, nextContextId);
  return nextContextId;
}

function parseClientMessage(value: unknown): ClientMessage {
  if (!isRecord(value)) throw new Error("Websocket JSON message must be an object");
  if (value.type === "ping") return { type: "ping" };
  if (value.type === "turn_change") return parseTurnChange(value);
  if (value.type === "codec_capability") return parseCodecCapability(value);
  if (value.type === "client_interrupt") {
    return {
      type: "client_interrupt",
      assistantContextId: optionalString(value.assistantContextId),
      contextId: optionalString(value.contextId),
    };
  }
  if (value.type === "playout_progress") {
    const playedOutMs = nonNegativeInteger(value.playedOutMs);
    if (playedOutMs === null) {
      throw new Error("Websocket playout_progress playedOutMs must be a non-negative integer");
    }
    return {
      type: "playout_progress",
      contextId: optionalString(value.contextId),
      playedOutMs,
      complete: typeof value.complete === "boolean" ? value.complete : undefined,
    };
  }
  if (value.type === "text") {
    const text = optionalString(value.text);
    if (!text) throw new Error("Websocket JSON text must be a non-empty string");
    return { type: "text", text, contextId: optionalString(value.contextId) };
  }
  if (value.type === "audio") {
    const audio = optionalString(value.audio);
    const sampleRateHz = positiveInteger(value.sampleRateHz);
    if (!audio) throw new Error("Websocket JSON audio must be a non-empty base64 string");
    if (!sampleRateHz) throw new Error("JSON websocket audio sampleRateHz must be a positive integer");
    return {
      type: "audio",
      audio,
      contextId: optionalString(value.contextId),
      sampleRateHz,
      sequence: nonNegativeInteger(value.sequence) ?? undefined,
    };
  }
  throw new Error("Unsupported client message type");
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
      value: JSON.stringify({ expected: previous + 1, actual: sequence, missed: sequence - previous - 1 }),
    });
  }
  state.lastSequence = sequence;
}

function sendJson(socket: ManagedSocket, value: unknown): void {
  if (!socket.isOpen) return;
  socket.send(JSON.stringify(value));
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function decodeBase64(value: string): Uint8Array {
  const raw = globalThis.atob(value);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function socketDataByteLength(data: SocketData): number {
  return typeof data === "string" ? textEncoder.encode(data).byteLength : data.byteLength;
}

function cloneSocketData(data: SocketData): SocketData {
  return typeof data === "string" ? data : data.slice();
}

function sessionIdFromRequest(request: Request): string | null {
  try {
    const parsed = new URL(request.url);
    return parsed.searchParams.get("sessionId") ?? parsed.searchParams.get("session_id");
  } catch {
    return null;
  }
}

function sanitizeSessionId(value: string): string {
  const trimmed = value.trim();
  if (/^[A-Za-z0-9_.:-]{1,128}$/.test(trimmed)) return trimmed;
  return defaultSessionId();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return null;
  return value;
}

function nonNegativeInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function requireTtsAudioSampleRate(value: unknown): number | null {
  return positiveInteger(value);
}

function pcm16DurationMs(audio: Uint8Array, sampleRateHz: number): number {
  if (sampleRateHz <= 0) return 0;
  return Math.round((audio.byteLength / 2 / sampleRateHz) * 1000);
}

function defaultContextId(): string {
  return `turn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function defaultSessionId(): string {
  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function withScheduledTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  scheduler: Scheduler,
  key: string,
): Promise<T> {
  if (timeoutMs <= 0) return await promise;
  let settled = false;
  return await new Promise<T>((resolve, reject) => {
    scheduler.schedule(key, timeoutMs, () => {
      if (settled) return;
      settled = true;
      reject(new Error(`websocket session startup exceeded ${String(timeoutMs)}ms`));
    });
    promise
      .then((value) => {
        if (settled) return;
        settled = true;
        scheduler.cancel(key);
        resolve(value);
      })
      .catch((err: unknown) => {
        if (settled) return;
        settled = true;
        scheduler.cancel(key);
        reject(err);
      });
  });
}

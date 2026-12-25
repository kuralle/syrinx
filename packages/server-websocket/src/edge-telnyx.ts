import {
  Route,
  TimerScheduler,
  type Scheduler,
  type VoiceAgentSession,
  type TextToSpeechAudioPacket,
  type UserAudioReceivedPacket,
} from "@kuralle-syrinx/core";
import {
  pcm16BytesToSamples,
  pcm16SamplesToBytes,
  closeStreamingResamplers,
  resamplePcm16Streaming,
  type StreamingPcm16Resampler,
} from "@kuralle-syrinx/core/audio";
import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";
import {
  BackgroundAudioMixer,
  wireBackgroundAudio,
  type BackgroundAudioConfig,
} from "./background-audio.js";
import {
  createWorkersInboundSocket,
  type WorkersDurableObjectWebSocketContext,
} from "@kuralle-syrinx/ws/workers";
import type { SessionStore, ManagedSession } from "./session-store.js";
import {
  createTelnyxG722State,
  decodeTelnyxInboundPayload,
  defaultTelnyxContextId,
  encodeTelnyxOutboundPayload,
  negotiateTelnyxInboundPassthrough,
  splitTelnyxEncodedFrames,
  telnyxWireEncoding,
  validateTelnyxStart,
  wireSampleRateForCodec,
  type TelnyxCodec,
  type TelnyxG722State,
  type TelnyxStartPayload,
} from "./telnyx-codec.js";
import { onUserTurnEnd } from "./user-turn-end.js";

const DEFAULT_RESUME_WINDOW_MS = 15_000;
const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const KEEP_ALIVE_KEY = "voice.edge.telnyx.keep_alive";
const WIRE_FRAME_MS = 20;

export interface TelnyxEdgeWebSocketOptions {
  readonly sessionStore: SessionStore;
  readonly createSession: (request: Request) => VoiceAgentSession | Promise<VoiceAgentSession>;
  readonly scheduler?: Scheduler;
  readonly engineSampleRateHz?: number;
  readonly bidirectionalCodec?: TelnyxCodec;
  readonly backgroundAudio?: BackgroundAudioConfig;
  readonly backgroundIdleFrameMs?: number;
  readonly resumeWindowMs?: number;
  readonly keepAliveIntervalMs?: number;
  readonly idleTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
}

export interface TelnyxEdgeWebSocketUpgrade {
  readonly response: Response;
  readonly controller: ReturnType<typeof createWorkersInboundSocket>["controller"];
}

export function createTelnyxEdgeWebSocketUpgrade(
  request: Request,
  options: TelnyxEdgeWebSocketOptions,
  ctx?: WorkersDurableObjectWebSocketContext,
): TelnyxEdgeWebSocketUpgrade {
  const inbound = createWorkersInboundSocket(ctx);
  void runTelnyxEdgeWebSocketConnection(inbound.socket, request, options);
  return { response: inbound.response, controller: inbound.controller };
}

export async function runTelnyxEdgeWebSocketConnection(
  socket: ManagedSocket,
  request: Request,
  options: TelnyxEdgeWebSocketOptions,
): Promise<void> {
  const scheduler = options.scheduler ?? new TimerScheduler();
  const engineRate = options.engineSampleRateHz ?? 16_000;
  const defaultCodec: TelnyxCodec = options.bidirectionalCodec ?? "PCMU";
  const resumeWindowMs = options.resumeWindowMs ?? DEFAULT_RESUME_WINDOW_MS;
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DEFAULT_KEEP_ALIVE_INTERVAL_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;

  const uplinkResamplers = new Map<string, StreamingPcm16Resampler>();
  const downlinkResamplers = new Map<string, StreamingPcm16Resampler>();
  const disposers: Array<() => void> = [];
  let session: VoiceAgentSession | null = null;
  let managed: ManagedSession | null = null;
  let pendingLease: Promise<{ managed: ManagedSession }> | null = null;
  let sessionId = "";
  let streamId = "";
  let contextId = "";
  let contextBase = "";
  let turnCounter = 0;
  let closed = false;
  let stopped = false;
  let lastClientMessageMs = Date.now();
  let wireCodec: TelnyxCodec = defaultCodec;
  let wireSampleRateHz = wireSampleRateForCodec(defaultCodec);
  let g722: TelnyxG722State = createTelnyxG722State(defaultCodec);
  let started = false;
  let inboundPassthrough = false;

  const sendTelnyxJson = (value: unknown): void => {
    if (!socket.isOpen) return;
    socket.send(JSON.stringify(value));
  };

  const sendMedia = (payload: Uint8Array): void => {
    sendTelnyxJson({ event: "media", media: { payload: bytesToBase64(payload) } });
  };

  const encodeWirePayload = (samplesAtWireRate: Int16Array): Uint8Array =>
    encodeTelnyxOutboundPayload(samplesAtWireRate, wireCodec, g722);

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    scheduler.cancel(KEEP_ALIVE_KEY);
    scheduler.cancel("voice.edge.telnyx.startup");
    for (const dispose of disposers.splice(0)) dispose();
    closeStreamingResamplers(uplinkResamplers);
    closeStreamingResamplers(downlinkResamplers);
    if (managed && sessionId) {
      managed.connectionCount = Math.max(0, managed.connectionCount - 1);
      void options.sessionStore.release(sessionId, stopped ? 0 : resumeWindowMs);
    } else if (pendingLease && sessionId) {
      const id = sessionId;
      void pendingLease
        .then((leased) => {
          leased.managed.connectionCount = Math.max(0, leased.managed.connectionCount - 1);
          return options.sessionStore.release(id, 0);
        })
        .catch(() => undefined);
    }
  };

  socket.onClose(() => {
    cleanup();
  });
  socket.onError(() => {
    cleanup();
  });

  const pendingMessages: Array<{ data: SocketData; isBinary: boolean }> = [];
  let pendingBytes = 0;
  let liveHandler: ((data: SocketData, isBinary: boolean) => void) | null = null;
  socket.onMessage((data: SocketData, isBinary: boolean) => {
    lastClientMessageMs = Date.now();
    if (liveHandler) {
      liveHandler(data, isBinary);
      return;
    }
    const byteLength = typeof data === "string" ? data.length : (data as ArrayBuffer | Uint8Array).byteLength;
    if (pendingBytes + byteLength > 2 * 1024 * 1024) return;
    pendingBytes += byteLength;
    pendingMessages.push({ data, isBinary });
  });

  try {
    const url = new URL(request.url);
    sessionId = url.searchParams.get("sessionId")?.trim() || crypto.randomUUID();

    const startupTimer = new Promise<never>((_, reject) => {
      scheduler.schedule("voice.edge.telnyx.startup", startupTimeoutMs, () => {
        reject(new Error("telnyx session startup timeout"));
      });
    });
    pendingLease = options.sessionStore.lease(sessionId, async () => {
      const sess = await options.createSession(request);
      await sess.start();
      return {
        id: sessionId,
        session: sess,
        currentContextId: "",
        contextSampleRates: new Map(),
        inputSequence: { lastSequence: null },
        turnMetricsTurns: new Map(),
        closeTimer: null,
        connectionCount: 1,
      };
    });
    const leased = await Promise.race([pendingLease, startupTimer]);
    pendingLease = null;
    scheduler.cancel("voice.edge.telnyx.startup");
    managed = leased.managed;
    session = managed.session;
    if (closed) {
      managed.connectionCount = Math.max(0, managed.connectionCount - 1);
      await options.sessionStore.release(sessionId, 0);
      return;
    }

    const backgroundAudio = options.backgroundAudio
      ? new BackgroundAudioMixer(options.backgroundAudio)
      : null;
    if (backgroundAudio) {
      wireBackgroundAudio(session, backgroundAudio);
      const idleFrameMs = options.backgroundIdleFrameMs ?? 200;
      const idleTimer = setInterval(() => {
        if (!streamId || !started || stopped || closed || !socket.isOpen) return;
        const frame = backgroundAudio.idleFrame(idleFrameMs, wireSampleRateHz);
        if (!frame) return;
        sendMedia(encodeWirePayload(pcm16BytesToSamples(frame)));
      }, idleFrameMs);
      disposers.push(() => clearInterval(idleTimer));
    }

    disposers.push(
      session.bus.on("tts.audio", (pkt) => {
        if (!streamId || !started) return;
        const audio = pkt as TextToSpeechAudioPacket;
        if (audio.encoding === "mulaw" || audio.encoding === "alaw") {
          splitTelnyxEncodedFrames(audio.audio, wireCodec, wireSampleRateHz, WIRE_FRAME_MS).forEach(sendMedia);
          return;
        }
        const sourceRate = audio.sampleRateHz ?? engineRate;
        const wireAudio = backgroundAudio ? backgroundAudio.mix(audio.audio, sourceRate) : audio.audio;
        const samples = pcm16BytesToSamples(wireAudio);
        const resampled = resamplePcm16Streaming(downlinkResamplers, samples, sourceRate, wireSampleRateHz);
        sendMedia(encodeWirePayload(resampled));
      }),
      session.bus.on("interrupt.detected", () => {
        if (!streamId || !started) return;
        sendTelnyxJson({ event: "clear" });
      }),
      onUserTurnEnd(session.bus, () => {
        if (!contextBase) return;
        turnCounter += 1;
        contextId = `${contextBase}-t${String(turnCounter)}`;
      }),
    );

    if (keepAliveIntervalMs > 0) {
      const heartbeat = (): void => {
        if (closed) return;
        if (idleTimeoutMs > 0 && Date.now() - lastClientMessageMs > idleTimeoutMs) {
          socket.dispose();
          return;
        }
        scheduler.schedule(KEEP_ALIVE_KEY, keepAliveIntervalMs, heartbeat);
      };
      scheduler.schedule(KEEP_ALIVE_KEY, keepAliveIntervalMs, heartbeat);
    }

    const handleMessage = (data: SocketData, isBinary: boolean): void => {
      if (isBinary || closed || !session) return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(socketDataToText(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const event = message["event"];
      if (event === "connected" || event === "mark" || event === "dtmf") return;
      if (event === "start") {
        const start = (message["start"] ?? {}) as TelnyxStartPayload;
        streamId =
          (typeof message["stream_id"] === "string" && message["stream_id"]) ||
          (typeof start.stream_id === "string" && start.stream_id) ||
          "";
        try {
          if (start.media_format) {
            const format = validateTelnyxStart(start);
            wireCodec = format.codec;
            wireSampleRateHz = format.sampleRateHz;
            g722 = createTelnyxG722State(wireCodec);
          } else {
            wireCodec = defaultCodec;
            wireSampleRateHz = wireSampleRateForCodec(defaultCodec);
            g722 = createTelnyxG722State(defaultCodec);
          }
        } catch {
        }
        inboundPassthrough = negotiateTelnyxInboundPassthrough(
          session,
          wireCodec,
          wireCodec,
          options.backgroundAudio !== undefined,
        );
        contextBase = defaultTelnyxContextId({
          ...start,
          stream_id: streamId || start.stream_id,
        });
        contextId = contextBase;
        started = true;
        return;
      }
      if (event === "media") {
        const media = (message["media"] ?? {}) as Record<string, unknown>;
        const payload = typeof media["payload"] === "string" ? media["payload"] : "";
        if (!payload || !contextId || !started) return;
        const encoded = base64ToBytes(payload);
        const toEnginePcm = (): Uint8Array => {
          const pcmWire = decodeTelnyxInboundPayload(encoded, wireCodec, g722);
          return pcm16SamplesToBytes(resamplePcm16Streaming(uplinkResamplers, pcmWire, wireSampleRateHz, engineRate));
        };
        session.bus.push(Route.Media, {
          kind: "user.audio_received",
          contextId,
          timestampMs: Date.now(),
          ...(inboundPassthrough
            ? { audio: encoded, encoding: telnyxWireEncoding(wireCodec), sampleRateHz: wireSampleRateHz }
            : { audio: toEnginePcm(), sampleRateHz: engineRate }),
        } satisfies UserAudioReceivedPacket);
        return;
      }
      if (event === "stop") {
        stopped = true;
        started = false;
        socket.dispose();
      }
    };
    liveHandler = handleMessage;
    for (const queued of pendingMessages.splice(0)) {
      handleMessage(queued.data, queued.isBinary);
    }
  } catch (err) {
    sendTelnyxJson({
      event: "error",
      payload: {
        code: 100003,
        title: "syrinx_transport_error",
        detail: err instanceof Error ? err.message : String(err),
      },
    });
    socket.dispose();
    cleanup();
  }
}

const utf8Decoder = new TextDecoder();

type Uint8ArrayWithBase64 = Uint8Array & { toBase64?: () => string };
type Uint8ArrayConstructorWithBase64 = Uint8ArrayConstructor & {
  fromBase64?: (input: string) => Uint8Array;
};

function socketDataToText(data: SocketData): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return utf8Decoder.decode(new Uint8Array(data));
  return utf8Decoder.decode(data as Uint8Array);
}

function base64ToBytes(value: string): Uint8Array {
  const native = Uint8Array as Uint8ArrayConstructorWithBase64;
  if (typeof native.fromBase64 === "function") return native.fromBase64(value);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  const typed = bytes as Uint8ArrayWithBase64;
  if (typeof typed.toBase64 === "function") return typed.toBase64();
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

import type { PipelineBus } from "@kuralle-syrinx/core";
import {
  Route,
  type AudioCapabilities,
  type AudioFormat,
  type PluginConfig,
  type RetryConfig,
  type TextToSpeechAudioPacket,
  type TextToSpeechEndPacket,
  type TtsErrorPacket,
  type VoicePlugin,
  assertAudioPayload,
  audioBytesPerSample,
  categorizeTtsError,
  isRecoverable,
  optionalStringConfig,
  readProviderRetryConfig,
  requireStringConfig,
} from "@kuralle-syrinx/core";
import { deepgramAudioFormat } from "./audio-format.js";
import { WebSocketConnection, type SocketData, type SocketFactory } from "@kuralle-syrinx/ws";

const SPEAK = (text: string): string => JSON.stringify({ type: "Speak", text });
const FLUSH_MSG = JSON.stringify({ type: "Flush" });
const CLEAR_MSG = JSON.stringify({ type: "Clear" });
const EMPTY = new Uint8Array(0);
const KEEP_ALIVE_INTERVAL_MS = 10_000;
const MAX_CANCELLED_CONTEXTS = 256;

function boundedAdd(set: Set<string>, value: string, cap: number): void {
  set.add(value);
  while (set.size > cap) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export class DeepgramTTSPlugin implements VoicePlugin {
  audioCapabilities: AudioCapabilities = {};

  constructor(private readonly socketFactory?: SocketFactory) {}

  private bus: PipelineBus | null = null;
  private conn: WebSocketConnection | null = null;
  private apiKey = "";
  private model = "aura-2-thalia-en";
  private endpointUrl = "wss://api.deepgram.com/v1/speak";
  private sampleRate = 24000;
  private encoding = "linear16";
  private container = "none";
  private retryConfig: RetryConfig = readProviderRetryConfig({});
  private currentContextId = "";
  private carry: Uint8Array = EMPTY;
  private activeContexts = new Set<string>();
  private cancelledContexts = new Set<string>();
  private clearedPending = false;
  private finishTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private disposers: Array<() => void> = [];
  private audioFormat: AudioFormat = { encoding: "pcm_s16le", sampleRateHz: 24000, channels: 1 };
  private charactersByContextId = new Map<string, number>();
  private opQueue: Promise<void> = Promise.resolve();

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    this.bus = bus;
    this.apiKey = requireStringConfig(config, "api_key");
    this.model = optionalStringConfig(config, "model") ?? this.model;
    this.endpointUrl = optionalStringConfig(config, "endpoint_url") ?? this.endpointUrl;
    this.sampleRate = readPositiveInteger(config["sample_rate"], this.sampleRate);
    this.encoding = optionalStringConfig(config, "encoding") ?? this.encoding;
    this.container = optionalStringConfig(config, "container") ?? this.container;
    this.retryConfig = readProviderRetryConfig(config);
    const finishTimeoutMs = readNonNegativeInteger(config["finish_timeout_ms"], 2000);
    this.audioFormat = deepgramAudioFormat(this.encoding, this.sampleRate);
    this.audioCapabilities = { supportedOutputFormats: [this.audioFormat] };

    this.conn = new WebSocketConnection({
      url: () => {
        const params = new URLSearchParams({
          model: this.model,
          encoding: this.encoding,
          sample_rate: String(this.sampleRate),
          container: this.container,
        });
        const separator = this.endpointUrl.includes("?") ? "&" : "?";
        return `${this.endpointUrl}${separator}${params.toString()}`;
      },
      headers: { Authorization: `Token ${this.apiKey}` },
      retry: this.retryConfig,
      socketFactory: this.socketFactory ?? await defaultSocketFactory(),
      replayBufferSize: (config["replay_buffer_size"] as number) ?? 32,
      onReplay: (event, count) => {
        this.emitMetric(this.currentContextId, `tts.deepgram.reconnect_replay_${event}`, String(count));
      },
      keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS,
      onMessage: (data, isBinary) => this.handleProviderMessage(data, isBinary),
      onConnectionLost: (err) => this.failActiveContexts(err),
      onUnrecoverable: (err) => this.failActiveContexts(err),
    });
    await this.conn.connect();

    this.disposers.push(
      bus.on("tts.text", (pkt) => {
        const { text, contextId } = pkt;
        if (!text.trim() || this.cancelledContexts.has(contextId)) return;
        this.activeContexts.add(contextId);
        this.enqueue(contextId, () => this.speak(text, contextId));
      }),
      bus.on("tts.done", (pkt) => {
        const { contextId } = pkt;
        this.enqueue(contextId, () => this.finishTurn(contextId, finishTimeoutMs));
      }),
      bus.on("interrupt.tts", () => {
        this.cancelActiveContexts();
      }),
    );
  }

  private enqueue(contextId: string, op: () => Promise<void>): void {
    this.opQueue = this.opQueue
      .then(async () => {
        if (this.conn) await op();
      })
      .catch((err: unknown) => {
        this.emitError(contextId, err instanceof Error ? err : new Error(String(err)));
      });
  }

  private async finishTurn(contextId: string, finishTimeoutMs: number): Promise<void> {
    if (finishTimeoutMs > 0 && this.activeContexts.has(contextId)) {
      this.scheduleFinishTimeout(contextId, finishTimeoutMs);
    }
    await this.finishContext(contextId);
  }

  private async speak(text: string, contextId: string): Promise<void> {
    if (this.cancelledContexts.has(contextId)) return;
    this.activeContexts.add(contextId);
    this.currentContextId = contextId;
    if (!(await this.trySend(SPEAK(text), contextId))) {
      this.activeContexts.delete(contextId);
      return;
    }
    this.charactersByContextId.set(contextId, (this.charactersByContextId.get(contextId) ?? 0) + text.length);
  }

  private async finishContext(contextId: string): Promise<void> {
    if (this.cancelledContexts.has(contextId)) return;
    if (!this.activeContexts.has(contextId)) {
      this.emitEnd(contextId);
      return;
    }
    if (!(await this.trySend(FLUSH_MSG, contextId))) this.activeContexts.delete(contextId);
  }

  async flush(): Promise<void> {
    this.cancelActiveContexts();
  }

  async close(): Promise<void> {
    for (const dispose of this.disposers.splice(0)) dispose();
    this.activeContexts.clear();
    this.cancelledContexts.clear();
    this.charactersByContextId.clear();
    for (const timer of this.finishTimers.values()) clearTimeout(timer);
    this.finishTimers.clear();
    this.currentContextId = "";
    this.carry = EMPTY;
    this.clearedPending = false;
    await this.conn?.close();
    this.conn = null;
    this.bus = null;
  }

  private cancelActiveContexts(): void {
    const contextIds = [...this.activeContexts];
    for (const contextId of contextIds) {
      boundedAdd(this.cancelledContexts, contextId, MAX_CANCELLED_CONTEXTS);
      this.charactersByContextId.delete(contextId);
    }
    this.activeContexts.clear();
    for (const contextId of contextIds) this.clearFinishTimeout(contextId);
    this.currentContextId = "";
    this.carry = EMPTY;
    if (contextIds.length === 0) return;
    this.clearedPending = this.sendClear(contextIds[contextIds.length - 1] ?? "");
  }

  private sendClear(contextId: string): boolean {
    try {
      this.conn?.send(CLEAR_MSG);
      return true;
    } catch (err) {
      this.emitError(contextId, err instanceof Error ? err : new Error(String(err)));
      return false;
    }
  }

  private async trySend(payload: string, contextId: string): Promise<boolean> {
    try {
      await this.conn?.ensureReady();
      if (this.cancelledContexts.has(contextId)) return false;
      this.conn?.send(payload);
      return true;
    } catch (err) {
      if (!this.cancelledContexts.has(contextId)) {
        this.emitError(contextId, err instanceof Error ? err : new Error(String(err)));
      }
      return false;
    }
  }

  private handleProviderMessage(data: SocketData, isBinary: boolean): void {
    if (isBinary && typeof data !== "string") {
      this.handleAudio(data);
      return;
    }
    if (typeof data !== "string") return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (msg["type"]) {
      case "Flushed": {
        const contextId = this.currentContextId;
        this.carry = EMPTY;
        if (contextId && this.activeContexts.has(contextId)) {
          this.activeContexts.delete(contextId);
          this.clearFinishTimeout(contextId);
          this.emitEnd(contextId);
        }
        this.currentContextId = "";
        return;
      }
      case "Cleared":
        this.carry = EMPTY;
        this.clearedPending = false;
        return;
      case "Warning":
        return;
      case "Error":
      case "error":
        this.emitError(this.currentContextId, deepgramProviderError(msg));
        return;
      default:
        return;
    }
  }

  private handleAudio(frame: Uint8Array): void {
    const contextId = this.currentContextId;
    if (!contextId || this.clearedPending || this.cancelledContexts.has(contextId)) return;
    if (frame.byteLength === 0) return;

    const buf = this.carry.byteLength === 0 ? frame : concatBytes(this.carry, frame);
    const wholeLen = buf.byteLength - (buf.byteLength % audioBytesPerSample(this.audioFormat.encoding));
    if (wholeLen > 0) {
      const audio = buf.subarray(0, wholeLen);
      try {
        assertAudioPayload(this.audioFormat, audio);
      } catch (err) {
        this.emitError(contextId, err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const packet: TextToSpeechAudioPacket = {
        kind: "tts.audio",
        contextId,
        timestampMs: Date.now(),
        audio,
        encoding: this.audioFormat.encoding,
        sampleRateHz: this.sampleRate,
        provider: { name: "deepgram", model: this.model, region: "global", cancelled: false },
      };
      this.bus?.push(Route.Media, packet);
    }
    this.carry = wholeLen < buf.byteLength ? buf.subarray(wholeLen) : EMPTY;
  }

  private emitError(contextId: string, err: Error): void {
    const category = categorizeTtsError(err);
    const packet: TtsErrorPacket = {
      kind: "tts.error",
      contextId,
      timestampMs: Date.now(),
      component: "tts" as const,
      category,
      cause: err,
      isRecoverable: isRecoverable(category),
    };
    this.bus?.push(Route.Critical, packet);
  }

  private emitMetric(contextId: string, name: string, value: string): void {
    this.bus?.push(Route.Background, {
      kind: "metric.conversation",
      contextId,
      timestampMs: Date.now(),
      name,
      value,
    });
  }

  private failActiveContexts(err: Error): void {
    const contextIds = [...this.activeContexts];
    this.activeContexts.clear();
    for (const contextId of contextIds) {
      this.clearFinishTimeout(contextId);
      this.charactersByContextId.delete(contextId);
    }
    this.currentContextId = "";
    this.carry = EMPTY;
    this.clearedPending = false;
    for (const contextId of contextIds) this.emitError(contextId, err);
  }

  private scheduleFinishTimeout(contextId: string, timeoutMs: number): void {
    this.clearFinishTimeout(contextId);
    const timer = setTimeout(() => {
      this.finishTimers.delete(contextId);
      if (!this.activeContexts.has(contextId)) return;
      this.emitMetric(contextId, "tts.deepgram.finish_timeout", String(timeoutMs));
      this.activeContexts.delete(contextId);
      if (this.currentContextId === contextId) this.currentContextId = "";
      this.carry = EMPTY;
      this.emitEnd(contextId);
    }, timeoutMs);
    this.finishTimers.set(contextId, timer);
  }

  private clearFinishTimeout(contextId: string): void {
    const timer = this.finishTimers.get(contextId);
    if (!timer) return;
    clearTimeout(timer);
    this.finishTimers.delete(contextId);
  }

  private emitEnd(contextId: string): void {
    const characters = this.charactersByContextId.get(contextId) ?? 0;
    this.charactersByContextId.delete(contextId);
    if (characters > 0) {
      this.bus?.push(Route.Background, {
        kind: "usage.recorded",
        contextId,
        timestampMs: Date.now(),
        stage: "tts",
        provider: "deepgram",
        model: this.model,
        characters,
      });
    }
    this.bus?.push(Route.Main, {
      kind: "tts.end",
      contextId,
      timestampMs: Date.now(),
    } satisfies TextToSpeechEndPacket);
  }
}

async function defaultSocketFactory(): Promise<SocketFactory> {
  const mod = await import("@kuralle-syrinx/ws/node");
  return mod.createNodeWsSocket;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function deepgramProviderError(msg: Record<string, unknown>): Error {
  const description =
    (typeof msg["description"] === "string" && msg["description"]) ||
    (typeof msg["message"] === "string" && msg["message"]) ||
    (typeof msg["err_msg"] === "string" && msg["err_msg"]) ||
    "Deepgram TTS provider error";
  return new Error(description);
}

function readPositiveInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const integer = Math.floor(value);
  return integer > 0 ? integer : fallback;
}

function readNonNegativeInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const integer = Math.floor(value);
  return integer >= 0 ? integer : fallback;
}

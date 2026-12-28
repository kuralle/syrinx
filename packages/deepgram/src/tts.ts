import {
  Route,
  isCompleteVoiceText,
  optionalStringConfig,
  readNonNegativeInteger,
  readPositiveInteger,
  readProviderRetryConfig,
  requireStringConfig,
  type AudioCapabilities,
  type PipelineBus,
  type PluginConfig,
  type VoicePlugin,
} from "@kuralle-syrinx/core";
import {
  attributionKey,
  defaultNodeSocketFactory,
  startStreamingTtsSession,
  type AttributionKey,
  type StreamingTtsSession,
  type WireEvent,
  type WireProtocol,
} from "@kuralle-syrinx/tts-core";
import type { SocketData, SocketFactory } from "@kuralle-syrinx/ws";

import { deepgramAudioFormat } from "./audio-format.js";

const KEEP_ALIVE_INTERVAL_MS = 10_000;
const FLUSH_LIMIT_WINDOW_MS = 60_000;
const MAX_FLUSHES_PER_WINDOW = 20;
const FLUSHES_RESERVED_FOR_TURN_ENDS = 5;
const MAX_SENTENCE_FLUSHES_PER_WINDOW = MAX_FLUSHES_PER_WINDOW - FLUSHES_RESERVED_FOR_TURN_ENDS;
const FLUSH_FRAME = JSON.stringify({ type: "Flush" });
const SILENT_SPEAK_FRAME = JSON.stringify({ type: "Speak", text: "" });

interface PendingFlush {
  readonly key: AttributionKey;
  readonly final: boolean;
}

class DeepgramWireProtocol implements WireProtocol {
  private readonly charactersByKey = new Map<AttributionKey, number>();
  private speaking: AttributionKey | null = null;
  private pendingFlushes: PendingFlush[] = [];
  private readonly spokenSinceFlush = new Set<AttributionKey>();
  private flushSentAtMs: number[] = [];
  private clearing: AttributionKey[][] = [];
  private spokenSinceClear = false;

  constructor(
    private readonly model: string,
    private readonly flushOnSentence: boolean,
  ) {}

  attributionFor(contextId: string): { key: AttributionKey; contextId: string } {
    return { key: attributionKey(contextId), contextId };
  }

  connected(): void {
    this.pendingFlushes = [];
    this.spokenSinceFlush.clear();
    this.flushSentAtMs = [];
    this.clearing = [];
    this.spokenSinceClear = false;
    for (const key of [...this.charactersByKey.keys()]) {
      if (key !== this.speaking) this.charactersByKey.delete(key);
    }
  }

  encodeText(key: AttributionKey, text: string): SocketData[] {
    this.speaking = key;
    this.spokenSinceClear = true;
    this.charactersByKey.set(key, (this.charactersByKey.get(key) ?? 0) + text.length);
    const speak = JSON.stringify({ type: "Speak", text });
    if (this.flushOnSentence && isCompleteVoiceText(text) && this.canFlushSentence()) {
      return [speak, this.flush(key, false)];
    }
    this.spokenSinceFlush.add(key);
    return [speak];
  }

  encodeFinish(_contextId: string, activeKeys: readonly AttributionKey[]): SocketData[] {
    const [key] = activeKeys;
    if (key === undefined) return [];
    if (this.spokenSinceFlush.has(key)) return [this.flush(key, true)];
    const last = this.pendingFlushes.map((pending) => pending.key).lastIndexOf(key);
    if (last >= 0) this.pendingFlushes[last] = { key, final: true };
    return [];
  }

  finishRequested(key: AttributionKey): WireEvent[] {
    if (!this.charactersByKey.has(key) || this.isAwaitingAudio(key)) return [];
    return this.endContext(key);
  }

  encodeCancel(key: AttributionKey): SocketData[] {
    this.charactersByKey.delete(key);
    this.spokenSinceFlush.delete(key);
    if (this.speaking === key) this.speaking = null;
    if (!this.spokenSinceClear) {
      this.clearing.at(-1)?.push(key);
      return [];
    }
    this.spokenSinceClear = false;
    this.clearing.push([key]);
    return [JSON.stringify({ type: "Clear" })];
  }

  encodeClose(): SocketData[] {
    return [];
  }

  finishTimedOut(key: AttributionKey): WireEvent[] {
    const events = this.usage(key);
    this.release(key);
    return events;
  }

  decode(data: SocketData, isBinary: boolean): WireEvent[] {
    if (typeof data !== "string") {
      const key = this.pendingFlushes[0]?.key ?? this.speaking;
      return isBinary && key !== null && this.clearing.length === 0 ? [{ type: "audio", key, pcm: data }] : [];
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return [];
    }
    switch (msg["type"]) {
      case "Flushed": {
        const flushed = this.pendingFlushes.shift();
        return flushed?.final ? this.endContext(flushed.key) : [];
      }
      case "Cleared": {
        const cleared = this.clearing.shift() ?? [];
        this.pendingFlushes = this.pendingFlushes.filter(({ key }) => !cleared.includes(key));
        return cleared.map((key) => ({ type: "cancelled", key }));
      }
      case "Error":
      case "error": {
        const key = this.pendingFlushes[0]?.key ?? this.speaking;
        if (key !== null) this.release(key);
        return [{ type: "error", key, error: deepgramProviderError(msg) }];
      }
      default:
        return [];
    }
  }

  private canFlushSentence(): boolean {
    const windowStartMs = Date.now() - FLUSH_LIMIT_WINDOW_MS;
    this.flushSentAtMs = this.flushSentAtMs.filter((sentAtMs) => sentAtMs > windowStartMs);
    return this.flushSentAtMs.length < MAX_SENTENCE_FLUSHES_PER_WINDOW;
  }

  private flush(key: AttributionKey, final: boolean): SocketData {
    this.pendingFlushes.push({ key, final });
    this.spokenSinceFlush.delete(key);
    this.flushSentAtMs.push(Date.now());
    return FLUSH_FRAME;
  }

  private isAwaitingAudio(key: AttributionKey): boolean {
    return this.spokenSinceFlush.has(key) || this.pendingFlushes.some((pending) => pending.key === key);
  }

  private endContext(key: AttributionKey): WireEvent[] {
    const events = this.usage(key);
    this.release(key);
    return [...events, { type: "context_end", key }];
  }

  private release(key: AttributionKey): void {
    this.charactersByKey.delete(key);
    this.spokenSinceFlush.delete(key);
    this.pendingFlushes = this.pendingFlushes.filter((pending) => pending.key !== key);
    if (this.speaking === key) this.speaking = null;
  }

  private usage(key: AttributionKey): WireEvent[] {
    const characters = this.charactersByKey.get(key) ?? 0;
    if (characters === 0) return [];
    return [
      {
        type: "sideband",
        key,
        route: Route.Background,
        build: (contextId, timestampMs) => ({
          kind: "usage.recorded",
          contextId,
          timestampMs,
          stage: "tts" as const,
          provider: "deepgram",
          model: this.model,
          characters,
        }),
      },
    ];
  }
}

export class DeepgramTTSPlugin implements VoicePlugin {
  audioCapabilities: AudioCapabilities = {};

  private session: StreamingTtsSession | null = null;

  constructor(private readonly socketFactory?: SocketFactory) {}

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    const apiKey = requireStringConfig(config, "api_key");
    const model = optionalStringConfig(config, "model") ?? "aura-2-thalia-en";
    const endpointUrl = optionalStringConfig(config, "endpoint_url") ?? "wss://api.deepgram.com/v1/speak";
    const sampleRate = readPositiveInteger(config["sample_rate"], 24000);
    const encoding = optionalStringConfig(config, "encoding") ?? "linear16";
    const container = optionalStringConfig(config, "container") ?? "none";
    const silentSpeakIntervalMs = readNonNegativeInteger(config["silent_speak_interval_ms"], 0);
    const format = deepgramAudioFormat(encoding, sampleRate);
    this.audioCapabilities = { supportedOutputFormats: [format] };

    this.session = await startStreamingTtsSession(bus, {
      protocol: new DeepgramWireProtocol(model, config["flush_on_sentence"] !== false),
      provider: { name: "deepgram", model, region: "global" },
      format,
      sampleRateHz: sampleRate,
      url: () => {
        const params = new URLSearchParams({ model, encoding, sample_rate: String(sampleRate), container });
        return `${endpointUrl}${endpointUrl.includes("?") ? "&" : "?"}${params.toString()}`;
      },
      headers: { Authorization: `Token ${apiKey}` },
      retry: readProviderRetryConfig(config),
      finishTimeoutMs: readNonNegativeInteger(config["finish_timeout_ms"], 2000),
      metricPrefix: "tts.deepgram",
      socketFactory: this.socketFactory ?? (await defaultNodeSocketFactory()),
      replayBufferSize: (config["replay_buffer_size"] as number) ?? 32,
      ...(silentSpeakIntervalMs > 0
        ? { keepAliveIntervalMs: silentSpeakIntervalMs, keepAliveMessage: () => SILENT_SPEAK_FRAME }
        : { keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS }),
    });
  }

  async close(): Promise<void> {
    await this.session?.dispose();
    this.session = null;
  }
}

function deepgramProviderError(msg: Record<string, unknown>): Error {
  const description = [msg["description"], msg["message"], msg["err_msg"]].find(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return new Error(description ?? "Deepgram TTS provider error");
}

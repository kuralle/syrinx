import {
  Route,
  categorizeLlmError,
  type DelegateQueryPacket,
  type DelegateResultPacket,
  type EndOfSpeechPacket,
  type InterruptTtsPacket,
  type InterruptionDetectedPacket,
  type LlmErrorPacket,
  type LlmDeltaPacket,
  type LlmResponseDonePacket,
  type LlmToolCallPacket,
  type LlmToolResultPacket,
  type PipelineBus,
  type PluginConfig,
  type RealtimeResumptionHandlePacket,
  type Reasoner,
  type ReasonerMessage,
  type UserAudioReceivedPacket,
  type UserTextReceivedPacket,
  type SttResultPacket,
  type TextToSpeechAudioPacket,
  type TextToSpeechEndPacket,
  type TextToSpeechPlayoutProgressPacket,
  type TurnChangePacket,
  type VoicePlugin,
} from "@kuralle-syrinx/core";
import {
  closeStreamingResamplers,
  pcm16BytesToSamples,
  pcm16SamplesToBytes,
  streamingResampler,
  type StreamingPcm16Resampler,
} from "@kuralle-syrinx/core/audio";

import type { RealtimeAdapter, RealtimeEvent } from "./realtime-adapter.js";

const ENGINE_SAMPLE_RATE_HZ = 16_000;
const FRAME_SAMPLES_20MS = 320;
const FRAME_BYTES_20MS = FRAME_SAMPLES_20MS * 2;

export interface DelegateResultEnvelope {
  readonly response_text: string;
  readonly require_repeat_verbatim: true;
  readonly render?: string;
}

export interface RealtimeBridgeOptions {
  readonly debug?: boolean;
  readonly toolResultFormat?: "envelope" | "string";
  readonly renderDirective?: string;
  readonly contextProvider?: () => readonly ReasonerMessage[];
  readonly delegateQueryArg?: string;
  readonly onFrontToolCall?: (call: {
    readonly toolId: string;
    readonly toolName: string;
    readonly args: Record<string, unknown>;
  }) => string | undefined | Promise<string | undefined>;
  readonly textOnly?: boolean;
  readonly syrinxTurns?: boolean;
  readonly delegateBehavior?: "BLOCKING" | "NON_BLOCKING";
  readonly delegateAnswerScheduling?: "INTERRUPT" | "WHEN_IDLE";
  readonly delegateAckScheduling?: "SILENT" | "WHEN_IDLE" | "INTERRUPT";
}

export class RealtimeBridge implements VoicePlugin {
  private bus: PipelineBus | null = null;
  private contextId = "";
  private turnUserText = "";
  private turnAssistantText = "";
  private turnAssistantDeltas = "";
  private pendingSpeechEndedAtMs: number | null = null;
  private sessionAbort: AbortController | null = null;
  private inflight: AbortController | undefined;
  private readonly delegateControllers = new Map<string, AbortController>();
  private delegateTask: Promise<void> | null = null;
  private playedMs = 0;
  private audioRemainder: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private readonly uplinkResamplers = new Map<string, StreamingPcm16Resampler>();
  private readonly downlinkResamplers = new Map<string, StreamingPcm16Resampler>();
  private readonly disposers: Array<() => void> = [];

  constructor(
    private readonly adapter: RealtimeAdapter,
    private readonly reasoner?: Reasoner,
    private readonly delegateToolName = "consult_knowledge",
    private readonly opts: RealtimeBridgeOptions = {},
  ) {}

  injectContext(text: string): void {
    if (this.adapter.injectContext) {
      this.adapter.injectContext(text);
      return;
    }
    console.warn("RealtimeBridge: context injection requested but the adapter does not support it");
  }

  async initialize(bus: PipelineBus, _cfg: PluginConfig): Promise<void> {
    this.bus = bus;
    this.sessionAbort = new AbortController();

    this.disposers.push(
      bus.on<UserAudioReceivedPacket>("user.audio_received", (pkt) => {
        const targetHz = this.adapter.caps.inputSampleRateHz;
        this.adapter.sendAudio(
          targetHz === ENGINE_SAMPLE_RATE_HZ
            ? new Uint8Array(pkt.audio)
            : resampleWith(streamingResampler(this.uplinkResamplers, ENGINE_SAMPLE_RATE_HZ, targetHz), pkt.audio),
        );
      }),
      bus.on<UserTextReceivedPacket>("user.text_received", (pkt) => {
        if (pkt.text.trim().length > 0) this.adapter.sendText?.(pkt.text);
      }),
      bus.on<TextToSpeechPlayoutProgressPacket>("tts.playout_progress", (pkt) => {
        if (pkt.contextId === this.contextId) this.playedMs = pkt.playedOutMs;
      }),
      bus.on<InterruptTtsPacket>("interrupt.tts", () => {
        this.adapter.cancelResponse(this.playedMs);
        this.inflight?.abort();
      }),
    );

    if (this.opts.syrinxTurns) {
      this.disposers.push(
        bus.on("eos.turn_complete", () => {
          this.adapter.requestResponse?.();
        }),
      );
    }

    await this.adapter.open(this.sessionAbort.signal);
    void this.pump();
  }

  async close(): Promise<void> {
    this.sessionAbort?.abort();
    this.inflight?.abort();
    for (const dispose of this.disposers.splice(0)) dispose();
    await this.adapter.close();
    closeStreamingResamplers(this.uplinkResamplers);
    closeStreamingResamplers(this.downlinkResamplers);
    this.bus = null;
    this.sessionAbort = null;
  }

  private async pump(): Promise<void> {
    const bus = this.bus;
    if (!bus) return;

    try {
      for await (const ev of this.adapter.events) {
        if (!this.bus) return;
        await this.handleEvent(bus, ev);
      }
    } catch (err) {
      if (!this.bus || isAbortError(err)) return;
      this.onError(
        this.bus,
        err instanceof Error ? err : new Error(String(err)),
        false,
      );
    }
  }

  private async handleEvent(bus: PipelineBus, ev: RealtimeEvent): Promise<void> {
    switch (ev.type) {
      case "response_started":
        this.onResponseStarted(bus);
        break;
      case "audio":
        if (!this.opts.textOnly) this.onAudio(bus, ev.pcm16, ev.sampleRateHz);
        break;
      case "transcript":
        if (ev.role === "user") {
          if (ev.final) this.onFinalTranscript(bus, ev.text);
        } else if (this.opts.textOnly) {
          this.onTextOnlyAssistantTranscript(bus, ev.text, ev.final);
        } else if (ev.final && ev.text.trim()) {
          this.turnAssistantText = this.turnAssistantText
            ? `${this.turnAssistantText} ${ev.text.trim()}`
            : ev.text.trim();
        } else if (!ev.final && ev.text) {
          this.turnAssistantDeltas += ev.text;
          bus.push(Route.Main, {
            kind: "llm.delta",
            contextId: this.contextId,
            timestampMs: Date.now(),
            text: ev.text,
          });
        }
        break;
      case "tool_call":
        await this.handleToolCall(bus, ev);
        break;
      case "response_done":
        this.onResponseDone(bus);
        if (ev.usage && this.contextId) {
          bus.push(Route.Background, {
            kind: "usage.recorded",
            contextId: this.contextId,
            timestampMs: Date.now(),
            stage: "llm",
            ...ev.usage,
          });
        }
        break;
      case "speech_started":
        this.onSpeechStarted(bus);
        break;
      case "speech_stopped":
        this.onSpeechStopped(bus);
        break;
      case "tool_call_cancelled":
        this.onToolCallCancelled(ev.toolIds);
        break;
      case "resumption_handle": {
        const packet: RealtimeResumptionHandlePacket = {
          kind: "realtime.resumption_handle",
          contextId: this.contextId,
          timestampMs: Date.now(),
          handle: ev.handle,
        };
        bus.push(Route.Background, packet);
        break;
      }
      case "error":
        this.onError(bus, ev.cause, ev.recoverable);
        break;
      default:
        break;
    }
  }

  private async handleToolCall(
    bus: PipelineBus,
    ev: { toolId: string; toolName: string; args: Record<string, unknown> },
  ): Promise<void> {
    if (ev.toolName === this.delegateToolName) {
      if (this.reasoner) this.dispatchDelegate(bus, ev);
      return;
    }
    if (this.opts.onFrontToolCall) {
      this.dispatchFrontTool(bus, ev);
      return;
    }
    if (this.reasoner) {
      const cause = new Error(`Unexpected tool call "${ev.toolName}" (expected "${this.delegateToolName}")`);
      if (this.opts.debug) console.error("[realtime-bridge]", cause.message);
      this.onError(bus, cause, true);
    }
  }

  private onToolCallCancelled(toolIds: readonly string[]): void {
    for (const toolId of toolIds) {
      const controller = this.delegateControllers.get(toolId);
      if (!controller) continue;
      this.delegateControllers.delete(toolId);
      controller.abort();
    }
  }

  private dispatchFrontTool(
    bus: PipelineBus,
    ev: { toolId: string; toolName: string; args: Record<string, unknown> },
  ): void {
    this.handleFrontTool(bus, ev).catch((err) => {
      if (!this.bus || isAbortError(err)) return;
      this.onError(bus, err instanceof Error ? err : new Error(String(err)), true);
    });
  }

  private async handleFrontTool(
    bus: PipelineBus,
    ev: { toolId: string; toolName: string; args: Record<string, unknown> },
  ): Promise<void> {
    if (!this.opts.onFrontToolCall) return;
    let result: string;
    try {
      result = (await this.opts.onFrontToolCall({ toolId: ev.toolId, toolName: ev.toolName, args: ev.args })) ?? "";
    } catch (err) {
      this.onError(bus, err instanceof Error ? err : new Error(String(err)), true);
      return;
    }
    this.adapter.injectToolResult(ev.toolId, result);
  }

  private dispatchDelegate(
    bus: PipelineBus,
    ev: { toolId: string; toolName: string; args: Record<string, unknown> },
  ): void {
    this.delegateTask = this.runDelegate(bus, ev).catch((err) => {
      if (!this.bus || isAbortError(err)) return;
      this.onError(bus, err instanceof Error ? err : new Error(String(err)), false);
    });
  }

  private async runDelegate(
    bus: PipelineBus,
    ev: { toolId: string; toolName: string; args: Record<string, unknown> },
  ): Promise<void> {
    const contextId = this.contextId;
    if (!contextId) return;

    const toolCall: LlmToolCallPacket = {
      kind: "llm.tool_call",
      contextId,
      timestampMs: Date.now(),
      toolId: ev.toolId,
      toolName: ev.toolName,
      toolArgs: ev.args,
    };
    bus.push(Route.Main, toolCall);

    const queryArg = this.opts.delegateQueryArg ?? "query";
    const rawQuery = ev.args[queryArg];
    const userText = typeof rawQuery === "string" ? rawQuery : "";
    if (userText.trim().length === 0) {
      this.onError(
        bus,
        new Error(`delegate tool "${ev.toolName}" called without a string "${queryArg}" argument`),
        true,
      );
      return;
    }

    const controller = new AbortController();
    this.inflight = controller;
    this.delegateControllers.set(ev.toolId, controller);

    const nonBlockingDelegate =
      this.adapter.caps.supportsToolBehavior === true && this.opts.delegateBehavior === "NON_BLOCKING";
    if (nonBlockingDelegate) {
      this.adapter.injectToolResult(
        ev.toolId,
        this.formatToolResult("Still working on it. Briefly tell the caller you are checking, then wait for the answer."),
        { scheduling: this.opts.delegateAckScheduling ?? "WHEN_IDLE", willContinue: true },
      );
    }

    let answer = "";
    let grounded = false;
    let blockedMessage: string | undefined;
    let blockedPayload: unknown;
    let passStartedMs = Date.now();
    let passTtftRecorded = false;
    const pushConversationMetric = (name: string, value: string, timestampMs: number): void => {
      bus.push(Route.Main, {
        kind: "metric.conversation",
        contextId,
        timestampMs,
        name,
        value,
      });
    };
    const recordPassTtft = (timestampMs: number): void => {
      if (passTtftRecorded) return;
      passTtftRecorded = true;
      pushConversationMetric("llm.pass_ttft_ms", String(timestampMs - passStartedMs), timestampMs);
    };
    pushConversationMetric("llm.call_started", "1", passStartedMs);

    const queryStartedMs = Date.now();
    const delegateQuery: DelegateQueryPacket = {
      kind: "delegate.query",
      contextId,
      timestampMs: queryStartedMs,
      query: userText,
      toolId: ev.toolId,
      toolName: ev.toolName,
    };
    bus.push(Route.Background, delegateQuery);

    try {
      const messages = this.opts.contextProvider?.() ?? [];
      for await (const part of this.reasoner!.stream({
        userText,
        toolArgs: ev.args,
        messages,
        signal: controller.signal,
      })) {
        switch (part.type) {
          case "text-delta":
            recordPassTtft(Date.now());
            answer += part.text;
            break;
          case "tool-call":
            recordPassTtft(Date.now());
            break;
          case "tool-result":
            grounded = true;
            passStartedMs = Date.now();
            passTtftRecorded = false;
            pushConversationMetric("llm.call_started", "1", passStartedMs);
            break;
          case "control": {
            const controlMs = Date.now();
            bus.push(Route.Background, {
              kind: "delegate.result",
              contextId,
              timestampMs: controlMs,
              query: userText,
              answer,
              durationMs: controlMs - queryStartedMs,
              grounded,
              toolId: ev.toolId,
              toolName: ev.toolName,
              control: { name: part.name, payload: part.payload },
            });
            break;
          }
          case "client-message":
            bus.push(Route.Main, {
              kind: "llm.client_message",
              contextId,
              timestampMs: Date.now(),
              payload: part.payload,
            });
            break;
          case "blocked":
            blockedMessage = part.userFacingMessage;
            blockedPayload = part.payload;
            break;
          case "finish":
            if (!answer && part.text) answer = part.text;
            break;
          case "suspended": {
            const cause = new Error(
              part.prompt ?? "delegate suspended — cannot voice inline without resume",
            );
            if (this.opts.debug) console.error("[realtime-bridge]", cause.message, part.payload);
            this.onError(bus, cause, false);
            return;
          }
          case "error":
            if (!part.recoverable) throw part.cause;
            this.onError(bus, part.cause, true);
            return;
        }
        if (blockedMessage !== undefined) break;
      }
    } catch (err) {
      if (isAbortError(err)) return;
      this.onError(bus, err instanceof Error ? err : new Error(String(err)), false);
      return;
    } finally {
      if (this.inflight === controller) this.inflight = undefined;
      if (this.delegateControllers.get(ev.toolId) === controller) this.delegateControllers.delete(ev.toolId);
    }

    if (blockedMessage !== undefined) {
      const blockedMs = Date.now();
      bus.push(Route.Background, {
        kind: "delegate.result",
        contextId,
        timestampMs: blockedMs,
        query: userText,
        answer: blockedMessage,
        durationMs: blockedMs - queryStartedMs,
        grounded,
        toolId: ev.toolId,
        toolName: ev.toolName,
        blocked: { userFacingMessage: blockedMessage, payload: blockedPayload },
      });
      if (!controller.signal.aborted) {
        this.injectDelegateAnswer(ev.toolId, this.formatToolResult(blockedMessage), nonBlockingDelegate);
      }
      return;
    }

    if (answer.length === 0) {
      this.onError(bus, new Error("delegate produced no output"), false);
      return;
    }

    const answeredMs = Date.now();
    const toolResult: LlmToolResultPacket = {
      kind: "llm.tool_result",
      contextId,
      timestampMs: answeredMs,
      toolId: ev.toolId,
      toolName: ev.toolName,
      result: answer,
    };
    bus.push(Route.Main, toolResult);
    const delegateResult: DelegateResultPacket = {
      kind: "delegate.result",
      contextId,
      timestampMs: answeredMs,
      query: userText,
      answer,
      durationMs: answeredMs - queryStartedMs,
      grounded,
      toolId: ev.toolId,
      toolName: ev.toolName,
    };
    bus.push(Route.Background, delegateResult);
    if (!controller.signal.aborted) {
      this.injectDelegateAnswer(ev.toolId, this.formatToolResult(answer), nonBlockingDelegate);
    }
  }

  private injectDelegateAnswer(toolId: string, text: string, nonBlockingDelegate: boolean): void {
    if (nonBlockingDelegate) {
      this.adapter.injectToolResult(toolId, text, {
        scheduling: this.opts.delegateAnswerScheduling ?? "INTERRUPT",
      });
      return;
    }
    this.adapter.injectToolResult(toolId, text);
  }

  private formatToolResult(answer: string): string {
    if (this.opts.toolResultFormat === "string") return answer;
    const envelope: DelegateResultEnvelope = {
      response_text: answer,
      require_repeat_verbatim: true,
      ...(this.opts.renderDirective ? { render: this.opts.renderDirective } : {}),
    };
    return JSON.stringify(envelope);
  }

  private onSpeechStarted(bus: PipelineBus): void {
    if (!this.adapter.caps.emitsServerSpeechStarted || !this.contextId) return;
    const packet: InterruptionDetectedPacket = {
      kind: "interrupt.detected",
      contextId: this.contextId,
      timestampMs: Date.now(),
      source: "vad",
    };
    bus.push(Route.Critical, packet);
  }

  private onSpeechStopped(bus: PipelineBus): void {
    const timestampMs = Date.now();
    if (!this.contextId) {
      this.pendingSpeechEndedAtMs = timestampMs;
      return;
    }
    bus.push(Route.Main, {
      kind: "vad.speech_ended",
      contextId: this.contextId,
      timestampMs,
    });
  }

  private onResponseStarted(bus: PipelineBus): void {
    const previousContextId = this.contextId;
    this.contextId = crypto.randomUUID();
    this.turnUserText = "";
    this.turnAssistantText = "";
    this.turnAssistantDeltas = "";
    this.playedMs = 0;
    this.audioRemainder = new Uint8Array(0);
    for (const resampler of this.downlinkResamplers.values()) resampler.reset();
    if (this.pendingSpeechEndedAtMs !== null) {
      bus.push(Route.Main, {
        kind: "vad.speech_ended",
        contextId: this.contextId,
        timestampMs: this.pendingSpeechEndedAtMs,
      });
      this.pendingSpeechEndedAtMs = null;
    }
    const packet: TurnChangePacket = {
      kind: "turn.change",
      contextId: this.contextId,
      previousContextId,
      reason: "realtime_response_started",
      timestampMs: Date.now(),
    };
    bus.push(Route.Main, packet);
  }

  private onAudio(bus: PipelineBus, pcm16: Uint8Array, sampleRateHz: number): void {
    if (!this.contextId) return;
    const resampled =
      sampleRateHz === ENGINE_SAMPLE_RATE_HZ
        ? pcm16
        : resampleWith(streamingResampler(this.downlinkResamplers, sampleRateHz, ENGINE_SAMPLE_RATE_HZ), pcm16);
    this.audioRemainder = concatBytes(this.audioRemainder, resampled);
    this.emitCoalescedAudio(bus, false);
  }

  private onFinalTranscript(bus: PipelineBus, text: string): void {
    if (!this.contextId || text.trim().length === 0) return;
    this.turnUserText = text;
    const packet: SttResultPacket = {
      kind: "stt.result",
      contextId: this.contextId,
      timestampMs: Date.now(),
      text,
      confidence: 0,
    };
    bus.push(Route.Main, packet);
  }

  private onTextOnlyAssistantTranscript(bus: PipelineBus, text: string, final: boolean): void {
    if (!this.contextId) return;
    const timestampMs = Date.now();
    if (!final && text) {
      const delta: LlmDeltaPacket = {
        kind: "llm.delta",
        contextId: this.contextId,
        timestampMs,
        text,
      };
      bus.push(Route.Main, delta);
      return;
    }
    if (final && text.trim()) {
      const done: LlmResponseDonePacket = {
        kind: "llm.done",
        contextId: this.contextId,
        timestampMs,
        text,
      };
      bus.push(Route.Main, done);
    }
  }

  private onResponseDone(bus: PipelineBus): void {
    if (!this.contextId) return;
    if (!this.opts.textOnly) {
      this.emitCoalescedAudio(bus, true);
      this.audioRemainder = new Uint8Array(0);
    }

    const timestampMs = Date.now();
    const transcripts: SttResultPacket[] = this.turnUserText
      ? [{
          kind: "stt.result",
          contextId: this.contextId,
          timestampMs,
          text: this.turnUserText,
          confidence: 0,
        }]
      : [];
    const turnComplete: EndOfSpeechPacket = {
      kind: "eos.turn_complete",
      contextId: this.contextId,
      timestampMs,
      text: this.turnUserText,
      transcripts,
      endpointingOwner: "timer",
      endpointingReason: "end_of_speech",
    };

    if (this.opts.textOnly) {
      if (!this.opts.syrinxTurns) bus.push(Route.Main, turnComplete);
      return;
    }

    const ttsEnd: TextToSpeechEndPacket = {
      kind: "tts.end",
      contextId: this.contextId,
      timestampMs,
    };
    const assistantText = this.turnAssistantText.trim() || this.turnAssistantDeltas.trim();
    if (assistantText) {
      const done: LlmResponseDonePacket = {
        kind: "llm.done",
        contextId: this.contextId,
        timestampMs,
        text: assistantText,
      };
      if (this.turnAssistantDeltas.length === 0) {
        bus.push(Route.Main, {
          kind: "llm.delta",
          contextId: this.contextId,
          timestampMs,
          text: assistantText,
        });
      }
      bus.push(Route.Main, done);
    }
    bus.push(Route.Main, turnComplete, ttsEnd);
  }

  private emitCoalescedAudio(bus: PipelineBus, flush: boolean): void {
    if (!this.contextId) return;

    let buf = this.audioRemainder;
    if (buf.byteLength === 0) return;

    let processLen = buf.byteLength;
    if (processLen % 2 !== 0) {
      processLen -= 1;
    }
    if (processLen < 2) return;

    let offset = 0;
    while (offset + FRAME_BYTES_20MS <= processLen) {
      const frame = buf.subarray(offset, offset + FRAME_BYTES_20MS);
      this.pushAudioFrame(bus, frame);
      offset += FRAME_BYTES_20MS;
    }

    const trailingEven = processLen - offset;
    if (flush && trailingEven >= 2) {
      this.pushAudioFrame(bus, buf.subarray(offset, offset + trailingEven));
      offset += trailingEven;
    }

    const leftoverStart = offset;
    const leftoverEnd = buf.byteLength;
    this.audioRemainder =
      leftoverStart < leftoverEnd
        ? new Uint8Array(buf.subarray(leftoverStart, leftoverEnd))
        : new Uint8Array(0);
  }

  private pushAudioFrame(bus: PipelineBus, frame: Uint8Array): void {
    if (frame.byteLength % 2 !== 0 || frame.byteLength === 0) return;
    const packet: TextToSpeechAudioPacket = {
      kind: "tts.audio",
      contextId: this.contextId,
      timestampMs: Date.now(),
      audio: frame,
      sampleRateHz: ENGINE_SAMPLE_RATE_HZ,
    };
    bus.push(Route.Media, packet);
  }

  private onError(bus: PipelineBus, cause: Error, isRecoverable: boolean): void {
    const packet: LlmErrorPacket = {
      kind: "llm.error",
      contextId: this.contextId,
      timestampMs: Date.now(),
      component: "bridge",
      category: categorizeLlmError(cause),
      cause,
      isRecoverable,
    };
    bus.push(Route.Critical, packet);
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function resampleWith(resampler: StreamingPcm16Resampler, pcm16: Uint8Array): Uint8Array {
  const samples = pcm16BytesToSamples(pcm16.subarray(0, pcm16.byteLength - (pcm16.byteLength % 2)));
  return pcm16SamplesToBytes(resampler.process(samples));
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

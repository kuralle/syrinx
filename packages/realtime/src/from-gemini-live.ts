import type {
  GoogleGenAI,
  LiveCallbacks,
  Session,
  LiveServerMessage,
  UsageMetadata,
  Behavior,
  FunctionResponseScheduling,
} from "@google/genai";

import { bytesToBase64, base64ToBytes } from "./base64.js";
import { RealtimeEventStream } from "./realtime-event-stream.js";
import type { RealtimeAdapter, RealtimeEvent, RealtimeToolDef, RealtimeUsage } from "./realtime-adapter.js";

const DEFAULT_MODEL = "gemini-3.1-flash-live-preview";
const INPUT_SAMPLE_RATE_HZ = 16_000;
const OUTPUT_SAMPLE_RATE_HZ = 24_000;
const MAX_TOOL_NAMES = 256;
const HARD_CUTOFF_MS = 5_000;

export interface GeminiLiveTranscriptionOptions {
  readonly input?: boolean | Record<string, unknown>;
  readonly output?: boolean | Record<string, unknown>;
}

export interface GeminiLiveSpeechConfig {
  readonly voice?: string;
  readonly languageCode?: string;
}

export interface GeminiLiveOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly systemInstruction?: string;
  readonly tools?: readonly RealtimeToolDef[];
  readonly transcription?: GeminiLiveTranscriptionOptions;
  readonly speechConfig?: GeminiLiveSpeechConfig;
  readonly apiVersion?: string;
  readonly sessionResumptionHandle?: string;
  readonly sessionResumption?: Record<string, unknown> | false;
  readonly responseModalities?: readonly string[];
  readonly generationConfig?: Record<string, unknown>;
  readonly safetySettings?: readonly Record<string, unknown>[];
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly maxOutputTokens?: number;
  readonly mediaResolution?: string;
  readonly seed?: number;
  readonly thinkingConfig?: Record<string, unknown>;
  readonly enableAffectiveDialog?: boolean;
  readonly realtimeInputConfig?: Record<string, unknown>;
  readonly manualActivityDetection?: boolean;
  readonly contextWindowCompression?: Record<string, unknown>;
  readonly proactivity?: Record<string, unknown>;
  readonly explicitVadSignal?: boolean;
  readonly connectConfig?: Record<string, unknown>;
}

class GeminiLiveAdapter implements RealtimeAdapter {
  readonly caps = {
    inputSampleRateHz: INPUT_SAMPLE_RATE_HZ,
    outputSampleRateHz: OUTPUT_SAMPLE_RATE_HZ,
    supportsConcurrentToolAudio: false,
    supportsTruncate: false,
    emitsServerSpeechStarted: true,
    supportsNativeResume: true,
    supportsToolBehavior: true,
  } as const;

  readonly events: AsyncIterable<RealtimeEvent>;

  private readonly stream = new RealtimeEventStream();
  private ai: GoogleGenAI | null = null;
  private model = "";
  private audioModality = "AUDIO";
  private behaviorEnum: typeof Behavior | null = null;
  private schedulingEnum: typeof FunctionResponseScheduling | null = null;
  private session: Session | null = null;
  private abortSignal: AbortSignal | null = null;
  private abortHandler: (() => void) | null = null;
  private openResolver: (() => void) | null = null;
  private openRejecter: ((err: Error) => void) | null = null;
  private activeResponse = false;
  private readonly toolNames = new Map<string, { name: string; providerId: string | undefined }>();
  private readonly cancelledToolIds = new Set<string>();
  private pendingUsage: RealtimeUsage | undefined;
  private generation = 0;
  private closed = false;
  private latestResumptionHandle: string | undefined;
  private goAwayDeadlineAtMs: number | undefined;
  private reestablishing = false;
  private hardCutoffTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly manual: boolean;

  constructor(private readonly opts: GeminiLiveOptions) {
    this.events = this.stream;
    this.latestResumptionHandle = opts.sessionResumptionHandle;
    this.manual = opts.manualActivityDetection === true;
  }

  async open(signal: AbortSignal): Promise<void> {
    const { GoogleGenAI, Modality, Behavior, FunctionResponseScheduling } = await import(
      "@google/genai"
    );
    this.model = this.opts.model ?? DEFAULT_MODEL;
    this.audioModality = Modality.AUDIO;
    this.behaviorEnum = Behavior;
    this.schedulingEnum = FunctionResponseScheduling;

    const config = this.buildConnectConfig();

    const openPromise = new Promise<void>((resolve, reject) => {
      this.openResolver = resolve;
      this.openRejecter = reject;
    });

    this.ai = new GoogleGenAI({
      apiKey: this.opts.apiKey,
      ...(this.opts.apiVersion === undefined
        ? {}
        : { httpOptions: { apiVersion: this.opts.apiVersion } }),
    });

    this.session = await this.connectSession(config);

    this.abortHandler = () => {
      void this.close();
      this.rejectOpen(new Error("Gemini Live adapter open aborted"));
    };
    this.abortSignal = signal;
    signal.addEventListener("abort", this.abortHandler, { once: true });

    await openPromise;
  }

  private buildConnectConfig(): Record<string, unknown> {
    const tools = (this.opts.tools ?? []).map((t) => ({
      functionDeclarations: [{
        name: t.name,
        description: t.description,
        parametersJsonSchema: t.parameters,
        ...(t.behavior !== undefined && this.caps.supportsToolBehavior
          ? { behavior: this.mapToolBehavior(t.behavior) }
          : {}),
      }],
    }));

    const transcription = this.opts.transcription;
    const config: Record<string, unknown> = {
      responseModalities: this.opts.responseModalities
        ? [...this.opts.responseModalities]
        : [this.audioModality],
    };
    if (!("sessionResumption" in this.opts) || this.opts.sessionResumption !== false) {
      const base =
        typeof this.opts.sessionResumption === "object" && this.opts.sessionResumption !== null
          ? { ...this.opts.sessionResumption }
          : {};
      if (this.latestResumptionHandle !== undefined) {
        base["handle"] = this.latestResumptionHandle;
      }
      config["sessionResumption"] = base;
    }
    const inputTranscription = transcription?.input ?? true;
    const outputTranscription = transcription?.output ?? true;
    if (inputTranscription !== false) {
      config["inputAudioTranscription"] = inputTranscription === true ? {} : inputTranscription;
    }
    if (outputTranscription !== false) {
      config["outputAudioTranscription"] = outputTranscription === true ? {} : outputTranscription;
    }
    const speechConfig = this.opts.speechConfig;
    if (speechConfig && (speechConfig.voice !== undefined || speechConfig.languageCode !== undefined)) {
      config["speechConfig"] = {
        ...(speechConfig.voice === undefined
          ? {}
          : { voiceConfig: { prebuiltVoiceConfig: { voiceName: speechConfig.voice } } }),
        ...(speechConfig.languageCode === undefined ? {} : { languageCode: speechConfig.languageCode }),
      };
    }
    if (this.opts.systemInstruction) {
      config["systemInstruction"] = this.opts.systemInstruction;
    }
    if (tools.length > 0) {
      config["tools"] = tools;
    }
    if (this.opts.generationConfig !== undefined) {
      config["generationConfig"] = this.opts.generationConfig;
    }
    if (this.opts.safetySettings !== undefined) {
      config["safetySettings"] = this.opts.safetySettings;
    }
    if (this.opts.temperature !== undefined) {
      config["temperature"] = this.opts.temperature;
    }
    if (this.opts.topP !== undefined) {
      config["topP"] = this.opts.topP;
    }
    if (this.opts.topK !== undefined) {
      config["topK"] = this.opts.topK;
    }
    if (this.opts.maxOutputTokens !== undefined) {
      config["maxOutputTokens"] = this.opts.maxOutputTokens;
    }
    if (this.opts.mediaResolution !== undefined) {
      config["mediaResolution"] = this.opts.mediaResolution;
    }
    if (this.opts.seed !== undefined) {
      config["seed"] = this.opts.seed;
    }
    if (this.opts.thinkingConfig !== undefined) {
      config["thinkingConfig"] = this.opts.thinkingConfig;
    }
    if (this.opts.enableAffectiveDialog !== undefined) {
      config["enableAffectiveDialog"] = this.opts.enableAffectiveDialog;
    }
    if (this.manual) {
      const callerConfig = this.opts.realtimeInputConfig ?? {};
      const callerAad =
        (callerConfig["automaticActivityDetection"] as Record<string, unknown> | undefined) ?? {};
      config["realtimeInputConfig"] = {
        ...callerConfig,
        automaticActivityDetection: { ...callerAad, disabled: true },
      };
    } else if (this.opts.realtimeInputConfig !== undefined) {
      config["realtimeInputConfig"] = this.opts.realtimeInputConfig;
    }
    if (this.opts.contextWindowCompression !== undefined) {
      config["contextWindowCompression"] = this.opts.contextWindowCompression;
    }
    if (this.opts.proactivity !== undefined) {
      config["proactivity"] = this.opts.proactivity;
    }
    if (this.opts.explicitVadSignal !== undefined) {
      config["explicitVadSignal"] = this.opts.explicitVadSignal;
    }
    if (this.opts.connectConfig) {
      Object.assign(config, this.opts.connectConfig);
    }
    return config;
  }

  private async connectSession(config: Record<string, unknown>): Promise<Session> {
    const generation = ++this.generation;
    return this.requireAi().live.connect({
      model: this.model,
      config,
      callbacks: this.buildCallbacks(generation),
    });
  }

  private buildCallbacks(generation: number): LiveCallbacks {
    return {
      onopen: () => {
        if (generation !== this.generation) return;
        this.resolveOpen();
      },
      onmessage: (msg) => {
        if (generation !== this.generation) return;
        this.handleMessage(msg);
      },
      onerror: (ev) => {
        if (generation !== this.generation) return;
        const cause = ev instanceof Error ? ev : new Error(String(ev));
        this.stream.push({ type: "error", cause, recoverable: true });
        this.rejectOpen(cause);
      },
      onclose: (ev) => {
        if (generation !== this.generation) return;
        const reason =
          ev && typeof ev === "object" && "reason" in ev && typeof ev.reason === "string"
            ? ev.reason.trim()
            : "";
        if (reason) {
          this.stream.push({ type: "error", cause: new Error(reason), recoverable: false });
        }
        this.stream.close();
      },
    };
  }

  sendAudio(pcm16: Uint8Array): void {
    this.requireSession().sendRealtimeInput({
      audio: {
        data: bytesToBase64(pcm16),
        mimeType: "audio/pcm;rate=16000",
      },
    });
  }

  sendText(text: string): void {
    this.requireSession().sendClientContent({
      turns: [{ role: "user", parts: [{ text }] }],
      turnComplete: true,
    });
  }

  injectContext(text: string): void {
    this.requireSession().sendClientContent({
      turns: [{ role: "user", parts: [{ text: `[Context-only instruction]\n${text}` }] }],
      turnComplete: false,
    });
  }

  cancelResponse(_audioEndMs: number): void {
  }

  startUserActivity(): void {
    if (!this.manual) {
      this.stream.push({
        type: "error",
        cause: new Error(
          "Gemini Live adapter: startUserActivity() requires manualActivityDetection",
        ),
        recoverable: true,
      });
      return;
    }
    this.requireSession().sendRealtimeInput({ activityStart: {} });
  }

  requestResponse(): void {
    if (!this.manual) return;
    this.requireSession().sendRealtimeInput({ activityEnd: {} });
  }

  injectToolResult(
    toolId: string,
    text: string,
    opts?: { scheduling?: "SILENT" | "WHEN_IDLE" | "INTERRUPT"; willContinue?: boolean },
  ): void {
    const entry = this.toolNames.get(toolId);
    if (!entry) {
      if (this.cancelledToolIds.delete(toolId)) return;
      this.stream.push({
        type: "error",
        cause: new Error(`unknown tool id "${toolId}" for Gemini tool response`),
        recoverable: false,
      });
      return;
    }
    this.requireSession().sendToolResponse({
      functionResponses: [{
        ...(entry.providerId !== undefined ? { id: entry.providerId } : {}),
        name: entry.name,
        ...(opts?.scheduling !== undefined
          ? { scheduling: this.mapToolScheduling(opts.scheduling) }
          : {}),
        ...(opts?.willContinue !== undefined ? { willContinue: opts.willContinue } : {}),
        response: { result: text },
      }],
    });
    if (opts?.willContinue !== true) this.toolNames.delete(toolId);
  }

  async close(): Promise<void> {
    this.releaseAbortSignal();
    this.closed = true;
    if (this.hardCutoffTimer !== null) {
      clearTimeout(this.hardCutoffTimer);
      this.hardCutoffTimer = null;
    }
    this.generation++;
    this.session?.close();
    this.session = null;
    this.toolNames.clear();
    this.cancelledToolIds.clear();
    this.pendingUsage = undefined;
    this.stream.close();
  }

  private releaseAbortSignal(): void {
    if (this.abortHandler) this.abortSignal?.removeEventListener("abort", this.abortHandler);
    this.abortSignal = null;
    this.abortHandler = null;
  }

  private trackToolName(
    toolId: string,
    entry: { name: string; providerId: string | undefined },
  ): void {
    if (!this.toolNames.has(toolId) && this.toolNames.size >= MAX_TOOL_NAMES) {
      const oldest = this.toolNames.keys().next().value;
      if (oldest !== undefined) this.toolNames.delete(oldest);
    }
    this.toolNames.set(toolId, entry);
  }

  private markCancelled(toolId: string): void {
    if (!this.cancelledToolIds.has(toolId) && this.cancelledToolIds.size >= MAX_TOOL_NAMES) {
      const oldest = this.cancelledToolIds.values().next().value;
      if (oldest !== undefined) this.cancelledToolIds.delete(oldest);
    }
    this.cancelledToolIds.add(toolId);
  }

  private requireSession(): Session {
    if (!this.session) throw new Error("Gemini Live adapter is not open");
    return this.session;
  }

  private requireAi(): GoogleGenAI {
    if (!this.ai) throw new Error("Gemini Live adapter is not open");
    return this.ai;
  }

  private requireBehaviorEnum(): typeof Behavior {
    if (!this.behaviorEnum) throw new Error("Gemini Live adapter is not open");
    return this.behaviorEnum;
  }

  private requireSchedulingEnum(): typeof FunctionResponseScheduling {
    if (!this.schedulingEnum) throw new Error("Gemini Live adapter is not open");
    return this.schedulingEnum;
  }

  private mapToolBehavior(behavior: "BLOCKING" | "NON_BLOCKING"): Behavior {
    const enumObj = this.requireBehaviorEnum();
    return behavior === "NON_BLOCKING" ? enumObj.NON_BLOCKING : enumObj.BLOCKING;
  }

  private mapToolScheduling(
    scheduling: "SILENT" | "WHEN_IDLE" | "INTERRUPT",
  ): FunctionResponseScheduling {
    const enumObj = this.requireSchedulingEnum();
    switch (scheduling) {
      case "SILENT":
        return enumObj.SILENT;
      case "WHEN_IDLE":
        return enumObj.WHEN_IDLE;
      case "INTERRUPT":
        return enumObj.INTERRUPT;
    }
  }

  private armGoAwayDeadline(timeLeft: string | undefined): void {
    const leftMs = parseGoAwayTimeLeftMs(timeLeft);
    this.goAwayDeadlineAtMs = leftMs === undefined ? Date.now() : Date.now() + leftMs;
    this.armHardCutoffTimer();
    this.maybeReestablish();
  }

  private armHardCutoffTimer(): void {
    if (this.hardCutoffTimer !== null) {
      clearTimeout(this.hardCutoffTimer);
      this.hardCutoffTimer = null;
    }
    if (this.goAwayDeadlineAtMs === undefined) return;
    const delay = Math.max(0, this.goAwayDeadlineAtMs - HARD_CUTOFF_MS - Date.now());
    this.hardCutoffTimer = setTimeout(() => {
      this.hardCutoffTimer = null;
      this.maybeReestablish();
    }, delay);
  }

  private maybeReestablish(): void {
    if (this.goAwayDeadlineAtMs === undefined || this.reestablishing) return;
    const atCutoff = Date.now() >= this.goAwayDeadlineAtMs - HARD_CUTOFF_MS;
    if (this.activeResponse && !atCutoff) return;
    this.reestablishing = true;
    void this.reestablish();
  }

  private async reestablish(): Promise<void> {
    if (this.hardCutoffTimer !== null) {
      clearTimeout(this.hardCutoffTimer);
      this.hardCutoffTimer = null;
    }
    const retired = this.session;
    const retiredGeneration = this.generation;
    const config = this.buildConnectConfig();
    let next: Session;
    try {
      next = await this.connectSession(config);
    } catch (err) {
      this.generation = retiredGeneration;
      this.reestablishing = false;
      this.stream.push({
        type: "error",
        cause: err instanceof Error ? err : new Error(String(err)),
        recoverable: true,
      });
      this.armHardCutoffTimer();
      return;
    }
    if (this.closed) {
      next.close();
      return;
    }
    this.session = next;
    this.activeResponse = false;
    this.toolNames.clear();
    this.cancelledToolIds.clear();
    this.pendingUsage = undefined;
    this.goAwayDeadlineAtMs = undefined;
    this.reestablishing = false;
    this.stream.push({
      type: "error",
      cause: new Error("Gemini Live session reestablished ahead of goAway"),
      recoverable: true,
    });
    retired?.close();
  }

  private rejectOpen(err: Error): void {
    this.openRejecter?.(err);
    this.openResolver = null;
    this.openRejecter = null;
  }

  private resolveOpen(): void {
    this.openResolver?.();
    this.openResolver = null;
    this.openRejecter = null;
  }

  private handleMessage(msg: LiveServerMessage): void {
    const resumption = msg.sessionResumptionUpdate;
    if (resumption?.resumable && resumption.newHandle) {
      this.latestResumptionHandle = resumption.newHandle;
      this.stream.push({ type: "resumption_handle", handle: resumption.newHandle });
    }

    if (msg.goAway) {
      this.armGoAwayDeadline(msg.goAway.timeLeft);
      return;
    }

    if (msg.usageMetadata) {
      this.pendingUsage = toRealtimeUsage(msg.usageMetadata);
    }

    const cancelledIds = msg.toolCallCancellation?.ids;
    if (cancelledIds?.length) {
      for (const id of cancelledIds) {
        this.toolNames.delete(id);
        this.markCancelled(id);
      }
      this.stream.push({ type: "tool_call_cancelled", toolIds: cancelledIds });
    }

    if (msg.setupComplete) {
      if (!this.activeResponse) {
        this.activeResponse = true;
        this.stream.push({ type: "response_started" });
      }
    }

    const content = msg.serverContent;
    if (content) {
      if (content.interrupted) {
        this.stream.push({ type: "speech_started" });
      }

      if (content.inputTranscription?.text) {
        this.stream.push({
          type: "transcript",
          role: "user",
          text: content.inputTranscription.text,
          final: content.inputTranscription.finished ?? false,
        });
      }

      if (content.outputTranscription?.text) {
        this.stream.push({
          type: "transcript",
          role: "assistant",
          text: content.outputTranscription.text,
          final: content.outputTranscription.finished ?? false,
        });
      }

      const parts = content.modelTurn?.parts;
      if (parts) {
        if (!this.activeResponse) {
          this.activeResponse = true;
          this.stream.push({ type: "response_started" });
        }
        for (const part of parts) {
          const inline = part.inlineData;
          if (inline?.data && inline.mimeType?.startsWith("audio/")) {
            const rateMatch = /rate=(\d+)/.exec(inline.mimeType);
            const sampleRateHz = rateMatch ? Number(rateMatch[1]) : OUTPUT_SAMPLE_RATE_HZ;
            this.stream.push({
              type: "audio",
              pcm16: base64ToBytes(inline.data),
              sampleRateHz,
            });
          }
        }
      }

      if (content.turnComplete) {
        this.activeResponse = false;
        const usage = this.pendingUsage;
        this.pendingUsage = undefined;
        this.stream.push(usage ? { type: "response_done", usage } : { type: "response_done" });
        this.maybeReestablish();
      }
    }

    const calls = msg.toolCall?.functionCalls;
    if (calls) {
      for (const call of calls) {
        const toolId = call.id ?? crypto.randomUUID();
        const toolName = call.name ?? "unknown";
        this.trackToolName(toolId, { name: toolName, providerId: call.id });
        this.stream.push({
          type: "tool_call",
          toolId,
          toolName,
          args: (call.args ?? {}) as Record<string, unknown>,
        });
      }
    }
  }
}

function parseGoAwayTimeLeftMs(timeLeft: string | undefined): number | undefined {
  if (timeLeft === undefined) return undefined;
  const match = /^(-?\d+(?:\.\d+)?)s$/.exec(timeLeft.trim());
  if (!match) return undefined;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

function toRealtimeUsage(usage: UsageMetadata): RealtimeUsage | undefined {
  const out: RealtimeUsage = {
    ...(usage.promptTokenCount !== undefined ? { inputTokens: usage.promptTokenCount } : {}),
    ...(usage.responseTokenCount !== undefined ? { outputTokens: usage.responseTokenCount } : {}),
    ...(usage.totalTokenCount !== undefined ? { totalTokens: usage.totalTokenCount } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function fromGeminiLive(
  opts: GeminiLiveOptions,
): RealtimeAdapter & {
  startUserActivity(): void;
} {
  return new GeminiLiveAdapter(opts);
}

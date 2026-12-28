export interface RealtimeAdapter {
  readonly caps: {
    readonly inputSampleRateHz: number;
    readonly outputSampleRateHz: number;
    readonly supportsConcurrentToolAudio: boolean;
    readonly supportsTruncate: boolean;
    readonly emitsServerSpeechStarted: boolean;
    readonly supportsNativeResume?: boolean;
    readonly supportsFullDuplex?: boolean;
    readonly emitsBackchannel?: boolean;
    readonly supportsTextOnlyModality?: boolean;
    readonly supportsToolBehavior?: boolean;
  };

  open(signal: AbortSignal): Promise<void>;
  sendAudio(pcm16: Uint8Array): void;
  sendText?(text: string): void;
  injectContext?(text: string): void;
  requestResponse?(): void;
  cancelResponse(audioEndMs: number): void;
  injectToolResult(
    toolId: string,
    text: string,
    opts?: { scheduling?: "SILENT" | "WHEN_IDLE" | "INTERRUPT"; willContinue?: boolean },
  ): void;
  close(): Promise<void>;
  readonly events: AsyncIterable<RealtimeEvent>;
}

export interface RealtimeToolDef {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly behavior?: "BLOCKING" | "NON_BLOCKING";
}

export interface RealtimeResumeMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface RealtimeUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

export type RealtimeEvent =
  | { type: "audio"; pcm16: Uint8Array; sampleRateHz: number }
  | { type: "speech_started" }
  | { type: "speech_stopped" }
  | { type: "transcript"; role: "user" | "assistant"; text: string; final: boolean }
  | { type: "tool_call"; toolId: string; toolName: string; args: Record<string, unknown> }
  | { type: "tool_call_cancelled"; toolIds: readonly string[] }
  | { type: "response_started" }
  | { type: "response_done"; usage?: RealtimeUsage }
  | { type: "resumption_handle"; handle: string }
  | { type: "error"; cause: Error; recoverable: boolean; recovered?: boolean };

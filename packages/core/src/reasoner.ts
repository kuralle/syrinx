export interface ReasonerPrewarmContext {
  readonly sessionId: string;
  readonly systemPrompt?: string;
  readonly seedMessages?: readonly ReasonerMessage[];
}

export interface ReasonerCapabilities {
  prewarm?(ctx: ReasonerPrewarmContext): Promise<void>;
  prepare?(userTextSoFar: string): Promise<void>;
  settle?(heard: readonly ReasonerMessage[]): Promise<void>;
}

export interface Reasoner extends ReasonerCapabilities {
  stream(turn: ReasonerTurn): AsyncIterable<ReasoningPart>;
}

export type ComposedReasoner = Reasoner & Required<ReasonerCapabilities>;

export interface ReasonerTurn {
  readonly userText: string;
  readonly messages: readonly ReasonerMessage[];
  readonly toolArgs?: Record<string, unknown>;
  readonly signal: AbortSignal;
  readonly turnId?: string;
  readonly confirmed?: Promise<void>;
  readonly resume?: { readonly runId: string; readonly data: unknown };
}

export interface ReasonerMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly toolArgs?: Record<string, unknown>;
  readonly turnId?: string;
  readonly cutShort?: boolean;
}

export type ReasoningStage = "retrieval" | "routing" | "tool";

export type ReasoningPart =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "tool-call"; readonly toolId: string; readonly toolName: string; readonly args: Record<string, unknown> }
  | { readonly type: "tool-result"; readonly toolId: string; readonly toolName: string; readonly result: string }
  | { readonly type: "control"; readonly name: string; readonly payload: unknown }
  | { readonly type: "client-message"; readonly payload: unknown }
  | { readonly type: "stage-timing"; readonly stage: ReasoningStage; readonly durationMs: number }
  | { readonly type: "blocked"; readonly userFacingMessage: string; readonly payload?: unknown }
  | { readonly type: "suspended"; readonly runId: string; readonly toolId?: string; readonly prompt?: string; readonly payload: unknown }
  | { readonly type: "error"; readonly cause: Error; readonly recoverable: boolean }
  | {
      readonly type: "finish";
      readonly reason: "stop" | "tool" | "length";
      readonly text: string;
      readonly usage?: ReasonerUsage;
    };

export interface ReasonerUsage {
  readonly provider?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
}

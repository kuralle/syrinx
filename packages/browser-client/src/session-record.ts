import type { SyrinxStudioMessage } from "./index.js";

export interface TurnTimings {
  readonly ttfaMs?: number;
  readonly anchor?: "speech_end" | "eos";
  readonly unattributedMs?: number;
  readonly eouDelayMs?: number;
  readonly llmTtftMs?: number;
  readonly textAggregationMs?: number;
  readonly ttsTtfbMs?: number;
  readonly queuedMs?: number;
  readonly llmCallCount?: number;
  readonly fillerUsed?: boolean;
  readonly backchannelUsed?: boolean;
  readonly speechEndMs?: number;
  readonly textReadyMs?: number;
  readonly firstAudioByteMs?: number;
  readonly firstAudioPlayedMs?: number;
  readonly lastAudioPlayedMs?: number;
  readonly ttfaPlayedMs?: number;
}

export interface SessionConfig {
  readonly wsUrl?: string;
  readonly sessionId?: string;
  readonly inputSampleRateHz?: number;
  readonly outputSampleRateHz?: number;
  readonly encoding?: "pcm_s16le" | "opus";
  readonly binaryEnvelope?: string;
  readonly rawBinaryInput?: boolean;
  readonly targetFrameDurationMs?: number;
  readonly resumeWindowMs?: number;
  readonly endpointingOwner?: string;
}

export interface ToolCall {
  readonly id?: string;
  readonly name?: string;
  readonly args?: unknown;
  readonly result?: unknown;
  readonly phase?: "started" | "delayed" | "complete" | "failed";
  readonly afterMs?: number;
}

export interface RecordedEvent {
  readonly atMs: number;
  readonly message: SyrinxStudioMessage | { readonly type: string; readonly [k: string]: unknown };
}

export interface TurnRecord {
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly events: readonly RecordedEvent[];
  readonly timings?: TurnTimings;
  readonly userTranscript?: string;
  readonly userInterim?: string;
  readonly userConfidence?: number;
  readonly agentText: string;
  readonly toolCalls: readonly ToolCall[];
  readonly ttsAudioBytes: number;
  readonly interrupted?: { readonly atMs: number; readonly reason?: string };
  readonly errors: readonly { readonly atMs: number; readonly component?: string; readonly category?: string; readonly message: string }[];
  readonly complete: boolean;
  readonly droppedEvents: number;
  readonly endpointingOwner?: string;
  readonly endpointingReason?: string;
}

export interface SessionRecord {
  readonly config: SessionConfig;
  readonly turns: readonly TurnRecord[];
  readonly droppedTurns: number;
  readonly sessionEvents: readonly RecordedEvent[];
}

export interface SessionRecordLimits {
  readonly maxTurns: number;
  readonly maxEventsPerTurn: number;
}

export const DEFAULT_LIMITS: SessionRecordLimits = { maxTurns: 50, maxEventsPerTurn: 500 };

export function emptySessionRecord(config: SessionConfig = {}): SessionRecord {
  return { config, turns: [], droppedTurns: 0, sessionEvents: [] };
}

type AnyMessage = SyrinxStudioMessage | { readonly type: string; readonly [k: string]: unknown };

const turnIdOf = (m: AnyMessage): string | undefined =>
  typeof (m as { turnId?: unknown }).turnId === "string" ? (m as { turnId: string }).turnId : undefined;

function newTurn(turnId: string, atMs: number): TurnRecord {
  return {
    turnId,
    startedAtMs: atMs,
    events: [],
    agentText: "",
    toolCalls: [],
    ttsAudioBytes: 0,
    errors: [],
    complete: false,
    droppedEvents: 0,
  };
}

function pushEvent(turn: TurnRecord, ev: RecordedEvent, limits: SessionRecordLimits): TurnRecord {
  if (turn.events.length < limits.maxEventsPerTurn) {
    return { ...turn, events: [...turn.events, ev] };
  }
  return { ...turn, events: [...turn.events.slice(1), ev], droppedEvents: turn.droppedEvents + 1 };
}

function upsertToolCall(calls: readonly ToolCall[], key: string | undefined, patch: Partial<ToolCall>): readonly ToolCall[] {
  const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<ToolCall>;
  const i = key === undefined ? -1 : calls.findIndex((c) => c.id === key);
  if (i === -1) return [...calls, { ...defined, id: key }];
  const next = [...calls];
  next[i] = { ...next[i], ...defined };
  return next;
}

export function applyMessage(
  record: SessionRecord,
  message: AnyMessage,
  atMs: number,
  limits: SessionRecordLimits = DEFAULT_LIMITS,
): SessionRecord {
  const ev: RecordedEvent = { atMs, message };
  const type = typeof message?.type === "string" ? message.type : "";

  if (type === "ready") {
    const m = message as Extract<SyrinxStudioMessage, { type: "ready" }>;
    return {
      ...record,
      config: {
        ...record.config,
        sessionId: m.sessionId ?? record.config.sessionId,
        resumeWindowMs: m.resumeWindowMs ?? record.config.resumeWindowMs,
        inputSampleRateHz: m.audio?.inputSampleRateHz ?? record.config.inputSampleRateHz,
        outputSampleRateHz: m.audio?.outputSampleRateHz ?? record.config.outputSampleRateHz,
        encoding: m.audio?.encoding ?? record.config.encoding,
        binaryEnvelope: m.audio?.binaryEnvelope ?? record.config.binaryEnvelope,
        rawBinaryInput: m.audio?.rawBinaryInput ?? record.config.rawBinaryInput,
        targetFrameDurationMs: m.audio?.targetFrameDurationMs ?? record.config.targetFrameDurationMs,
      },
      sessionEvents: [...record.sessionEvents, ev],
    };
  }

  const turnId = turnIdOf(message);
  if (turnId === undefined) {
    return { ...record, sessionEvents: [...record.sessionEvents, ev] };
  }

  let turns = record.turns;
  let droppedTurns = record.droppedTurns;
  let current = turns.find((t) => t.turnId === turnId);
  if (!current) {
    current = newTurn(turnId, atMs);
    let appended = [...turns, current];
    if (appended.length > limits.maxTurns) {
      appended = appended.slice(appended.length - limits.maxTurns);
      droppedTurns += 1;
    }
    turns = appended;
  }

  let turn = pushEvent(current, ev, limits);

  switch (type) {
    case "stt_chunk":
      turn = { ...turn, userInterim: (message as { transcript: string }).transcript };
      break;
    case "stt_output": {
      const m = message as { transcript: string; confidence?: number };
      turn = { ...turn, userTranscript: m.transcript, userInterim: undefined, userConfidence: m.confidence };
      break;
    }
    case "agent_chunk":
      turn = { ...turn, agentText: turn.agentText + (message as { text: string }).text };
      break;
    case "agent_tool_call": {
      const m = message as { id?: string; name: string; args?: unknown };
      turn = { ...turn, toolCalls: upsertToolCall(turn.toolCalls, m.id, { name: m.name, args: m.args }) };
      break;
    }
    case "agent_tool_result": {
      const m = message as { id?: string; result?: unknown };
      turn = { ...turn, toolCalls: upsertToolCall(turn.toolCalls, m.id, { result: m.result }) };
      break;
    }
    case "tool_call_started":
    case "tool_call_delayed":
    case "tool_call_complete":
    case "tool_call_failed": {
      const m = message as { toolId?: string; toolName?: string; afterMs?: number };
      const phase = type.slice("tool_call_".length) as ToolCall["phase"];
      turn = {
        ...turn,
        toolCalls: upsertToolCall(turn.toolCalls, m.toolId, { name: m.toolName, phase, afterMs: m.afterMs }),
      };
      break;
    }
    case "tts_chunk":
      turn = { ...turn, ttsAudioBytes: turn.ttsAudioBytes + ((message as { byteLength?: number }).byteLength ?? 0) };
      break;
    case "agent_interrupted":
      turn = {
        ...turn,
        interrupted: { atMs, reason: (message as { reason?: string }).reason },
        ...((message as { text?: string }).text !== undefined
          ? { agentText: (message as { text: string }).text }
          : {}),
      };
      break;
    case "turn_complete":
      turn = {
        ...turn,
        complete: true,
        userTranscript: (message as { transcript?: string }).transcript ?? turn.userTranscript,
      };
      break;
    case "metrics": {
      const {
        type: _t,
        turnId: _i,
        correlationId: _c,
        endpointingOwner: owner,
        endpointingReason: reason,
        ...timings
      } = message as Record<string, unknown>;
      const nextOwner = typeof owner === "string" ? owner : turn.endpointingOwner;
      const nextReason = typeof reason === "string" ? reason : turn.endpointingReason;
      turn = {
        ...turn,
        timings: timings as TurnTimings,
        ...(nextOwner !== undefined ? { endpointingOwner: nextOwner } : {}),
        ...(nextReason !== undefined ? { endpointingReason: nextReason } : {}),
      };
      break;
    }
    case "error": {
      const m = message as { component?: string; category?: string; message: string };
      turn = {
        ...turn,
        errors: [...turn.errors, { atMs, component: m.component, category: m.category, message: m.message }],
      };
      break;
    }
    default:
      break;
  }

  return { ...record, turns: turns.map((t) => (t.turnId === turnId ? turn : t)), droppedTurns };
}

export function buildSessionRecord(
  messages: readonly { readonly message: AnyMessage; readonly atMs: number }[],
  config: SessionConfig = {},
  limits: SessionRecordLimits = DEFAULT_LIMITS,
): SessionRecord {
  return messages.reduce(
    (rec, { message, atMs }) => applyMessage(rec, message, atMs, limits),
    emptySessionRecord(config),
  );
}

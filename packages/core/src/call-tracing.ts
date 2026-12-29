import { toError } from "./config-values.js";
import type { VoiceAgentSession } from "./voice-agent-session.js";

export type TraceValue = string | number | boolean;

export interface TraceSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: Readonly<Record<string, TraceValue>>;
  readonly events?: ReadonlyArray<{ readonly name: string; readonly atMs: number; readonly attributes: Readonly<Record<string, TraceValue>> }>;
  readonly failed?: boolean;
}

export interface CallTracingOptions {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly sessionId: string;
  readonly serviceName?: string;
  readonly includeText?: boolean;
  readonly redact?: (span: TraceSpan) => TraceSpan | null;
  readonly onError?: (error: Error) => void;
  readonly fetch?: typeof fetch;
}

export interface CallTracing {
  readonly traceId: string;
  flush(): Promise<void>;
}

interface ToolCall {
  readonly name: string;
  readonly startMs: number;
  readonly args: unknown;
}

interface OpenTurn {
  readonly spanId: string;
  startMs: number;
  attributes: Record<string, TraceValue>;
  readonly spans: TraceSpan[];
  readonly tools: Map<string, ToolCall>;
  isSpoken: boolean;
  playedAtMs?: number;
}

const EXPORT_TIMEOUT_MS = 10_000;
const SPAN_KIND_INTERNAL = 1;
const STATUS_ERROR = 2;

export function traceCall(session: VoiceAgentSession, options: CallTracingOptions): CallTracing {
  const traceId = randomHex(16);
  const callSpanId = randomHex(8);
  const startedMs = Date.now();
  const turns = new Map<string, OpenTurn>();
  const errors: Array<NonNullable<TraceSpan["events"]>[number]> = [];
  const totals: Record<string, number> = {};
  const exporting = new Set<Promise<void>>();

  const send = (spans: () => readonly TraceSpan[]): void => {
    const exported = packetHandled()
      .then(() => exportSpans(spans(), options))
      .catch((err: unknown) => (options.onError ?? reportExportError)(toError(err)))
      .finally(() => exporting.delete(exported));
    exporting.add(exported);
  };

  const turnOf = (turnId: string, atMs: number): OpenTurn => {
    const open = turns.get(turnId);
    if (open) return open;
    const turn: OpenTurn = { spanId: randomHex(8), startMs: atMs, attributes: {}, spans: [], tools: new Map(), isSpoken: false };
    turns.set(turnId, turn);
    return turn;
  };

  const endTool = (turn: OpenTurn, toolId: string, endMs: number, result?: string): void => {
    const call = turn.tools.get(toolId);
    if (!call) return;
    turn.tools.delete(toolId);
    turn.spans.push({
      traceId,
      spanId: randomHex(8),
      parentSpanId: turn.spanId,
      name: `execute_tool ${call.name}`,
      startMs: call.startMs,
      endMs,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": call.name,
        "gen_ai.tool.call.id": toolId,
        ...(result === undefined ? { "syrinx.result_seen": false } : {}),
        ...(options.includeText
          ? { "gen_ai.tool.call.arguments": JSON.stringify(call.args), "gen_ai.tool.call.result": result ?? "" }
          : {}),
      },
    });
  };

  const endTurn = (turnId: string, endMs: number, attributes: Record<string, TraceValue> = {}): void => {
    const turn = turns.get(turnId);
    if (!turn) return;
    turns.delete(turnId);
    for (const toolId of [...turn.tools.keys()]) endTool(turn, toolId, endMs);
    const said = (role: "user" | "assistant"): string =>
      session.committedTranscript(turnId).filter((message) => message.role === role).map(({ text }) => text).join(" ");
    send(() => [
      {
        traceId,
        spanId: turn.spanId,
        parentSpanId: callSpanId,
        name: "turn",
        startMs: turn.startMs,
        endMs,
        attributes: {
          "session.id": options.sessionId,
          "syrinx.turn_id": turnId,
          ...turn.attributes,
          ...attributes,
          ...(options.includeText ? { "syrinx.caller_said": said("user"), "syrinx.caller_heard": said("assistant") } : {}),
        },
      },
      ...turn.spans,
    ]);
  };

  session.on("user_input_final", ({ turnId, tsMs }) => void turnOf(turnId, tsMs));
  session.on("agent_tool_call", ({ turnId, tsMs, id, name, args }) => {
    turnOf(turnId, tsMs).tools.set(id, { name, startMs: tsMs, args });
  });
  session.on("agent_tool_result", ({ turnId, tsMs, id, result }) => endTool(turnOf(turnId, tsMs), id, tsMs, result));
  session.on("turn_latency", ({ turnId, tsMs, ttfaMs, anchor, parts, fillerUsed }) => {
    for (const earlier of [...turns.keys()]) if (earlier !== turnId) endTurn(earlier, tsMs - ttfaMs);
    const turn = turnOf(turnId, tsMs);
    turn.startMs = tsMs - ttfaMs;
    turn.attributes = { "syrinx.ttfa_ms": ttfaMs, "syrinx.anchor": anchor, "syrinx.filler_used": fillerUsed };
    const steps: Record<string, number> = {};
    for (const { name, ms } of parts) {
      turn.attributes[`syrinx.${name}_ms`] = ms;
      add(steps, name === "tools" ? "model" : name, ms);
    }
    let atMs = turn.startMs;
    for (const [name, ms] of Object.entries(steps)) {
      turn.spans.push({
        traceId,
        spanId: randomHex(8),
        parentSpanId: turn.spanId,
        name,
        startMs: atMs,
        endMs: (atMs += ms),
        attributes: {},
      });
    }
  });
  session.on("usage", ({ stages }) => {
    for (const { inputTokens = 0, outputTokens = 0, audioSeconds = 0, characters = 0, stage } of stages) {
      add(totals, "gen_ai.usage.input_tokens", inputTokens);
      add(totals, "gen_ai.usage.output_tokens", outputTokens);
      add(totals, `syrinx.usage.${stage}.audio_seconds`, audioSeconds);
      add(totals, `syrinx.usage.${stage}.characters`, characters);
    }
  });
  session.on("error", ({ tsMs, stage, category, message }) => {
    errors.push({ name: "error", atMs: tsMs, attributes: { "syrinx.stage": stage, "error.type": category, ...(options.includeText ? { "error.message": message } : {}) } });
  });
  const endTurnOnceHeard = (turnId: string): void => {
    const { isSpoken, playedAtMs } = turns.get(turnId) ?? {};
    if (isSpoken && playedAtMs !== undefined) endTurn(turnId, playedAtMs, { "syrinx.interrupted": false });
  };
  session.bus.on("tts.audio", ({ contextId }) => {
    const turn = turns.get(contextId);
    if (!turn) return;
    turn.isSpoken = false;
    delete turn.playedAtMs;
  });
  session.bus.on("tts.end", ({ contextId }) => {
    const turn = turns.get(contextId);
    if (turn) turn.isSpoken = true;
    endTurnOnceHeard(contextId);
  });
  session.bus.on("tts.playout_progress", ({ contextId, complete, timestampMs }) => {
    const turn = turns.get(contextId);
    if (turn && complete) turn.playedAtMs = timestampMs;
    endTurnOnceHeard(contextId);
  });
  session.bus.on("interrupt.tts", ({ contextId, timestampMs }) => endTurn(contextId, timestampMs, { "syrinx.interrupted": true }));
  session.on("closed", ({ tsMs, reason, failed }) => {
    for (const turnId of [...turns.keys()]) endTurn(turnId, tsMs);
    send(() => [
      {
        traceId,
        spanId: callSpanId,
        name: "call",
        startMs: startedMs,
        endMs: tsMs,
        attributes: { "session.id": options.sessionId, "syrinx.end_reason": reason, ...totals },
        events: errors,
        failed,
      },
    ]);
  });

  return {
    traceId,
    flush: async () => {
      while (exporting.size > 0) await Promise.all(exporting);
    },
  };
}

async function exportSpans(spans: readonly TraceSpan[], options: CallTracingOptions): Promise<void> {
  const { endpoint, headers, serviceName = "syrinx", redact } = options;
  const visible = redact ? spans.map(redact).filter((span) => span !== null) : spans;
  if (visible.length === 0) return;
  const response = await (options.fetch ?? fetch)(tracesUrl(endpoint), {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    body: JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: otlpAttributes({ "service.name": serviceName }) },
          scopeSpans: [{ scope: { name: "@kuralle-syrinx/core" }, spans: visible.map(otlpSpan) }],
        },
      ],
    }),
  });
  if (!response.ok) throw new Error(`Trace export failed with status ${String(response.status)}`);
}

function packetHandled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function tracesUrl(endpoint: string): string {
  const base = endpoint.endsWith("/") ? endpoint.slice(0, -1) : endpoint;
  return base.endsWith("/v1/traces") ? base : `${base}/v1/traces`;
}

function otlpSpan({ traceId, spanId, parentSpanId, name, startMs, endMs, attributes, events = [], failed }: TraceSpan) {
  return {
    traceId,
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    kind: SPAN_KIND_INTERNAL,
    startTimeUnixNano: nanos(startMs),
    endTimeUnixNano: nanos(Math.max(startMs, endMs)),
    attributes: otlpAttributes(attributes),
    events: events.map((event) => ({
      name: event.name,
      timeUnixNano: nanos(event.atMs),
      attributes: otlpAttributes(event.attributes),
    })),
    ...(failed ? { status: { code: STATUS_ERROR } } : {}),
  };
}

function otlpAttributes(attributes: Readonly<Record<string, TraceValue>>) {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: otlpValue(value) }));
}

function otlpValue(value: TraceValue) {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
}

function nanos(ms: number): string {
  return String(BigInt(Math.round(ms * 1000)) * 1000n);
}

function randomHex(byteLength: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(byteLength)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function add(totals: Record<string, number>, key: string, value: number): void {
  if (value > 0) totals[key] = (totals[key] ?? 0) + value;
}

function reportExportError(error: Error): void {
  console.error(`traceCall: ${error.message}`);
}

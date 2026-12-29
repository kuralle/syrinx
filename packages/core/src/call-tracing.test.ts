import { describe, expect, it, vi } from "vitest";
import { traceCall, type CallTracingOptions } from "./call-tracing.js";
import { pushPacket } from "./testing.js";
import { VoiceAgentSession } from "./voice-agent-session.js";

interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: ReadonlyArray<{ readonly key: string; readonly value: Record<string, unknown> }>;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const attribute = (span: OtlpSpan, key: string) => Object.values(span.attributes.find((entry) => entry.key === key)?.value ?? {})[0];
const lengthMs = (span: OtlpSpan) => Number((BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1_000_000n);

async function tracedCall(options: Partial<CallTracingOptions> = {}) {
  const spans: OtlpSpan[] = [];
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const session = new VoiceAgentSession({ plugins: {} });
  const tracing = traceCall(session, {
    endpoint: "https://otel.example.com",
    headers: { authorization: "Bearer key" },
    sessionId: "call-1",
    fetch: (async (url: string, init: { body: string; headers: Record<string, string> }) => {
      requests.push({ url, headers: init.headers });
      spans.push(...(JSON.parse(init.body) as { resourceSpans: [{ scopeSpans: [{ spans: OtlpSpan[] }] }] }).resourceSpans[0].scopeSpans[0].spans);
      return new Response("{}");
    }) as unknown as typeof fetch,
    ...options,
  });
  await session.start();
  const { bus } = session;

  const answer = async (): Promise<void> => {
    pushPacket(bus, "vad.speech_ended", "turn-1", {}, Date.now());
    pushPacket(bus, "stt.result", "turn-1", { text: "Refund order 7.", confidence: 1 });
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "Refund order 7.", transcripts: [] }, Date.now());
    await pause(10);
    pushPacket(bus, "llm.tool_call", "turn-1", { toolId: "c1", toolName: "refund", toolArgs: { order: 7 } }, Date.now());
    await pause(30);
    pushPacket(bus, "llm.tool_result", "turn-1", { toolId: "c1", toolName: "refund", result: "refunded 40" }, Date.now());
    pushPacket(bus, "llm.delta", "turn-1", { text: "It is refunded." }, Date.now());
    await pause(10);
    pushPacket(bus, "tts.audio", "turn-1", { audio: new Uint8Array(3200), sampleRateHz: 16000 }, Date.now());
    pushPacket(bus, "llm.done", "turn-1", { text: "It is refunded." }, Date.now());
    pushPacket(bus, "tts.end", "turn-1", {}, Date.now());
    await pause(5);
  };
  const named = (name: string) => spans.find((span) => span.name === name)!;
  return { session, tracing, spans, requests, named, answer };
}

describe("traceCall", () => {
  it("sends a call, its turn, the steps before the first sound and the tools", async () => {
    const { session, tracing, spans, requests, named, answer } = await tracedCall();
    await answer();
    pushPacket(session.bus, "tts.playout_progress", "turn-1", { playedOutMs: 100, complete: true }, Date.now());
    await pause(5);
    expect(named("turn")).toBeDefined();
    await session.close();
    await tracing.flush();

    expect(requests[0]).toEqual({
      url: "https://otel.example.com/v1/traces",
      headers: { authorization: "Bearer key", "content-type": "application/json" },
    });
    expect(new Set(spans.map(({ traceId }) => traceId))).toEqual(new Set([tracing.traceId]));
    const [call, turn, tool, model] = [named("call"), named("turn"), named("execute_tool refund"), named("model")];
    expect(call.parentSpanId).toBeUndefined();
    expect(turn.parentSpanId).toBe(call.spanId);
    expect([tool.parentSpanId, model.parentSpanId]).toEqual([turn.spanId, turn.spanId]);
    expect(attribute(tool, "gen_ai.tool.name")).toBe("refund");
    expect(lengthMs(tool)).toBeGreaterThanOrEqual(25);
    expect(lengthMs(model)).toBeGreaterThanOrEqual(lengthMs(tool));
    expect(attribute(turn, "syrinx.interrupted")).toBe(false);
    expect(Number(attribute(turn, "syrinx.ttfa_ms"))).toBeGreaterThanOrEqual(45);
    expect(attribute(call, "session.id")).toBe("call-1");
  });

  it("keeps a turn together when its first words were played before the rest is ready", async () => {
    const { session, tracing, spans, named } = await tracedCall();
    const { bus } = session;
    const say = (text: string) => {
      pushPacket(bus, "llm.delta", "turn-1", { text }, Date.now());
      pushPacket(bus, "tts.audio", "turn-1", { audio: new Uint8Array(3200), sampleRateHz: 16000 }, Date.now());
    };
    const played = (playedOutMs: number) => pushPacket(bus, "tts.playout_progress", "turn-1", { playedOutMs, complete: true }, Date.now());
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "Refund order 7.", transcripts: [] }, Date.now());
    await pause(5);
    say("Okay.");
    await pause(5);
    played(100);
    pushPacket(bus, "llm.tool_call", "turn-1", { toolId: "c1", toolName: "refund", toolArgs: {} }, Date.now());
    await pause(5);
    pushPacket(bus, "llm.tool_result", "turn-1", { toolId: "c1", toolName: "refund", result: "done" }, Date.now());
    say("It is refunded.");
    pushPacket(bus, "llm.done", "turn-1", { text: "Okay. It is refunded." }, Date.now());
    await pause(5);
    played(200);
    pushPacket(bus, "tts.end", "turn-1", {}, Date.now());
    await pause(5);

    expect(spans.filter(({ name }) => name === "turn")).toHaveLength(1);
    expect(named("execute_tool refund").parentSpanId).toBe(named("turn").spanId);
    expect(attribute(named("turn"), "syrinx.interrupted")).toBe(false);
    await session.close();
    await tracing.flush();
  });

  it("sends no words of the call by default", async () => {
    const { session, tracing, spans, answer } = await tracedCall();
    await answer();
    await session.close();
    await tracing.flush();
    for (const words of ["Refund order 7", "refunded", '"order"']) expect(JSON.stringify(spans)).not.toContain(words);
  });

  it("with includeText, sends what the caller said and heard, and what the tool returned", async () => {
    const { session, tracing, named, answer } = await tracedCall({ includeText: true });
    await answer();
    pushPacket(session.bus, "tts.playout_progress", "turn-1", { playedOutMs: 100, complete: true }, Date.now());
    await pause(5);
    await session.close();
    await tracing.flush();
    expect(attribute(named("turn"), "syrinx.caller_said")).toBe("Refund order 7.");
    expect(attribute(named("turn"), "syrinx.caller_heard")).toBe("It is refunded.");
    expect(attribute(named("execute_tool refund"), "gen_ai.tool.call.arguments")).toBe('{"order":7}');
    expect(attribute(named("execute_tool refund"), "gen_ai.tool.call.result")).toBe("refunded 40");
  });

  it("marks a turn that the caller interrupted", async () => {
    const { session, tracing, named, answer } = await tracedCall();
    await answer();
    pushPacket(session.bus, "interrupt.detected", "turn-1", { source: "client" }, Date.now());
    await pause(10);
    expect(attribute(named("turn"), "syrinx.interrupted")).toBe(true);
    await session.close();
    await tracing.flush();
  });

  it("sends only what the redact function returns", async () => {
    const { session, tracing, spans, answer } = await tracedCall({
      redact: (span) => (span.name.startsWith("execute_tool") ? null : { ...span, attributes: {} }),
    });
    await answer();
    await session.close();
    await tracing.flush();
    expect(spans.map(({ name }) => name)).not.toContain("execute_tool refund");
    expect(spans.flatMap(({ attributes }) => attributes)).toEqual([]);
  });

  it("reports a failed export and keeps the call going", async () => {
    const onError = vi.fn();
    const { session, tracing, answer } = await tracedCall({
      onError,
      fetch: (async () => new Response("no", { status: 401 })) as unknown as typeof fetch,
    });
    await answer();
    await session.close();
    await tracing.flush();
    expect(onError.mock.calls[0]![0]).toMatchObject({ message: "Trace export failed with status 401" });
  });
});

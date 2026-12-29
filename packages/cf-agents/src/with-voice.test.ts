import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, vi } from "vitest";
import {
  PipelineBusImpl,
  Route,
  asExchangeId,
  asResponseId,
  asTurnId,
  assistantResponseCompleted,
  assistantResponseInterrupted,
  callTransfer,
  dtmfSend,
  sessionDisconnect,
  userTurnCommitted,
  type PipelineBus,
  type Reasoner,
  type ReasoningPart,
  type UserAudioReceivedPacket,
  type VoicePlugin,
} from "@kuralle-syrinx/core";
import { encodePcm16ToMuLaw } from "@kuralle-syrinx/core/audio";
import type { RealtimeAdapter, RealtimeEvent } from "@kuralle-syrinx/realtime";
import {
  createConsultedTurnTracker,
  observeRealtimeTurns,
  withVoice,
  type DelegateQueryContext,
  type DelegateResultContext,
  type RealtimeTurn,
  type ToolCallStartContext,
  type TurnContext,
  type WithVoiceOptions,
} from "./with-voice.js";
import type { VoicePipelineContext } from "./build-session.js";
import type { SqlTag } from "./durable-history.js";
import { sqlOn } from "./__tests__/sqlite.js";

type Options = WithVoiceOptions<Record<string, unknown>>;

function memoryDatabase() {
  const sql = sqlOn(new DatabaseSync(":memory:"));
  const saved: string[] = [];
  return {
    saved,
    sql: ((strings, ...values) => {
      if (strings[0]!.trimStart().startsWith("INSERT INTO syrinx_reasoner_history")) saved.push(String(values[3]));
      return sql(strings, ...values);
    }) as SqlTag,
    history: (sessionId: string) => sql`SELECT * FROM syrinx_reasoner_history WHERE session_id = ${sessionId}`,
    handle: (sessionId: string) => sql<{ handle: string }>`SELECT * FROM syrinx_resume_handle WHERE session_id = ${sessionId}`[0]?.handle,
  };
}

class FakeFront implements RealtimeAdapter {
  readonly caps = {
    inputSampleRateHz: 24_000,
    outputSampleRateHz: 24_000,
    supportsConcurrentToolAudio: true,
    supportsTruncate: true,
    emitsServerSpeechStarted: true,
  } as const;
  readonly injected: Array<{ toolId: string; text: string }> = [];
  #queued: RealtimeEvent[] = [];
  #wake: () => void = () => {};
  #closed = false;
  readonly events: AsyncIterable<RealtimeEvent> = this.#read();

  async *#read(): AsyncGenerator<RealtimeEvent> {
    while (!this.#closed) {
      const event = this.#queued.shift();
      if (event) yield event;
      else await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }
  async open(): Promise<void> {}
  sendAudio(): void {}
  cancelResponse(): void {}
  injectToolResult(toolId: string, text: string): void {
    this.injected.push({ toolId, text });
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#wake();
  }
  emit(event: RealtimeEvent): void {
    this.#queued.push(event);
    this.#wake();
  }
  consult(query: string, toolId = "t1"): void {
    this.emit({ type: "response_started" });
    this.emit({ type: "tool_call", toolId, toolName: "consult_knowledge", args: { query } });
  }
  finishTurn(user: string, assistant: string): void {
    this.emit({ type: "transcript", role: "user", text: user, final: true });
    this.emit({ type: "transcript", role: "assistant", text: assistant, final: true });
    this.emit({ type: "response_done" });
  }
  speakTurn(user: string, assistant: string): void {
    this.emit({ type: "response_started" });
    this.finishTurn(user, assistant);
  }
}

class FakeAgentBase {
  name = "inst-1";
  keepAliveCalls = 0;
  disposeCalls = 0;
  onConnectCalls = 0;
  onCloseCalls = 0;

  constructor(readonly env: Record<string, unknown> = {}) {}

  async keepAlive(): Promise<() => void> {
    this.keepAliveCalls += 1;
    return () => {
      this.disposeCalls += 1;
    };
  }
  getConnections(): Iterable<never> {
    return [];
  }
  sql<T>(_strings: TemplateStringsArray, ..._values: unknown[]): T[] {
    return [];
  }
  shouldSendProtocolMessages(_connection: unknown, _ctx: unknown): boolean {
    return true;
  }
  onConnect(_connection: unknown, _ctx: unknown): void {
    this.onConnectCalls += 1;
  }
  onMessage(_connection: unknown, _message: unknown): void {}
  onClose(_connection: unknown, _code: number, _reason: string, _wasClean: boolean): void {
    this.onCloseCalls += 1;
  }
}

type VoiceAgent = FakeAgentBase & { forceEndVoice(connection: FakeConnection): void };

function voiceAgent(options: Options, Base: typeof FakeAgentBase = FakeAgentBase): VoiceAgent {
  const Mixed = withVoice<Record<string, unknown>, never>(Base as never, options);
  return new (Mixed as unknown as new (env: Record<string, unknown>) => VoiceAgent)({});
}

type FakeConnection = ReturnType<typeof fakeConnection>;

function fakeConnection(id = "conn-1") {
  const frames: Array<string | ArrayBuffer | ArrayBufferView> = [];
  let open = true;
  return {
    id,
    frames,
    get readyState() {
      return open ? 1 : 3;
    },
    send(data: string | ArrayBuffer | ArrayBufferView) {
      frames.push(data);
    },
    close() {
      open = false;
    },
  };
}

const jsonFrames = (conn: FakeConnection): Array<Record<string, unknown>> =>
  conn.frames
    .filter((f): f is string => typeof f === "string")
    .map((f) => JSON.parse(f) as Record<string, unknown>);
const frameOf = (conn: FakeConnection, type: string) => jsonFrames(conn).find((f) => f["type"] === type);

async function readyFrame(conn: FakeConnection): Promise<Record<string, unknown>> {
  await vi.waitFor(() => expect(frameOf(conn, "ready")).toBeDefined());
  return frameOf(conn, "ready")!;
}

const stubPlugin = (): VoicePlugin => ({ initialize: async () => {}, close: async () => {} });

const reasonerOf = (...parts: ReasoningPart[]): Reasoner => ({
  stream: async function* () {
    yield* parts;
  },
});
const answering = (text: string): Reasoner => reasonerOf({ type: "finish", reason: "stop", text });

const CASCADE: Options = {
  stt: () => ({ plugin: stubPlugin(), config: { model: "nova-3" } }),
  tts: () => ({ plugin: stubPlugin(), config: { voice_id: "v" } }),
};
const CASCADE_WITH_BRAIN: Options = { ...CASCADE, reasoner: () => reasonerOf() };

const ctx = (query = "?sessionId=test-session") => ({
  request: new Request(`https://agent.test/agents/voice/inst-1${query}`),
});

async function openCall(options: Options, Base?: typeof FakeAgentBase) {
  const agent = voiceAgent(options, Base);
  const conn = fakeConnection();
  agent.onConnect(conn, ctx());
  const ready = await readyFrame(conn);
  return {
    agent,
    conn,
    ready,
    expectAlive: () => expect(() => agent.onMessage(conn, JSON.stringify({ type: "ping" }))).not.toThrow(),
  };
}

async function openRealtime(options: Options = {}) {
  const front = new FakeFront();
  const call = await openCall({
    realtime: () => front,
    delegateToolName: "consult_knowledge",
    reasoner: () => reasonerOf(),
    ...options,
  });
  return { ...call, front };
}

function durableHost() {
  const db = memoryDatabase();
  class DurableBase extends FakeAgentBase {
    override sql<T>(strings: TemplateStringsArray, ...values: unknown[]): T[] {
      return db.sql<T>(strings, ...(values as string[]));
    }
  }
  const fronts: FakeFront[] = [];
  const seenResume: Array<VoicePipelineContext["resume"]> = [];
  const realtime: Options["realtime"] = (_env, pipelineCtx) => {
    seenResume.push(pipelineCtx.resume);
    const front = new FakeFront();
    fronts.push(front);
    return front;
  };
  return { db, fronts, seenResume, realtime, open: (options: Options) => openCall(options, DurableBase) };
}

function recordingReasoner(text: string, seen: Array<readonly unknown[]>): Reasoner {
  return {
    stream: (turn) => {
      seen.push([...turn.messages]);
      return reasonerOf({ type: "text-delta", text }, { type: "finish", reason: "stop", text }).stream(turn);
    },
  };
}

describe("withVoice(Agent)", () => {
  it("starts a Syrinx voice session on connect, sends a `ready` frame, and pumps inbound frames", async () => {
    const call = await openCall(CASCADE_WITH_BRAIN);
    expect(call.ready["sessionId"]).toBe("test-session");
    call.expectAlive();
  });

  it("chains the base onConnect and holds a keepAlive lease, released on close", async () => {
    const agent = voiceAgent(CASCADE_WITH_BRAIN);
    const conn = fakeConnection();

    agent.onConnect(conn, ctx());
    await vi.waitFor(() => expect(agent.keepAliveCalls).toBe(1));
    expect(agent.onConnectCalls).toBe(1);
    expect(agent.disposeCalls).toBe(0);

    agent.onClose(conn, 1000, "bye", true);
    expect(agent.onCloseCalls).toBe(1);
    expect(agent.disposeCalls).toBe(1);
  });

  it("hands the agent to the reasoner option, so a reply can come from the agent's own code", async () => {
    class Clinic extends FakeAgentBase {
      readonly greeting = "Clinic, hello.";
    }
    const ClinicOnCalls = withVoice<Record<string, unknown>, typeof Clinic>(Clinic, {
      ...CASCADE,
      reasoner: (_env, _ctx, agent) =>
        reasonerOf({ type: "text-delta", text: agent.greeting }, { type: "finish", reason: "stop", text: agent.greeting }),
    });
    const agent = new ClinicOnCalls();
    const conn = fakeConnection();
    agent.onConnect(conn, ctx());
    await readyFrame(conn);
    agent.onMessage(conn, JSON.stringify({ type: "text", text: "Hi", contextId: "t1" }));
    await vi.waitFor(() => expect(frameOf(conn, "agent_chunk")).toMatchObject({ text: "Clinic, hello." }));
  });

  it("hands each call's session and request to onSession, so the agent can speak first and hang up", async () => {
    const asked: string[] = [];
    const { conn } = await openCall({
      ...CASCADE_WITH_BRAIN,
      onSession: (session, { request }) => {
        asked.push(new URL(request.url).pathname);
        session.on("session_start", () => {
          session.bus.push(Route.Critical, sessionDisconnect("greeting", Date.now(), "done"));
        });
      },
    });
    await vi.waitFor(() => expect(conn.readyState).toBe(3));
    expect(asked).toHaveLength(1);
  });

  it.each(["edge", "twilio"] as const)("leaves connections that are not calls to the agent (%s)", (transport) => {
    const received = vi.spyOn(FakeAgentBase.prototype, "onMessage");
    const agent = voiceAgent({
      ...CASCADE_WITH_BRAIN,
      transport,
      isVoiceConnection: (request) => new URL(request.url).searchParams.has("voice"),
    });
    const chat = fakeConnection("chat");
    agent.onConnect(chat, ctx(""));
    agent.onMessage(chat, "a chat message");
    expect(received).toHaveBeenCalledWith(chat, "a chat message");
    expect(agent.shouldSendProtocolMessages(chat, ctx(""))).toBe(true);
    expect(agent.keepAliveCalls).toBe(0);
    received.mockRestore();
  });

  it("refuses a call above the limit, and gives the slot back when a call ends or cannot start", async () => {
    const taken = new Set<string>();
    const counter = {
      take: async (callId: string, maxCalls: number) => taken.size < maxCalls && Boolean(taken.add(callId)),
      renew: async () => {},
      release: async (callId: string) => void taken.delete(callId),
    };
    const limited: Options = { ...CASCADE_WITH_BRAIN, resumeWindowMs: 0, callLimit: () => ({ counter, maxCalls: 1 }) };
    const { agent, conn } = await openCall(limited);
    const second = fakeConnection("conn-2");
    voiceAgent(limited).onConnect(second, ctx());
    await vi.waitFor(() => expect(second.readyState).toBe(3));
    expect(frameOf(second, "error")).toMatchObject({ category: "call_refused", message: "All lines are busy" });

    agent.onClose(conn, 1000, "bye", true);
    await vi.waitFor(() => expect(taken.size).toBe(0));

    const broken = fakeConnection("conn-3");
    voiceAgent({ ...CASCADE, callLimit: limited.callLimit }).onConnect(broken, ctx());
    await vi.waitFor(() => expect(frameOf(broken, "error")).toBeDefined());
    await vi.waitFor(() => expect(taken.size).toBe(0));
  });

  it("takes the call when the counter does not answer", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = async (): Promise<never> => {
      throw new Error("counter is down");
    };
    await openCall({ ...CASCADE_WITH_BRAIN, callLimit: () => ({ counter: { take: down, renew: down, release: down }, maxCalls: 1 }) });
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("traces the call under the call's session id", async () => {
    const bodies: string[] = [];
    const { agent, conn } = await openCall({
      ...CASCADE_WITH_BRAIN,
      resumeWindowMs: 0,
      tracing: () => ({
        endpoint: "https://otel.example.com",
        fetch: (async (_url: string, { body }: { body: string }) => {
          bodies.push(body);
          return new Response("{}");
        }) as unknown as typeof fetch,
      }),
    });
    agent.onClose(conn, 1000, "bye", true);
    await vi.waitFor(() => expect(bodies.join()).toContain('"name":"call"'));
    expect(bodies.join()).toContain("test-session");
  });

  it("reports an initialization error frame when a cascaded agent has no brain", async () => {
    const agent = voiceAgent(CASCADE);
    const conn = fakeConnection();
    agent.onConnect(conn, ctx());
    await vi.waitFor(() => expect(String(frameOf(conn, "error")?.["message"])).toMatch(/reasoner/));
    expect(frameOf(conn, "ready")).toBeUndefined();
  });

  it("gives each connection a distinct session id when no ?sessionId= is supplied", async () => {
    const agent = voiceAgent(CASCADE_WITH_BRAIN);
    const a = fakeConnection("a");
    const b = fakeConnection("b");
    agent.onConnect(a, ctx(""));
    agent.onConnect(b, ctx(""));

    const sidA = (await readyFrame(a))["sessionId"];
    const sidB = (await readyFrame(b))["sessionId"];
    expect(sidA).not.toBe(sidB);
    expect(sidA).not.toBe("inst-1");
    expect(sidB).not.toBe("inst-1");
  });

  it.each([
    {
      transport: "twilio" as const,
      protocol: "Media Streams — a μ-law media frame",
      contextId: "twilio-CA1",
      opening: [
        { event: "connected", protocol: "Call", version: "1.0.0" },
        {
          event: "start",
          streamSid: "MZ1",
          start: {
            streamSid: "MZ1",
            callSid: "CA1",
            mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
          },
        },
      ],
      media: { event: "media", streamSid: "MZ1" },
    },
    {
      transport: "telnyx" as const,
      protocol: "Media Streaming — a PCMU media frame",
      contextId: "telnyx-v3:cc1",
      opening: [
        { event: "connected", version: "1.0.0" },
        {
          event: "start",
          stream_id: "stream-1",
          start: {
            stream_id: "stream-1",
            call_control_id: "v3:cc1",
            media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 },
          },
        },
      ],
      media: { event: "media", stream_id: "stream-1" },
    },
  ])('transport:"$transport" speaks $protocol reaches the engine', async ({ transport, contextId, opening, media }) => {
    const captured: UserAudioReceivedPacket[] = [];
    const capturingStt: VoicePlugin = {
      ...stubPlugin(),
      initialize: async (bus) => {
        bus.on<UserAudioReceivedPacket>("user.audio_received", (pkt) => {
          captured.push(pkt);
        });
      },
    };
    const agent = voiceAgent({ ...CASCADE_WITH_BRAIN, transport, stt: () => ({ plugin: capturingStt, config: {} }) });
    const conn = fakeConnection();
    agent.onConnect(conn, ctx());

    const tone = Int16Array.from({ length: 160 }, (_, i) => Math.round(8000 * Math.sin(i / 4)));
    const payload = Buffer.from(encodePcm16ToMuLaw(tone)).toString("base64");
    for (const frame of [...opening, { ...media, media: { payload } }]) agent.onMessage(conn, JSON.stringify(frame));

    await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0));
    expect(captured[0]!.audio.byteLength).toBeGreaterThan(0);
    expect(captured[0]!.contextId).toBe(contextId);
    expect(frameOf(conn, "error")).toBeUndefined();
  });

  it.each([
    ["twilio", false],
    ["telnyx", false],
    ["edge", true],
    [undefined, true],
  ] as const)("transport %s sends Agents SDK control messages: %s", (transport, sends) => {
    const agent = voiceAgent({ ...CASCADE_WITH_BRAIN, ...(transport ? { transport } : {}) });
    expect(agent.shouldSendProtocolMessages(fakeConnection(), ctx())).toBe(sends);
  });

  it("keeps a base agent's own refusal to send control messages", () => {
    class QuietAgent extends FakeAgentBase {
      override shouldSendProtocolMessages(): boolean {
        return false;
      }
    }
    expect(voiceAgent(CASCADE_WITH_BRAIN, QuietAgent).shouldSendProtocolMessages(fakeConnection(), ctx())).toBe(false);
  });

  it.each([
    {
      transport: "twilio" as const,
      start: {
        event: "start",
        streamSid: "MZ1",
        start: { callSid: "CA1", mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
      },
      control: (fetch: typeof globalThis.fetch): Partial<Options> => ({
        twilio: (env, { sessionId }) => ({
          restCredentials: { accountSid: String(env["ACCOUNT_SID"]), authToken: `token-${sessionId}` },
          restFetch: fetch,
          transferRedirectUrl: "https://example.com/transfer",
        }),
      }),
      url: "https://api.twilio.com/2010-04-01/Accounts/AC1/Calls/CA1.json",
      authorization: `Basic ${btoa("AC1:token-test-session")}`,
      bodies: ["SendDigits=12", "Url=https%3A%2F%2Fexample.com%2Ftransfer"],
    },
    {
      transport: "telnyx" as const,
      start: {
        event: "start",
        stream_id: "s1",
        start: { call_control_id: "cc1", media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 } },
      },
      control: (fetch: typeof globalThis.fetch): Partial<Options> => ({
        telnyx: (env, { sessionId }) => ({
          callControlCredentials: { apiKey: `${String(env["ACCOUNT_SID"])}-${sessionId}` },
          callControlFetch: fetch,
        }),
      }),
      url: "https://api.telnyx.com/v2/calls/cc1/actions/",
      authorization: "Bearer AC1-test-session",
      bodies: ['"digits":"12"', '"to":"+15551234567"'],
    },
  ])("sends DTMF and transfers through $transport with the credentials from env", async ({ transport, start, control, url, authorization, bodies }) => {
    const requests: Array<{ url: string; authorization: string; body: string }> = [];
    const fetch = (async (input: string, init: RequestInit) => {
      requests.push({
        url: input,
        authorization: new Headers(init.headers).get("authorization") ?? "",
        body: String(init.body),
      });
      return new Response(null, { status: 200 });
    }) as typeof globalThis.fetch;
    let bus: PipelineBus | undefined;
    const stt: VoicePlugin = { ...stubPlugin(), initialize: async (sessionBus) => void (bus = sessionBus) };
    const agent = voiceAgent({
      ...CASCADE_WITH_BRAIN,
      transport,
      stt: () => ({ plugin: stt, config: {} }),
      ...control(fetch),
    });
    agent.env["ACCOUNT_SID"] = "AC1";
    const conn = fakeConnection();
    agent.onConnect(conn, ctx());
    agent.onMessage(conn, JSON.stringify({ event: "connected", version: "1.0.0" }));
    agent.onMessage(conn, JSON.stringify(start));
    await vi.waitFor(() => expect(bus).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 20));

    bus!.push(Route.Main, dtmfSend("call", 1, "12"));
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    bus!.push(Route.Main, callTransfer("call", 2, "cold", "+15551234567"));
    await vi.waitFor(() => expect(requests).toHaveLength(2));

    requests.forEach((request, i) => {
      expect(request.url.startsWith(url)).toBe(true);
      expect(request.authorization).toBe(authorization);
      expect(request.body).toContain(bodies[i]);
    });
  });

  it("fires onToolCallStart with the tool + the live connection when the delegate tool is invoked", async () => {
    const calls: ToolCallStartContext[] = [];
    const { front, conn } = await openRealtime({ onToolCallStart: (c) => void calls.push(c) });
    front.consult("fees");

    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls[0]).toMatchObject({ toolName: "consult_knowledge", sessionId: "test-session" });
    expect(calls[0]!.args).toEqual({ query: "fees" });
    expect(calls[0]!.connection).toBe(conn);
  });

  it("G2/WBS-1: fires onDelegateQuery/onDelegateResult around the reasoner run (SLIIT log-wrapper replacement)", async () => {
    const queries: DelegateQueryContext[] = [];
    const results: DelegateResultContext[] = [];
    const { front, conn } = await openRealtime({
      reasoner: () => recordingReasoner("March 31.", []),
      onDelegateQuery: (c) => void queries.push(c),
      onDelegateResult: (c) => void results.push(c),
    });
    front.consult("exam deadline");

    await vi.waitFor(() => expect(results.length).toBeGreaterThan(0));
    const delegation = {
      query: "exam deadline",
      toolId: "t1",
      toolName: "consult_knowledge",
      sessionId: "test-session",
    };
    expect(queries[0]).toMatchObject(delegation);
    expect(queries[0]!.connection).toBe(conn);
    expect(results[0]).toMatchObject({ ...delegation, answer: "March 31.", grounded: false });
    expect(results[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(results[0]!.connection).toBe(conn);
  });

  it("routes post-result messages through the originating connection and resolved session", async () => {
    const fronts = new Map<string, FakeFront>();
    const results: DelegateResultContext[] = [];
    const agent = voiceAgent({
      realtime: (_env, { sessionId }) => {
        const front = new FakeFront();
        fronts.set(sessionId, front);
        return front;
      },
      delegateToolName: "consult_knowledge",
      reasoner: () => answering("Answer"),
      sessionId: (request) => `resolved-${new URL(request.url).searchParams.get("sessionId") ?? "missing"}`,
      onDelegateResult: (result) => {
        results.push(result);
        const { sessionId, answer } = result;
        result.connection.send(JSON.stringify({ type: "app.delegate_result", sessionId, answer }));
      },
    });
    const calls = ["a", "b"].map((id) => ({
      id,
      conn: fakeConnection(`connection-${id}`),
      sessionId: `resolved-wire-${id}`,
    }));
    for (const { id, conn } of calls) agent.onConnect(conn, ctx(`?sessionId=wire-${id}`));
    for (const { conn, sessionId } of calls) expect((await readyFrame(conn))["sessionId"]).toBe(sessionId);

    for (const { id, sessionId } of calls) fronts.get(sessionId)!.consult(id, `tool-${id}`);

    await vi.waitFor(() => expect(results).toHaveLength(2));
    expect(results.map((result) => ({ sessionId: result.sessionId, connection: result.connection.id }))).toEqual([
      { sessionId: "resolved-wire-a", connection: "connection-a" },
      { sessionId: "resolved-wire-b", connection: "connection-b" },
    ]);
    for (const { conn, sessionId } of calls) {
      expect(jsonFrames(conn)).toContainEqual({ type: "app.delegate_result", sessionId, answer: "Answer" });
    }
  });

  it("G2/WBS-1: throwing onDelegateQuery/onDelegateResult never break the call", async () => {
    const answered: string[] = [];
    const call = await openRealtime({
      reasoner: () => answering("ok"),
      onDelegateQuery: () => {
        throw new Error("query hook blew up");
      },
      onDelegateResult: (c) => {
        answered.push(c.answer);
        throw new Error("result hook blew up");
      },
    });
    call.front.consult("x");

    await vi.waitFor(() => expect(answered.length).toBeGreaterThan(0));
    call.expectAlive();
  });

  it("a throwing onToolCallStart never breaks the call", async () => {
    const onToolCallStart = vi.fn(() => {
      throw new Error("app hook blew up");
    });
    const call = await openRealtime({ onToolCallStart });
    expect(() => call.front.consult("x")).not.toThrow();
    await vi.waitFor(() => expect(onToolCallStart).toHaveBeenCalled());
    call.expectAlive();
  });

  it("G1/WBS-2: realtime pipeline wraps the delegate answer in the envelope (default) with the configured render directive", async () => {
    const { front } = await openRealtime({
      renderDirective: "translate_faithfully",
      reasoner: () => answering("The fee is 5000 rupees."),
    });
    front.consult("fees");

    await vi.waitFor(() => expect(front.injected.length).toBeGreaterThan(0));
    expect(JSON.parse(front.injected[0]!.text)).toEqual({
      response_text: "The fee is 5000 rupees.",
      require_repeat_verbatim: true,
      render: "translate_faithfully",
    });
  });

  it("G4/WBS-4: realtime transcript, committed user-then-assistant, survives a simulated eviction — the next instance resumes with prior context", async () => {
    const host = durableHost();
    const capturedMessages: Array<readonly unknown[]> = [];
    const options: Options = { realtime: host.realtime, reasoner: () => recordingReasoner("ok", capturedMessages) };

    const first = await host.open(options);
    host.fronts[0]!.speakTurn("What are the fees?", "Fees are 5000 rupees.");
    await vi.waitFor(() => expect(host.db.history("test-session")).toHaveLength(2));
    first.agent.onClose(first.conn, 1000, "evicted", true);

    await host.open(options);
    const priorContext = [
      { role: "user", content: "What are the fees?" },
      { role: "assistant", content: "Fees are 5000 rupees." },
    ];
    expect(host.seenResume[1]?.history()).toEqual(priorContext);

    host.fronts[1]!.consult("deadlines?");
    await vi.waitFor(() => expect(capturedMessages.length).toBeGreaterThan(0));
    expect(capturedMessages[0]).toEqual(priorContext);
  });

  it("G4/WBS-4: persists the latest native resume handle and exposes it on the next instance (Gemini passthrough, no replay)", async () => {
    const host = durableHost();
    const options: Options = { realtime: host.realtime, reasoner: () => reasonerOf() };

    const first = await host.open(options);
    expect(host.seenResume[0]?.providerHandle).toBeUndefined();
    host.fronts[0]!.emit({ type: "resumption_handle", handle: "handle-1" });
    host.fronts[0]!.emit({ type: "resumption_handle", handle: "handle-2" });
    await vi.waitFor(() => expect(host.db.handle("test-session")).toBe("handle-2"));
    first.agent.onClose(first.conn, 1000, "evicted", true);

    await host.open(options);
    expect(host.seenResume[1]?.providerHandle).toBe("handle-2");
  });

  it("G4/WBS-4: cascaded pipeline re-seeds the ReasoningBridge from durable history after eviction", async () => {
    const host = durableHost();
    const capturedMessages: Array<readonly unknown[]> = [];
    const ask = async (answer: string, text: string, contextId: string) => {
      const call = await host.open({ ...CASCADE, reasoner: () => recordingReasoner(answer, capturedMessages) });
      call.agent.onMessage(call.conn, JSON.stringify({ type: "text", text, contextId }));
      return call;
    };

    const first = await ask("Answer one.", "First question", "turn-1");
    await vi.waitFor(() => expect(host.db.history("test-session")).toHaveLength(2));
    first.agent.onClose(first.conn, 1000, "evicted", true);

    await ask("Answer two.", "Second question", "turn-2");
    await vi.waitFor(() => expect(host.db.history("test-session")).toHaveLength(4));
    expect(capturedMessages[1]).toEqual([
      { role: "user", content: "First question" },
      { role: "assistant", content: "Answer one." },
    ]);
    expect(host.db.saved.filter((content) => content === "First question")).toHaveLength(1);
  });

  it.each([
    ["with durable history", {}],
    ["when durableHistory: false", { durableHistory: false }],
  ])("fires onTurn once with consulted: false for a turn the front answers with no delegate call, %s", async (_name, options) => {
    const turns: TurnContext[] = [];
    const { front } = await openRealtime({ ...options, onTurn: (c) => void turns.push(c) });
    front.speakTurn("What time is it?", "It's 5pm.");

    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]).toMatchObject({
      sessionId: "test-session",
      userText: "What time is it?",
      assistantText: "It's 5pm.",
      consulted: false,
    });
    expect(typeof turns[0]!.turnId).toBe("string");
    expect(typeof turns[0]!.ts).toBe("number");
  });

  it("fires onDelegateResult, then onTurn once with consulted: true, for a turn with a delegate call", async () => {
    const order: string[] = [];
    const turns: TurnContext[] = [];
    const results: DelegateResultContext[] = [];
    const { front } = await openRealtime({
      reasoner: () => answering("5000 rupees."),
      onDelegateResult: (c) => {
        order.push("delegate_result");
        results.push(c);
      },
      onTurn: (c) => {
        order.push(`onTurn:${c.consulted}`);
        turns.push(c);
      },
    });
    front.consult("fees");
    await vi.waitFor(() => expect(results).toHaveLength(1));
    front.finishTurn("What are the fees?", "5000 rupees.");

    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(order).toEqual(["delegate_result", "onTurn:true"]);
    expect(turns[0]).toMatchObject({
      sessionId: "test-session",
      userText: "What are the fees?",
      assistantText: "5000 rupees.",
      consulted: true,
    });
    expect(turns[0]!.turnId).toBe(results[0]!.turnId);
  });

  it("keeps consulted: true when the turn commits before delegate_result arrives (NON_BLOCKING)", async () => {
    const turns: TurnContext[] = [];
    const results: DelegateResultContext[] = [];
    let releaseReasoner: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseReasoner = resolve;
    });
    const { front } = await openRealtime({
      reasoner: () => ({
        stream: async function* () {
          await gate;
          yield { type: "finish", reason: "stop", text: "5000 rupees." };
        },
      }),
      onDelegateResult: (c) => void results.push(c),
      onTurn: (c) => void turns.push(c),
    });
    front.consult("fees");
    front.finishTurn("What are the fees?", "One moment.");

    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(results).toHaveLength(0);
    expect(turns[0]).toMatchObject({ consulted: true });

    releaseReasoner();
    await vi.waitFor(() => expect(results).toHaveLength(1));
  });

  it("a throwing onTurn, and one that rejects, neither break the call nor suppress the next turn's onTurn", async () => {
    const heard: Array<string | undefined> = [];
    const call = await openRealtime({
      onTurn: (c) => {
        heard.push(c.userText);
        if (heard.length === 1) throw new Error("onTurn hook blew up synchronously");
        if (heard.length === 2) return Promise.reject(new Error("onTurn hook rejected"));
        return undefined;
      },
    });
    const questions = ["Turn one?", "Turn two?", "Turn three?"];
    for (const [index, question] of questions.entries()) {
      expect(() => call.front.speakTurn(question, "Answer.")).not.toThrow();
      await vi.waitFor(() => expect(heard).toHaveLength(index + 1));
    }

    expect(heard).toEqual(questions);
    call.expectAlive();
  });

  it("createConsultedTurnTracker bounds recorded turn ids at cap — the oldest is evicted, not O(N)", () => {
    const CAP = 64;
    const tracker = createConsultedTurnTracker(CAP);
    for (let i = 0; i <= CAP; i++) tracker.record(`turn-${i}`);

    expect(tracker.consume("turn-0")).toBe(false);
    expect(tracker.consume("turn-0")).toBe(false);
    expect(tracker.consume(`turn-${CAP}`)).toBe(true);
    expect(tracker.consume(`turn-${CAP}`)).toBe(false);
  });

  it("forceEndVoice closes the connection", () => {
    const agent = voiceAgent(CASCADE_WITH_BRAIN);
    const conn = fakeConnection();
    agent.onConnect(conn, ctx());
    agent.forceEndVoice(conn);
    expect(conn.readyState).toBe(3);
  });
});

describe("observeRealtimeTurns", () => {
  const PENDING_CAP = 64;

  function exchangeDriver(bus: PipelineBusImpl) {
    return {
      commit: (exchange: string, text: string) =>
        bus.push(
          Route.Main,
          userTurnCommitted(`user-${exchange}`, 1, asTurnId(`turn-${exchange}`), asExchangeId(exchange), text),
        ),
      complete: (id: string, exchange: string, text: string) =>
        bus.push(Route.Main, assistantResponseCompleted(id, 2, asResponseId(id), asExchangeId(exchange), text)),
      interrupt: (id: string, exchange: string) =>
        bus.push(Route.Main, assistantResponseInterrupted(id, 2, asResponseId(id), asExchangeId(exchange), 300)),
    };
  }

  interface ExchangeCase {
    readonly name: string;
    readonly drive: (t: ReturnType<typeof exchangeDriver>) => void;
    readonly heardText?: (contextId: string) => string | undefined;
    readonly expected: RealtimeTurn[];
  }

  const CASES: ExchangeCase[] = [
    {
      name: "pairs the committed user turn with the response that completes its exchange",
      drive: (t) => {
        t.commit("x1", "What are the fees?");
        t.complete("r1", "x1", "Fees are 5000 rupees.");
      },
      expected: [{ turnId: "r1", userText: "What are the fees?", assistantText: "Fees are 5000 rupees." }],
    },
    {
      name: "correlates by exchange, so interleaved exchanges never swap halves",
      drive: (t) => {
        t.commit("x1", "Question one?");
        t.commit("x2", "Question two?");
        t.complete("r2", "x2", "Answer two.");
        t.complete("r1", "x1", "Answer one.");
        t.complete("r3", "x3", "Greeting.");
      },
      expected: [
        { turnId: "r2", userText: "Question two?", assistantText: "Answer two." },
        { turnId: "r1", userText: "Question one?", assistantText: "Answer one." },
        { turnId: "r3", assistantText: "Greeting." },
      ],
    },
    {
      name: "reports the user text once when an exchange takes two responses",
      drive: (t) => {
        t.commit("x1", "What is the fee?");
        t.complete("r1", "x1", "");
        t.complete("r2", "x1", "Ten dollars.");
      },
      expected: [
        { turnId: "r1", userText: "What is the fee?" },
        { turnId: "r2", assistantText: "Ten dollars." },
      ],
    },
    {
      name: "reports an interrupted response with what the caller heard, and once only",
      drive: (t) => {
        t.commit("x1", "What are the fees?");
        t.interrupt("r1", "x1");
        t.complete("r2", "x2", "Done.");
        t.interrupt("r2", "x2");
        t.complete("r3", "x3", "Bye.");
      },
      heardText: (contextId) => (contextId === "r1" ? "Fees are" : undefined),
      expected: [
        { turnId: "r1", userText: "What are the fees?", assistantText: "Fees are" },
        { turnId: "r2", assistantText: "Done." },
        { turnId: "r3", assistantText: "Bye." },
      ],
    },
    {
      name: "bounds unanswered user turns, evicting the oldest first",
      drive: (t) => {
        for (let i = 0; i <= PENDING_CAP; i += 1) t.commit(`x${i}`, `Question ${i}?`);
        t.complete("oldest", "x0", "A.");
        t.complete("newest", `x${PENDING_CAP}`, "B.");
      },
      expected: [
        { turnId: "oldest", assistantText: "A." },
        { turnId: "newest", userText: `Question ${PENDING_CAP}?`, assistantText: "B." },
      ],
    },
  ];

  it.each(CASES)("$name", async ({ drive, heardText, expected }) => {
    const bus = new PipelineBusImpl();
    const turns: RealtimeTurn[] = [];
    observeRealtimeTurns(bus, (turn) => turns.push(turn), heardText);
    void bus.start();
    drive(exchangeDriver(bus));
    await vi.waitFor(() => expect(turns).toHaveLength(expected.length));
    expect(turns).toEqual(expected);
    bus.stop();
  });
});

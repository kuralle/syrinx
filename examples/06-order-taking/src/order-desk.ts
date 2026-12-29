import { KuralleAgent } from "@kuralle-agents/cf-agent";
import { hedgeModel } from "@kuralle-syrinx/aisdk";
import { withVoice, type WithVoiceOptions } from "@kuralle-syrinx/cf-agents";
import type { CallCounter } from "@kuralle-syrinx/cf-agents/call-counter";
import { callTransfer, injectMessage, Route, sessionDisconnect, type VoiceAgentSession } from "@kuralle-syrinx/core";
import { workersAi } from "@kuralle-syrinx/deepgram/workers-ai";
import { workersAiDecisions } from "@kuralle-syrinx/guardrails";
import { fromKuralleRuntime } from "@kuralle-syrinx/kuralle";
import { SileroVADPlugin } from "@kuralle-syrinx/silero-vad";
import { createAI } from "agents/models/ai-sdk";
import { SHOP } from "./menu.js";
import { speakToolReplies } from "./one-call.js";
import { describeLine, EMPTY_ORDER, spokenMoney, totalCents, type Line, type Order } from "./order.js";
import { orderTaker, type OrderBook } from "./order-taker.js";

export interface Env extends Record<string, unknown> {
  readonly AI: Ai;
  readonly OrderDesk: DurableObjectNamespace<OrderDesk>;
  readonly PhoneDesk: DurableObjectNamespace<PhoneDesk>;
  readonly CallCounter: DurableObjectNamespace<CallCounter>;
  readonly ACCESS_KEY: string;
  readonly ORDER_WEBHOOK_URL?: string;
  readonly ORDER_WEBHOOK_TOKEN?: string;
  readonly TWILIO_ACCOUNT_SID?: string;
  readonly TWILIO_AUTH_TOKEN?: string;
  readonly SHOP_PHONE?: string;
  readonly TRACES_URL?: string;
  readonly TRACES_AUTHORIZATION?: string;
}

interface PlacedOrder {
  readonly id: string;
  readonly number: string;
  readonly name: string;
  readonly phone: string;
  readonly lines: readonly Line[];
  readonly cents: number;
  readonly placedAt: string;
}

const LANGUAGE_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const VOICE_SAMPLE_RATE_HZ = 24_000;
const END_OF_TURN_CONFIDENCE = 0.7;
const AGREEMENT_THRESHOLD = 0.85;
const MOST_CALLS_AT_ONCE = 100;
const LONGEST_CALL_MS = 15 * 60_000;
const DELIVERY_TIMEOUT_MS = 10_000;
const LONGEST_DELIVERY_WAIT_S = 600;
const DELIVERY_ATTEMPTS = 50;
const OPENINGS = { change_order: ["Okay.", "Sure.", "Right."], check_out: ["Okay.", "All right."] };
const HARDEST_WORD = "basmati";

const CALLER_AGREES = {
  name: "caller_agrees",
  instructions:
    "A shop read an order back and asked if it should place it. Does the caller's reply tell the shop to go ahead with exactly this order? " +
    "A reply that changes, adds, asks, doubts or postpones something does not.",
};

class Desk extends KuralleAgent<Env> implements OrderBook {
  readonly #decide = workersAiDecisions({ ai: this.env.AI });
  #call: VoiceAgentSession | undefined;

  override async onStart(): Promise<void> {
    await super.onStart();
    this.sql`CREATE TABLE IF NOT EXISTS versions (id INTEGER PRIMARY KEY, turn TEXT, details TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, details TEXT, delivered INTEGER DEFAULT 0)`;
    this.sql`CREATE TABLE IF NOT EXISTS caller (phone TEXT)`;
  }

  override async onRequest(request: Request): Promise<Response> {
    if (new URL(request.url).pathname.endsWith("/order")) {
      const { lines, questions } = this.order();
      return Response.json({ lines, questions, items: lines.map(describeLine), total: spokenMoney(totalCents(lines)), placed: this.#placed() });
    }
    return super.onRequest(request);
  }

  protected override getAgents() {
    const gemma = createAI({ binding: this.env.AI, collectLog: false })(LANGUAGE_MODEL, {
      sessionAffinity: this.getDurableObjectId(),
      chatTemplateKwargs: { enable_thinking: false },
    });
    return [orderTaker({ model: speakToolReplies(hedgeModel(gemma, { afterMs: 1_000 }), OPENINGS), book: this })];
  }

  protected override getDefaultAgentId() {
    return "order-taker";
  }

  reasoner() {
    return fromKuralleRuntime(
      async () => {
        const runtime = await this.getRuntime();
        return {
          run: runtime.run.bind(runtime),
          getRunStore: runtime.getRunStore.bind(runtime),
          appendHistory: runtime.appendHistory.bind(runtime),
          correctTurn: (sessionId, turnId, correction) => {
            if (correction.withdrawInput) this.sql`DELETE FROM versions WHERE turn = ${turnId}`;
            return runtime.correctTurn(sessionId, turnId, correction);
          },
        };
      },
      { sessionId: this.getDurableObjectId() },
    );
  }

  order(): Order {
    const [latest] = this.sql<{ details: string }>`SELECT details FROM versions ORDER BY id DESC LIMIT 1`;
    return latest ? (JSON.parse(latest.details) as Order) : EMPTY_ORDER;
  }

  save(order: Order, turnId: string | undefined): void {
    this.sql`INSERT INTO versions (turn, details) VALUES (${turnId ?? null}, ${JSON.stringify(order)})`;
  }

  place(lines: readonly Line[], name: string): PlacedOrder {
    const order: PlacedOrder = {
      id: crypto.randomUUID(),
      number: String(Math.floor(1_000 + Math.random() * 9_000)),
      name,
      phone: this.#callerPhone(),
      lines,
      cents: totalCents(lines),
      placedAt: new Date().toISOString(),
    };
    this.sql`INSERT INTO orders (id, details) VALUES (${order.id}, ${JSON.stringify(order)})`;
    this.sql`DELETE FROM versions`;
    void this.schedule(0, "deliver", { id: order.id, attempt: 1 });
    return order;
  }

  async agreed(asked: string, reply: string): Promise<boolean> {
    try {
      const input = JSON.stringify({ shopSaid: asked, callerReplied: reply });
      const { caller_agrees = 0 } = await this.#decide({ input, questions: [CALLER_AGREES], signal: AbortSignal.timeout(2_000) });
      return caller_agrees >= AGREEMENT_THRESHOLD;
    } catch (error) {
      console.error("agreement check failed", error);
      return false;
    }
  }

  async deliver({ id, attempt }: { id: string; attempt: number }): Promise<void> {
    const [order] = this.sql<{ details: string }>`SELECT details FROM orders WHERE id = ${id} AND delivered = 0`;
    if (!order || !this.env.ORDER_WEBHOOK_URL) return;
    try {
      const response = await fetch(this.env.ORDER_WEBHOOK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": id,
          Authorization: `Bearer ${this.env.ORDER_WEBHOOK_TOKEN ?? ""}`,
        },
        body: order.details,
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`The order webhook answered ${String(response.status)}`);
      this.sql`UPDATE orders SET delivered = 1 WHERE id = ${id}`;
    } catch (error) {
      console.error("order not delivered", { id, attempt }, error);
      if (attempt < DELIVERY_ATTEMPTS) await this.schedule(Math.min(5 * 2 ** (attempt - 1), LONGEST_DELIVERY_WAIT_S), "deliver", { id, attempt: attempt + 1 });
    }
  }

  handOver(reason: string): string {
    const { SHOP_PHONE } = this.env;
    if (!this.#call || !this.#callerPhone() || !SHOP_PHONE) return "I can't put you through from here. Please call the shop during opening hours.";
    const order = this.order().lines.map(describeLine).join(", ") || "nothing yet";
    this.#call.bus.push(Route.Main, callTransfer(this.#call.currentContextId, Date.now(), "warm", SHOP_PHONE, `${reason} In the order: ${order}.`));
    return "Of course. I'll put you through, one moment.";
  }

  hangUp(): void {
    this.#call?.bus.push(Route.Critical, sessionDisconnect("", Date.now(), "caller_done", "Goodbye!"));
  }

  ringing(from: string): void {
    this.sql`DELETE FROM caller`;
    this.sql`INSERT INTO caller (phone) VALUES (${from})`;
  }

  answer(session: VoiceAgentSession): void {
    this.#call = session;
    void this.getRuntime();
    const greeting = this.order().lines.length > 0 ? `${SHOP.name} again. Shall we go on with your order?` : `${SHOP.name}, this is ${SHOP.agent}. What can I get you?`;
    const tooLong = setTimeout(
      () => session.bus.push(Route.Critical, sessionDisconnect("", Date.now(), "too_long", "I have to end this call now. Please call again.")),
      LONGEST_CALL_MS,
    );
    session.on("session_start", () => session.bus.push(Route.Main, injectMessage("greeting", Date.now(), greeting)));
    session.on("turn_latency", ({ ttfaMs, parts }) => console.log(JSON.stringify({ event: "reply started", ttfaMs, parts })));
    session.on("closed", () => {
      clearTimeout(tooLong);
      if (this.#call === session) this.#call = undefined;
    });
  }

  #callerPhone(): string {
    return this.sql<{ phone: string }>`SELECT phone FROM caller`[0]?.phone ?? "";
  }

  #placed(): readonly PlacedOrder[] {
    return this.sql<{ details: string }>`SELECT details FROM orders ORDER BY rowid`.map(({ details }) => JSON.parse(details) as PlacedOrder);
  }
}

export const callLimit = (env: Env) => ({ counter: env.CallCounter.getByName("all"), maxCalls: MOST_CALLS_AT_ONCE });

const voice = {
  callLimit,
  tracing: ({ TRACES_URL, TRACES_AUTHORIZATION = "" }) =>
    TRACES_URL ? { endpoint: TRACES_URL, headers: { Authorization: TRACES_AUTHORIZATION }, serviceName: SHOP.name } : undefined,
  onSession: (session, _call, agent) => agent.answer(session),
  reasoner: (_env, _call, agent) => agent.reasoner(),
  stt: (env) => workersAi(env.AI).flux({ keyterm: HARDEST_WORD, eot_threshold: END_OF_TURN_CONFIDENCE, speech_started_events: false }),
  vad: () => ({ plugin: new SileroVADPlugin() }),
  endpointingOwner: "provider_stt",
  tts: (env) => workersAi(env.AI).aura({ sample_rate: VOICE_SAMPLE_RATE_HZ }),
  idleTimeout: {
    durationMs: 12_000,
    maxConsecutive: 3,
    escalationMessages: ["Are you still there?", "I'll end the call now. Call again any time."],
    disconnectAfterMax: true,
  },
  errorFallbackText: "Sorry, I missed that. Could you say it again?",
  repeatRequestText: "Sorry, I didn't catch that. Could you say it again?",
  errorGoodbyeText: "Sorry, something is wrong on our side. Please call again in a minute.",
} satisfies WithVoiceOptions<Env, Desk>;

export class OrderDesk extends withVoice<Env, typeof Desk>(Desk, {
  ...voice,
  isVoiceConnection: (request) => new URL(request.url).searchParams.has("voice"),
  outputSampleRateHz: VOICE_SAMPLE_RATE_HZ,
}) {}

export class PhoneDesk extends withVoice<Env, typeof Desk>(Desk, {
  ...voice,
  transport: "twilio",
  twilio: ({ TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN }) =>
    TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN ? { restCredentials: { accountSid: TWILIO_ACCOUNT_SID, authToken: TWILIO_AUTH_TOKEN } } : {},
}) {}

import { CALLERS, type Caller } from "./cases.js";

interface OrderView {
  readonly placed: readonly { readonly lines: readonly { readonly product: string; readonly choice: string; readonly quantity: number }[] }[];
}

interface Result {
  readonly caller: Caller;
  readonly isExact: boolean;
  readonly isWronglyPlaced: boolean;
  readonly got: readonly string[];
  readonly talk: readonly string[];
  readonly turnsMs: readonly number[];
}

const { SHOP_URL = "http://localhost:8787", ACCESS_KEY = "", REPEAT = "1", AT_ONCE = "6", ONLY = "" } = process.env;
const MOST_CLOSING_TURNS = 5;
const run = crypto.randomUUID().slice(0, 8);

const address = (customer: string, path: string) => `${SHOP_URL}/agents/order-desk/${customer}/${path}?key=${encodeURIComponent(ACCESS_KEY)}`;

const written = (lines: OrderView["placed"][number]["lines"]) => lines.map(({ product, choice, quantity }) => `${String(quantity)} ${product} (${choice})`).sort();

function answerTo(reply: string, wants: Caller["wants"]): string | undefined {
  const questions = reply.toLowerCase().split(/(?<=[.!?])\s/).filter((sentence) => sentence.endsWith("?")).join(" ");
  if (questions.includes("place")) return undefined;
  return wants.find((want) => questions.includes((want.split(" ")[1] ?? "").replaceAll("-", " ")));
}

async function call(caller: Caller, attempt: number): Promise<Result> {
  const customer = `eval-${run}-${caller.name.replaceAll(" ", "-")}-${String(attempt)}`;
  const talk: string[] = [];
  const turnsMs: number[] = [];
  const say = async (message: string): Promise<string> => {
    const started = performance.now();
    const reply = await fetch(address(customer, "chat"), { method: "POST", body: JSON.stringify({ message }) });
    const { response, error } = (await reply.json()) as { response: string; error?: string };
    turnsMs.push(performance.now() - started);
    talk.push(`  caller: ${message}`, `  shop:   ${response}${error ? ` [${error}]` : ""}`);
    return response;
  };
  const order = async () => (await (await fetch(address(customer, "order"))).json()) as OrderView;

  let reply = "";
  for (const message of caller.says) reply = await say(message);
  let view = await order();
  for (let turn = 0; caller.places && view.placed.length === 0 && turn < MOST_CLOSING_TURNS; turn += 1) {
    reply = await say(answerTo(reply, caller.wants) ?? "Yes, that's right, please place it.");
    view = await order();
  }
  const got = view.placed.flatMap(({ lines }) => written(lines));
  const isExact = view.placed.length === (caller.places ? 1 : 0) && JSON.stringify(got) === JSON.stringify([...caller.wants].sort());
  return { caller, isExact, isWronglyPlaced: view.placed.length > 0 && !isExact, got, talk, turnsMs };
}

async function inParallel<T>(tasks: readonly (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (let index = next++; index < tasks.length; index = next++) results[index] = await (tasks[index] as () => Promise<T>)();
    }),
  );
  return results;
}

const chosen = CALLERS.filter(({ name }) => name.includes(ONLY));
const calls = Array.from({ length: Number(REPEAT) }, (_, attempt) => chosen.map((caller) => () => call(caller, attempt))).flat();
const results = await inParallel(calls, Number(AT_ONCE));

for (const { caller, got, talk } of results.filter(({ isExact }) => !isExact)) {
  console.log([`\nWRONG: ${caller.name}`, ...talk, `  wanted: ${caller.wants.join(", ") || "nothing"}`, `  got:    ${got.join(", ") || "nothing"}`].join("\n"));
}
const turns = results.flatMap(({ turnsMs }) => turnsMs).sort((a, b) => a - b);
const at = (share: number) => `${String(Math.round(turns[Math.min(turns.length - 1, Math.floor(turns.length * share))] ?? 0))} ms`;
const exact = results.filter(({ isExact }) => isExact).length;
const wrong = results.filter(({ isWronglyPlaced }) => isWronglyPlaced).length;
console.log(`
${String(exact)} of ${String(results.length)} calls ended with exactly the right order.
${String(wrong)} wrong orders were placed.
A written reply took ${at(0.5)} (median) and ${at(0.95)} (slowest 5%).`);
process.exitCode = exact === results.length ? 0 : 1;

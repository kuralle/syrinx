import { CHECKOUT_RULES, MENU, OFFERS, ORDER_RULES } from "./menu.js";

export interface Product {
  readonly id: string;
  readonly name: string;
  readonly alsoCalled?: string;
  readonly choices: Readonly<Record<string, number>>;
  readonly weighed?: { readonly stepKg: number; readonly leastKg: number };
  readonly most?: number;
  readonly soldOut?: string;
}

export interface Line {
  readonly product: string;
  readonly choice: string;
  readonly quantity: number;
}

export type Rule = (lines: readonly Line[], cents: number) => string | undefined;

export const UNITS = ["item", "kg", "g", "lb"] as const;

export interface Change {
  readonly product: string;
  readonly options: readonly string[];
  readonly quantity: number;
  readonly unit?: (typeof UNITS)[number] | null | undefined;
  readonly replaces?: boolean | null | undefined;
}

export interface Question {
  readonly product: string;
  readonly ask: string;
}

export interface Order {
  readonly lines: readonly Line[];
  readonly questions: readonly Question[];
}

export const EMPTY_ORDER: Order = { lines: [], questions: [] };

type Outcome = { readonly lines: readonly Line[]; readonly done: string } | { readonly ask: string } | { readonly refuse: string };

const KG_PER_UNIT = { kg: 1, g: 0.001, lb: 0.45359237 } as const;
const MOST_OF_ONE_LINE = 50;

const PRODUCTS = new Map(MENU.map((product) => [product.id, product]));

export function changeOrder(order: Order, changes: readonly Change[]): { readonly order: Order; readonly say: string; readonly ask: string } {
  let { lines, questions } = order;
  const done: string[] = [];
  const problems: string[] = [];
  for (const change of changes) {
    const outcome = checked(applyChange(lines, change));
    questions = questions.filter(({ product }) => product !== change.product);
    if ("lines" in outcome) {
      lines = outcome.lines;
      done.push(outcome.done);
    }
    else if ("refuse" in outcome) problems.push(outcome.refuse);
    else {
      problems.push(outcome.ask);
      questions = [...questions, { product: change.product, ask: outcome.ask }];
    }
  }
  const said = [...(done.length > 0 ? [sentence(done.join(", and "))] : []), ...problems];
  return { order: { lines, questions }, say: said.join(" "), ask: problems.length > 0 ? "" : (questions[0]?.ask ?? "Anything else?") };
}

function checked(outcome: Outcome): Outcome {
  const problem = "lines" in outcome ? firstProblem(ORDER_RULES, outcome.lines) : undefined;
  return problem ? { refuse: problem } : outcome;
}

function firstProblem(rules: readonly Rule[], lines: readonly Line[]): string | undefined {
  const cents = totalCents(lines);
  for (const rule of rules) {
    const problem = rule(lines, cents);
    if (problem) return problem;
  }
  return undefined;
}

function applyChange(lines: readonly Line[], change: Change): Outcome {
  const product = PRODUCTS.get(change.product);
  if (!product) return { refuse: "Sorry, we don't sell that." };
  const { id, name, soldOut } = product;
  const ordered = lines.filter((line) => line.product === id).map((line) => line.choice);
  const wanted = findChoices(Object.keys(product.choices), change.options);
  if (change.quantity <= 0) {
    const removable = wanted.filter((choice) => ordered.includes(choice));
    if (removable.length > 1) return { ask: `Which ${name} should I take off?` };
    const left = lines.filter((line) => !isSame(line, id, removable[0]));
    const others = left.filter((line) => line.product === id).map(describeLine);
    return { lines: left, done: others.join(", and ") || `no ${name}` };
  }
  if (soldOut) return { refuse: `Sorry, ${name} ${isPlural(name) ? "are" : "is"} sold out. ${soldOut}` };
  const chosen = wanted.length === 1 ? wanted[0] : change.options.length === 0 && ordered.length === 1 ? ordered[0] : undefined;
  if (chosen === undefined) return { ask: askForChoice(product, wanted) };
  const quantity = quantityOf(product, change);
  if (typeof quantity !== "number") return quantity;
  const line = { product: id, choice: chosen, quantity };
  const kept = change.replaces ? lines.filter((other) => other.product !== id || other.choice === chosen) : lines;
  const isThere = kept.some((other) => isSame(other, id, chosen));
  return { lines: isThere ? kept.map((other) => (isSame(other, id, chosen) ? line : other)) : [...kept, line], done: describeLine(line) };
}

const isSame = (line: Line, product: string, choice: string | undefined) => line.product === product && line.choice === choice;

function findChoices(available: readonly string[], options: readonly string[]): readonly string[] {
  const asked = words(options.join(" "));
  const scored = available.map((choice) => {
    const known = parts(choice).filter((part) => [...words(part)].every((word) => asked.has(word))).length;
    return { choice, known, isComplete: known === parts(choice).length };
  });
  const most = Math.max(0, ...scored.map(({ known }) => known));
  const best = scored.filter(({ known }) => known === most);
  const complete = most > 0 ? best.filter(({ isComplete }) => isComplete) : [];
  return (complete.length > 0 ? complete : best).map(({ choice }) => choice);
}

function askForChoice(product: Product, choices: readonly string[]): string {
  const first = choices.map((choice) => parts(choice));
  const position = first[0]?.findIndex((part, index) => first.some((other) => other[index] !== part)) ?? 0;
  const options = [...new Set(first.map((choice) => choice[position] ?? choice.join(", ")))];
  return `Which ${product.name} would you like, ${orList(options)}?`;
}

function quantityOf(product: Product, { quantity, unit }: Change): number | { ask: string } | { refuse: string } {
  const { weighed, name, most = MOST_OF_ONE_LINE } = product;
  if (!weighed) {
    if (unit === "g" || unit === "lb" || !Number.isInteger(quantity)) return { ask: `How many ${name} would you like?` };
    return quantity > most ? { refuse: `We can sell at most ${String(most)} of the ${name} in one order.` } : quantity;
  }
  if (!unit || unit === "item") return { ask: `We sell ${name} by weight. How many kilos would you like?` };
  const kilos = quantity * KG_PER_UNIT[unit];
  const rounded = Number((Math.round(kilos / weighed.stepKg) * weighed.stepKg).toFixed(3));
  if (rounded < weighed.leastKg) return { ask: `The smallest amount of ${name} is ${spokenKilos(weighed.leastKg)}. Is that all right?` };
  if (rounded > most) return { refuse: `We can sell at most ${spokenKilos(most)} of ${name} in one order.` };
  if (Math.abs(rounded - kilos) > 0.001) return { ask: `We weigh ${name} in steps of ${spokenKilos(weighed.stepKg)}. Is ${spokenKilos(rounded)} all right?` };
  return rounded;
}

export function totalCents(lines: readonly Line[]): number {
  const full = lines.reduce((sum, line) => sum + Math.round((PRODUCTS.get(line.product)?.choices[line.choice] ?? 0) * line.quantity), 0);
  const saved = OFFERS.reduce((sum, { products, choice, buy, payFor }) => {
    const prices = lines
      .filter((line) => line.choice === choice && products.some((product) => product === line.product))
      .flatMap((line) => Array.from({ length: line.quantity }, () => PRODUCTS.get(line.product)?.choices[choice] ?? 0))
      .sort((a, b) => a - b);
    const free = Math.floor(prices.length / buy) * (buy - payFor);
    return sum + prices.slice(0, free).reduce((cents, price) => cents + price, 0);
  }, 0);
  return full - saved;
}

export function checkoutProblem({ lines, questions }: Order): string | undefined {
  if (questions[0]) return `One thing first. ${questions[0].ask}`;
  if (lines.length === 0) return "There is nothing in your order yet. What would you like?";
  const problem = firstProblem(CHECKOUT_RULES, lines);
  return problem && `${problem} What else can I add?`;
}

export function readBack(lines: readonly Line[], name: string): { readonly items: readonly string[]; readonly question: string } {
  return {
    items: lines.map((line) => sentence(describeLine(line))),
    question: `That is ${spokenMoney(totalCents(lines))} for ${name}. Shall I place the order?`,
  };
}

export function describeLine({ product, choice, quantity }: Line): string {
  const { name = product, weighed } = PRODUCTS.get(product) ?? {};
  if (weighed) return `${spokenKilos(quantity)} of ${name}`;
  return `${quantity === 1 && isPlural(name) ? "" : `${String(quantity)} `}${name}, ${choice}`;
}

export function menuText(): string {
  return MENU.map(({ id, name, alsoCalled, choices, weighed, soldOut }) => {
    const all = Object.entries(choices);
    const prices = all.map(([choice, cents]) => (weighed ? `${spokenMoney(cents)} per kilo` : `${choice} ${spokenMoney(cents)}`)).join("; ");
    const options = [...new Set(all.flatMap(([choice]) => parts(choice)))].map((option) => `"${option}"`).join(", ");
    return `${id}: ${name}${alsoCalled ? `, also called ${alsoCalled}` : ""}. ${all.length > 1 ? `Options: ${options}. ` : ""}${prices}${soldOut ? ". SOLD OUT" : ""}`;
  }).join("\n");
}

export function spokenMoney(cents: number): string {
  const dollars = Math.floor(cents / 100);
  const rest = cents % 100;
  if (dollars === 0) return `${String(rest)} cents`;
  return `${String(dollars)} ${dollars === 1 ? "dollar" : "dollars"}${rest > 0 ? ` ${String(rest)}` : ""}`;
}

function spokenKilos(kilos: number): string {
  if (kilos === 0.25) return "a quarter kilo";
  if (kilos === 0.5) return "half a kilo";
  return `${String(kilos)} ${kilos === 1 ? "kilo" : "kilos"}`;
}

const parts = (choice: string) => choice.toLowerCase().split(",").map((part) => part.trim());
const words = (text: string) => new Set(text.toLowerCase().split(/[\s,]+/).filter(Boolean).map((word) => (word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word)));
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
const isPlural = (name: string) => name.endsWith("s");

function orList(options: readonly string[]): string {
  return options.length < 2 ? options.join("") : `${options.slice(0, -1).join(", ")} or ${options.at(-1) ?? ""}`;
}

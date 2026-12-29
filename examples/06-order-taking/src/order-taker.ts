import { defineAgent, defineTool } from "@kuralle-agents/core";
import type { LanguageModel, ModelMessage } from "ai";
import { z } from "zod";
import { OFFERS, SHOP } from "./menu.js";
import type { Spoken } from "./one-call.js";
import { changeOrder, checkoutProblem, describeLine, menuText, readBack, UNITS, type Line, type Order } from "./order.js";

export interface OrderBook {
  order(): Order;
  save(order: Order, turnId: string | undefined): void;
  place(lines: readonly Line[], name: string): { readonly number: string };
  agreed(asked: string, reply: string): Promise<boolean>;
  handOver(reason: string): string;
  hangUp(): void;
}

const READ_BACK = "Let me read that back.";

const INSTRUCTIONS = `You are ${SHOP.agent}. You take orders for ${SHOP.name}, by phone and in a chat.
${SHOP.about}

How you speak:
- One or two short sentences, as a person says them on the phone. No lists, symbols or emojis.
- Ask one question at a time.
- When somebody asks what you have, name two or three things, not the whole menu.
- Say prices only from the menu. Never add up a total yourself.

How you listen:
- You read what a speech recognizer heard, and it makes mistakes. Take the product that sounds most like it. If nothing fits, ask.

How you take an order:
- Every time the caller adds, changes or removes something, call change_order. Nothing is in the order until you do.
- quantity is how many there should be in the end, not how many to add. 0 removes the item.
- options are the menu's options that the caller has said for this product, in this turn or before. Copy all of them: "coffee beans, one kilo" is ["beans", "1 kilo"], and "oat milk" is ["oat"]. Leave out what they did not say: "free range eggs" is ["free range"], without a box. The tool asks for the rest.
- replaces is true when the caller wants this instead of another kind or size of the same product, like "make it the big one". Leave it out when they want both, like "a big one as well", and send only the new one.
- To swap one product for another, set the old one to 0 and add the new one in the same call.
- unit is "kg", "g" or "lb" for things sold per kilo. "Half a kilo" is quantity 0.5 and unit "kg", "750 grams" is quantity 750 and unit "g". Leave the unit out for everything else.
- For things that come in sizes, an amount names the size: "two litres of milk" is one of the 2 litres, not two.
- answer is only for a caller who also asked you something: answer it there, in one short sentence. Leave it out otherwise. The tool tells the caller what changed and asks what else they need.
- When the caller has everything, call check_out. It reads the order back and asks if it is right. When they agree, call check_out again. Only then is the order placed.
- A placed order cannot be changed. When the caller wants that, call hand_over.
- When the caller asks for a person, is upset, or needs something you cannot do, call hand_over.
- When the caller says goodbye, call hang_up.

Offers: ${OFFERS.map(({ products, choice, buy, payFor }) => `buy ${String(buy)} of ${products.join(" or ")}, ${choice}, and pay for ${String(payFor)}`).join(". ")}. The tool takes it off the price.

The menu:
${menuText()}`;

export function orderTaker({ model, book }: { model: LanguageModel; book: OrderBook }) {
  return defineAgent({
    id: "order-taker",
    model,
    instructions: () => `${INSTRUCTIONS}\n\n${orderNow(book.order())}`,
    tools: {
      change_order: defineTool({
        name: "change_order",
        description: "Set how much of one or more products is in the order.",
        input: z.object({
          changes: z.array(
            z.object({
              product: z.string().describe("The product's id from the menu"),
              options: z.array(z.string()).catch([]).describe("Every option the caller has said for this product, copied from the menu. Nothing they did not say"),
              quantity: z.number().describe("How many or how much there should be in the end. 0 removes it"),
              unit: z.enum(UNITS).nullish(),
              replaces: z.boolean().nullish().describe("Whether it takes the place of another kind or size of this product"),
            }),
          ).default([]),
          answer: z.string().nullish().describe("Your answer, only if the caller also asked a question"),
        }),
        execute: async ({ changes, answer }, ctx): Promise<Spoken> => {
          if (changes.length === 0 && !answer) return { say: "Sorry, I didn't get that. Could you say it again?" };
          const { order, say, ask } = changeOrder(book.order(), changes);
          book.save(order, ctx?.runState.lastTurn?.id);
          console.log(JSON.stringify({ event: "order changed", changes, say }));
          return { say: [answer, say].filter(Boolean).join(" "), ask };
        },
      }),
      check_out: defineTool({
        name: "check_out",
        description: "Read the order back, and place it once the caller has agreed. Call it when they want nothing else, and again when they agree.",
        input: z.object({ name: z.string().nullable().describe("The caller's name, or null if they did not say it") }),
        interruptible: false,
        execute: async ({ name }, ctx): Promise<Spoken & { placed: boolean }> => {
          const order = book.order();
          const { lines } = order;
          const problem = checkoutProblem(order) ?? (name?.trim() ? undefined : "What name is the order for?");
          if (problem || !name) return { say: problem ?? "", placed: false };
          const { items, question } = readBack(lines, name);
          const { heard, asked, reply } = conversationSoFar(ctx?.runState.messages ?? []);
          const unheard = items.filter((item) => !heard.includes(item));
          if (unheard.length > 0 || !asked.includes(question)) {
            const opening = unheard.length < items.length ? [] : [READ_BACK];
            return { say: [...opening, ...unheard, question].join(" "), placed: false };
          }
          if (!(await book.agreed(asked, reply))) return { say: "What should I change?", placed: false };
          const { number } = book.place(lines, name);
          return { say: `Thank you, ${name}. Your order is placed, and it is ready in one hour. Your number is ${number}.`, placed: true };
        },
      }),
      hand_over: defineTool({
        name: "hand_over",
        description: "Pass the caller to a person in the shop.",
        input: z.object({ reason: z.string().describe("What the caller needs, in one sentence") }),
        execute: async ({ reason }): Promise<Spoken> => ({ say: book.handOver(reason) }),
      }),
      hang_up: defineTool({
        name: "hang_up",
        description: "End the call. Only after the caller says goodbye.",
        input: z.object({}),
        execute: async (): Promise<Spoken> => {
          if (book.order().lines.length > 0) return { say: "Your order is not placed yet. Shall I read it back?" };
          book.hangUp();
          return { say: "Goodbye!" };
        },
      }),
    },
  });
}

function orderNow({ lines, questions }: Order): string {
  const open = questions.map(({ ask }) => ask).join(" ");
  return `In the order right now: ${lines.map(describeLine).join("; ") || "nothing"}.${open ? ` The caller has not answered this yet: ${open}` : ""}`;
}

function conversationSoFar(messages: readonly ModelMessage[]): { heard: string; asked: string; reply: string } {
  const spoken = messages.flatMap(({ role, content }) => {
    const text = typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return text.trim() && role !== "system" ? [{ role, text }] : [];
  });
  const agentSaid = spoken.filter(({ role }) => role === "assistant").map(({ text }) => text);
  const readBackFrom = agentSaid.findLastIndex((text) => text.includes(READ_BACK));
  const lastAsked = spoken.findLastIndex(({ role }) => role === "assistant");
  return {
    heard: readBackFrom < 0 ? "" : agentSaid.slice(readBackFrom).join("\n"),
    asked: spoken[lastAsked]?.text ?? "",
    reply: spoken.slice(lastAsked + 1).map(({ text }) => text).join("\n"),
  };
}

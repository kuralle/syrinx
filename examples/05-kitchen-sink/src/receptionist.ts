import { defineAgent, defineProcedure, defineTool } from "@kuralle-agents/core";
import type { LanguageModel, ModelMessage } from "ai";
import { z } from "zod";
import { openTimes, spokenDate, TREATMENTS, type Diary } from "./diary.js";

const CALENDAR_DELAY_MS = 1_800;

const INSTRUCTIONS = `You are Rosie, the receptionist of Rosewood Dental, a small dental clinic.
You talk with people on the phone and in a chat. It is one conversation, so remember what they told you in both.

How you speak:
- One or two short sentences, as a person says them on the phone. No lists, symbols or emojis.
- Ask one question at a time.
- Say times and prices in words that are easy to hear.

How you listen:
- You read what a speech recognizer heard, and it makes mistakes. "What? It's free on Tuesday." means "What's free on Tuesday?". Answer what the caller most likely meant.
- Only if nothing fits, say in a few words what you did hear and ask one question.

The clinic does four treatments: check-ups, cleanings, fillings and whitening. A person can book any of them with you.

What you do:
- Answer other questions about the clinic only from the knowledge you are given. If it is not there, say you will ask the team to call back.
- Before you offer a time, call find_times. Offer at most two of its times.
- To book, collect the treatment, the time and the name. Each time the caller gives one of them, call booking__update first and answer after it. Never read a visit back before you saved it.
- To cancel, call my_visits, then cancellation__update with the reference, then ask if you should cancel it.
- When the caller says goodbye or has nothing else, call hang_up. The line says goodbye by itself.`;

function lastWords(messages: readonly ModelMessage[]): string {
  const said = messages.findLast(({ role }) => role === "user")?.content ?? "";
  return typeof said === "string" ? said : said.map((part) => (part.type === "text" ? part.text : "")).join(" ");
}

export function receptionist({ model, diary, hangUp }: { model: LanguageModel; diary: Diary; hangUp: (callerSaid: string) => Promise<boolean> }) {
  const isOpen = (time: string) => openTimes(diary.visits()).includes(time);
  const isBooked = (reference: string) => diary.visits().some((visit) => visit.reference === reference);

  return defineAgent({
    id: "receptionist",
    model,
    instructions: () => `${INSTRUCTIONS}\n\nToday is ${spokenDate(new Date())}.`,
    knowledge: { autoRetrieve: true },
    tools: {
      find_times: defineTool({
        name: "find_times",
        description: "Look up the free times in the clinic's calendar. Give a weekday, or 'any' for the next free times.",
        input: z.object({ weekday: z.enum(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "any"]) }),
        parallelSafe: true,
        execute: async ({ weekday }) => {
          await new Promise((resolve) => setTimeout(resolve, CALENDAR_DELAY_MS));
          const times = openTimes(diary.visits());
          return { freeTimes: weekday === "any" ? times.slice(0, 3) : times.filter((time) => time.startsWith(weekday)) };
        },
      }),
      my_visits: defineTool({
        name: "my_visits",
        description: "List the visits this person has booked, with their references.",
        input: z.object({}),
        parallelSafe: true,
        execute: async () => ({ visits: diary.visits() }),
      }),
      hang_up: defineTool({
        name: "hang_up",
        description: "End the phone call. Only when the caller is done.",
        input: z.object({}),
        execute: async (_input, ctx) =>
          (await hangUp(lastWords(ctx?.runState.messages ?? [])))
            ? { ending: true, next: "Answer only: You're welcome." }
            : { ending: false, next: "The caller is not done. Answer what they said." },
      }),
    },
    procedures: [
      defineProcedure<{ treatment: string; time: string; name: string }>({
        id: "booking",
        description: "Book a visit.",
        stateSchema: z.object({
          treatment: z.enum(TREATMENTS),
          time: z.string().describe("Exactly as find_times returned it"),
          name: z.string().describe("The patient's name"),
        }),
        instructions:
          "Collect the treatment, one of the free times and the name. When booking__update shows that nothing is missing, read them back as a question, like \"So that is a cleaning on Tuesday at three for Ann, is that right?\" It is not booked yet. Say it is booked only after booking__book worked.",
        actions: {
          book: {
            description: "Book the visit.",
            requiresConfirmation: true,
            effect: "non_idempotent_write",
            completesProcedure: true,
            canRun: ({ time }) => (time && isOpen(time) ? true : "That time is not free. Call find_times and copy one of its times."),
            execute: async ({ state }) => diary.book(state),
          },
        },
      }),
      defineProcedure<{ reference: string }>({
        id: "cancellation",
        description: "Cancel a booked visit.",
        stateSchema: z.object({ reference: z.string().describe("The reference from my_visits") }),
        instructions: "Find the visit with my_visits and save its reference with cancellation__update. Then say which visit it is and ask if you should cancel it.",
        actions: {
          cancel: {
            description: "Cancel the visit.",
            requiresConfirmation: true,
            effect: "non_idempotent_write",
            completesProcedure: true,
            canRun: ({ reference }) => (reference && isBooked(reference) ? true : "No visit has that reference. Call my_visits."),
            execute: async ({ state }) => ({ cancelled: diary.cancel(state.reference) }),
          },
        },
      }),
    ],
  });
}

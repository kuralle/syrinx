import { describe, expect, it } from "vitest";
import { workersAiDecisions } from "./index.js";

const QUESTIONS = [
  { name: "angry", instructions: "Is the caller angry?" },
  { name: "urgent", instructions: "Is it urgent?" },
];

function answering(response: unknown) {
  const runs: unknown[] = [];
  const decide = workersAiDecisions({
    ai: {
      run: async (model, input) => {
        runs.push({ model, input });
        return response;
      },
    },
  });
  return { runs, ask: () => decide({ input: "Help!", questions: QUESTIONS, signal: new AbortController().signal }) };
}

describe("workersAiDecisions", () => {
  it("asks all questions in one run and returns each probability by name", async () => {
    const { runs, ask } = answering({ answers: { angry: { type: "noul", noul: 0.3 }, urgent: { type: "noul", noul: 0.8 } } });
    expect(await ask()).toEqual({ angry: 0.3, urgent: 0.8 });
    expect(runs).toEqual([
      {
        model: "@cf/cloudflare/clef-flash",
        input: {
          model: "clef-flash",
          state: "Help!",
          questions: {
            angry: { type: "noul", instructions: "Is the caller angry?" },
            urgent: { type: "noul", instructions: "Is it urgent?" },
          },
        },
      },
    ]);
  });

  it("fails when the model sends no answers", async () => {
    await expect(answering({ errors: ["overloaded"] }).ask()).rejects.toThrow("without answers");
  });
});

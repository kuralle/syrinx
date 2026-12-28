import type { Decide } from "./decide.js";

export interface WorkersAiDecisionsOptions {
  readonly ai: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  readonly model?: "clef" | "clef-flash";
}

export function workersAiDecisions({ ai, model = "clef-flash" }: WorkersAiDecisionsOptions): Decide {
  return async ({ input, questions, signal }) => {
    signal.throwIfAborted();
    const response = await ai.run(`@cf/cloudflare/${model}`, {
      model,
      state: input,
      questions: Object.fromEntries(questions.map(({ name, instructions }) => [name, { type: "noul", instructions }])),
    });
    return Object.fromEntries(
      Object.entries(answersIn(response)).flatMap(([name, answer]) => {
        const probability = yesProbability(answer);
        return probability === undefined ? [] : [[name, probability]];
      }),
    );
  };
}

function answersIn(response: unknown): object {
  if (typeof response === "object" && response !== null && "answers" in response && typeof response.answers === "object" && response.answers) {
    return response.answers;
  }
  throw new Error("Workers AI sent a response without answers");
}

function yesProbability(answer: unknown): number | undefined {
  if (typeof answer !== "object" || answer === null || !("noul" in answer)) return undefined;
  return typeof answer.noul === "number" ? answer.noul : undefined;
}

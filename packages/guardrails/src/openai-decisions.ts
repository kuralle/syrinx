import type { Decide } from "./decide.js";

export interface OpenAiDecisionsOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
}

interface PredicateAnswer {
  readonly type: "predicate";
  readonly name: string;
  readonly probability: number;
}

export function openAiDecisions(options: OpenAiDecisionsOptions): Decide {
  const { apiKey, model = "gpt-6-luna", baseUrl = "https://api.openai.com/v1" } = options;
  return async ({ input, questions, signal }) => {
    const send = options.fetch ?? fetch;
    const response = await send(`${baseUrl}/decisions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        input,
        questions: questions.map(({ name, instructions }) => ({ type: "predicate", name, instructions })),
      }),
      signal,
    });
    if (!response.ok) {
      throw new Error(`OpenAI Decisions answered ${String(response.status)}: ${(await response.text()).slice(0, 300)}`);
    }
    const body: unknown = await response.json();
    return Object.fromEntries(answersIn(body).filter(isPredicate).map(({ name, probability }) => [name, probability]));
  };
}

function answersIn(body: unknown): readonly unknown[] {
  if (typeof body === "object" && body !== null && "answers" in body && Array.isArray(body.answers)) return body.answers;
  throw new Error("OpenAI Decisions sent a response without answers");
}

function isPredicate(answer: unknown): answer is PredicateAnswer {
  return (
    typeof answer === "object" &&
    answer !== null &&
    "type" in answer &&
    answer.type === "predicate" &&
    "name" in answer &&
    typeof answer.name === "string" &&
    "probability" in answer &&
    typeof answer.probability === "number"
  );
}

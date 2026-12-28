import { describe, expect, it } from "vitest";
import { openAiDecisions } from "./index.js";

const QUESTIONS = [
  { name: "angry", instructions: "Is the caller angry?" },
  { name: "urgent", instructions: "Is it urgent?" },
];

function answering(response: Response) {
  const requests: Request[] = [];
  const decide = openAiDecisions({
    apiKey: "key",
    baseUrl: "https://gateway.example/v1",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return response;
    },
  });
  return { requests, ask: () => decide({ input: "Help!", questions: QUESTIONS, signal: new AbortController().signal }) };
}

describe("openAiDecisions", () => {
  it("asks all questions in one request and returns each probability by name", async () => {
    const { requests, ask } = answering(
      Response.json({
        answers: [
          { type: "predicate", name: "urgent", probability: 0.8 },
          { type: "predicate", name: "angry", probability: 0.3 },
        ],
      }),
    );
    expect(await ask()).toEqual({ angry: 0.3, urgent: 0.8 });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://gateway.example/v1/decisions");
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer key");
    expect(await requests[0]?.json()).toEqual({
      model: "gpt-6-luna",
      input: "Help!",
      questions: QUESTIONS.map((question) => ({ type: "predicate", ...question })),
    });
  });

  it("gives no probability for a question that the model refused", async () => {
    const { ask } = answering(
      Response.json({ answers: [{ type: "refusal", name: "angry" }, { type: "predicate", name: "urgent", probability: 0.8 }] }),
    );
    expect(await ask()).toEqual({ urgent: 0.8 });
  });

  it("reports what OpenAI answered when the request fails", async () => {
    const { ask } = answering(new Response("invalid key", { status: 401 }));
    await expect(ask()).rejects.toThrow("OpenAI Decisions answered 401: invalid key");
  });
});

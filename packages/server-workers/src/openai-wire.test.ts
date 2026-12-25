import { createOpenAI, type OpenAILanguageModelResponsesOptions } from "@ai-sdk/openai";
import { generateText } from "ai";
import { describe, expect, it } from "vitest";

async function requestBody(model: string, options: OpenAILanguageModelResponsesOptions): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const openai = createOpenAI({
    apiKey: "test",
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        id: "resp_1",
        created_at: 0,
        model,
        output: [
          {
            type: "message",
            role: "assistant",
            id: "msg_1",
            content: [{ type: "output_text", text: "ok", annotations: [] }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
  await generateText({ model: openai(model), prompt: "Hi", providerOptions: { openai: options } });
  return body;
}

describe("the request @ai-sdk/openai sends for gpt-6-luna", () => {
  it("turns reasoning off with reasoningEffort alone", async () => {
    expect(await requestBody("gpt-6-luna", { reasoningEffort: "none" })).toMatchObject({
      model: "gpt-6-luna",
      reasoning: { effort: "none" },
    });
  });

  it("leaves reasoning to the model's default when no effort is given", async () => {
    expect(await requestBody("gpt-6-luna", {})).not.toHaveProperty("reasoning");
  });
});

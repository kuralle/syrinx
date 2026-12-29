import { Agent } from "@mastra/core/agent";
import { createMockModel } from "@mastra/core/test-utils/llm-mock";
import { expect, it } from "vitest";
import { fromMastraAgent } from "./from-mastra.js";

it("tells a real Mastra agent which tools ran in an interrupted turn", async () => {
  const prompts: unknown[] = [];
  const model = createMockModel({ mockText: "Let me check.", spyStream: (request) => prompts.push(request.prompt) });
  const agent = new Agent({ id: "shop", name: "shop", instructions: "Help.", model });
  const parts = fromMastraAgent(agent).stream({
    userText: "Hello?",
    messages: [
      { role: "user", content: "Refund order 7." },
      { role: "assistant", content: "", toolCallId: "c1", toolName: "refund", toolArgs: { order: 7 } },
      { role: "tool", content: "OUTCOME_UNKNOWN", toolCallId: "c1", toolName: "refund" },
    ],
    signal: new AbortController().signal,
  });
  for await (const part of parts) if (part.type === "error") throw part.cause;

  expect(prompts[0]).toMatchObject([
    { role: "system" },
    { role: "user" },
    { role: "assistant", content: [{ type: "tool-call", toolName: "refund", input: { order: 7 } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "refund", output: { value: "OUTCOME_UNKNOWN" } }] },
    { role: "user" },
  ]);
});

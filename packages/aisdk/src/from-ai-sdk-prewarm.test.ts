import { beforeEach, describe, expect, it, vi } from "vitest";

const streamTextCalls: Array<Record<string, unknown>> = [];

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  streamText: (opts: Record<string, unknown>) => {
    streamTextCalls.push(opts);
    return {
      stream: (async function* () {
        yield finish("stop");
      })(),
    };
  },
}));

import { finish } from "./__tests__/test-helpers.js";
import { fromStreamText } from "./from-ai-sdk.js";

describe("fromStreamText prewarm affinity", () => {
  beforeEach(() => {
    streamTextCalls.length = 0;
  });

  it("bounds a long session id to a stable key the OpenAI wire limit accepts", async () => {
    const reasoner = fromStreamText({ model: "openai/gpt-4.1-mini" as never });
    await reasoner.prewarm?.({ sessionId: "browser-session-".repeat(8) });
    for await (const _part of reasoner.stream({
      userText: "Hi",
      messages: [],
      signal: new AbortController().signal,
    })) {
      break;
    }

    const keys = streamTextCalls.map(
      (call) => (call["providerOptions"] as { openai: { promptCacheKey: string } }).openai.promptCacheKey,
    );
    expect(keys[0]!.length).toBeLessThanOrEqual(64);
    expect(keys[1]).toBe(keys[0]);
  });

  it("sets promptCacheKey on prewarm and subsequent stream calls", async () => {
    const reasoner = fromStreamText({ model: "openai/gpt-4.1-mini" as never });
    await reasoner.prewarm?.({ sessionId: "affinity-session" });

    for await (const _part of reasoner.stream({
      userText: "Hi",
      messages: [{ role: "system", content: "test" }],
      signal: new AbortController().signal,
    })) {
      break;
    }

    const affinity = { openai: { promptCacheKey: "affinity-session" } };
    expect(streamTextCalls.map((call) => call["providerOptions"])).toEqual([affinity, affinity]);
  });
});

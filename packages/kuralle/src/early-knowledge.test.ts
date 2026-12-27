import { afterEach, describe, expect, it, vi } from "vitest";
import { earlyKnowledge } from "./early-knowledge.js";

function library(failures = 0) {
  const calls: string[] = [];
  const early = earlyKnowledge({
    retriever: {
      retrieve: async (query, options) => {
        calls.push(query);
        if (failures-- > 0) throw new Error("search is down");
        return [{ id: query, sourceId: "library", text: `${query}: ${String(options?.topK)}` }];
      },
    },
  });
  const look = async (query: string, options: { topK: number; filter?: Record<string, unknown> } = { topK: 5 }) => {
    const results = await early.knowledge.retriever.retrieve(query, options);
    return results.map((result) => result.text);
  };
  return { calls, look, prepare: early.prepare };
}

describe("earlyKnowledge", () => {
  afterEach(() => vi.useRealTimers());

  it("answers a prepared query without looking it up again", async () => {
    const { calls, look, prepare } = library();
    await prepare("fees");
    expect(await look("fees")).toEqual(["fees: 5"]);
    expect(calls).toEqual(["fees"]);
  });

  it("joins a lookup that is still running", async () => {
    const { calls, look, prepare } = library();
    const preparing = prepare("fees");
    expect(await look("fees")).toEqual(["fees: 5"]);
    await preparing;
    expect(calls).toEqual(["fees"]);
  });

  it("looks up what was not prepared, what was asked again, and what has gone stale", async () => {
    vi.useFakeTimers();
    const { calls, look, prepare } = library();
    await prepare("fees");
    await look("fees for labs");
    await look("fees");
    await look("fees");
    await prepare("deadline");
    vi.advanceTimersByTime(60_000);
    await look("deadline");
    expect(calls).toEqual(["fees", "fees for labs", "fees", "deadline", "deadline"]);
  });

  it("never answers a narrower search with the prepared results", async () => {
    const { look, prepare } = library();
    await prepare("fees");
    expect(await look("fees", { topK: 2 })).toEqual(["fees: 2"]);
    expect(await look("fees", { topK: 5, filter: { campus: "north" } })).toEqual(["fees: 5"]);
  });

  it("searches again when the early search failed", async () => {
    const { look, prepare } = library(1);
    const preparing = prepare("fees");
    const answer = look("fees");
    await expect(preparing).rejects.toThrow("search is down");
    expect(await answer).toEqual(["fees: 5"]);
  });
});

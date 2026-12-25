import { describe, expect, it } from "vitest";

import { recordFrom } from "@/test/test-helpers";

import { baseComponent, classifyErrorSeverity, collectAgentErrors } from "./agent-errors";

const INIT = { type: "error", component: "session", category: "initialization", message: "no key" };
const RATE_LIMIT = { type: "error", turnId: "t1", component: "llm.error", category: "rate_limit", message: "429" };

it("baseComponent treats the wire's .error suffix as the same component", () => {
  expect(baseComponent("llm.error")).toBe("llm");
  expect(baseComponent("transport")).toBe("transport");
  expect(baseComponent(undefined)).toBeUndefined();
});

describe("classifyErrorSeverity", () => {
  it.each([
    ["core's recoverable set", "llm.error", "rate_limit", "recoverable"],
    ["core's recoverable set", "llm.error", "network_timeout", "recoverable"],
    ["a provider error that closes the session", "tts.error", "authentication", "fatal"],
    ["a provider error that closes the session", "tts.error", "invalid_input", "fatal"],
    ["a provider error that closes the session", "tts.error", "internal_fault", "fatal"],
    ["a provider error that closes the session", "tts.error", "resource_exhausted", "fatal"],
    ["a pipeline handler fault, whatever its category", "pipeline.error", "internal_fault", "recoverable"],
    ["a rejected message", "transport", "invalid_input", "recoverable"],
    ["a connection the server ended", "transport", "session_timeout", "fatal"],
    ["a connection the server ended", "transport", "idle_timeout", "fatal"],
    ["a failed startup", "session", "initialization", "fatal"],
    ["a failed startup", "session", "startup_timeout", "fatal"],
    ["a missing category", "llm.error", undefined, "unknown"],
    ["a category it has never seen", "llm.error", "brand_new_category", "unknown"],
    ["nothing to go on", undefined, undefined, "unknown"],
    ["a transport category it has never seen", "transport", "something_else", "unknown"],
  ])("%s: %s %s is %s", (_case, component, category, severity) => {
    expect(classifyErrorSeverity(component, category)).toBe(severity);
  });
});

describe("collectAgentErrors", () => {
  it("keeps an error tied to the turn it happened in", () => {
    const errors = collectAgentErrors(recordFrom([{ type: "stt_output", turnId: "t1", transcript: "hello" }, RATE_LIMIT]));
    const { type: _type, ...reported } = RATE_LIMIT;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ ...reported, severity: "recoverable" });
  });

  it("keeps an error that belongs to no turn", () => {
    const errors = collectAgentErrors(recordFrom([INIT]));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.turnId).toBeUndefined();
    expect(errors[0]?.severity).toBe("fatal");
  });

  it("collects from turns and the session stream together, newest first", () => {
    const record = recordFrom([
      { ...INIT, component: "transport", category: "invalid_input", message: "bad frame" },
      RATE_LIMIT,
      { ...RATE_LIMIT, component: "tts.error", category: "authentication", message: "401" },
    ]);
    expect(collectAgentErrors(record).map((e) => e.message)).toEqual(["401", "429", "bad frame"]);
  });

  it("has nothing to report for a clean session", () => {
    expect(collectAgentErrors(recordFrom([{ type: "turn_complete", turnId: "t1", transcript: "hi" }]))).toEqual([]);
  });
});

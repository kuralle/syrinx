import { describe, expect, it } from "vitest";
import {
  hasRealtimeSessionCredentials,
  realtimeVoicePipeline,
  resolveRealtimeFront,
} from "./live-realtime-session.js";

const VECTORIZE = {} as import("@cloudflare/workers-types").VectorizeIndex;
const openai = { VECTORIZE };
const gemini = { REALTIME_FRONT: "gemini", VECTORIZE };
const buildFront = (env: Parameters<typeof resolveRealtimeFront>[0]) =>
  realtimeVoicePipeline.realtime!(env, { sessionId: "s1", request: new Request("https://voice.example/call") });

describe("realtimeVoicePipeline", () => {
  it("is a realtime pipeline routed through the ask_university delegate tool", () => {
    expect(realtimeVoicePipeline.realtime).toBeDefined();
    expect(realtimeVoicePipeline.delegateToolName).toBe("ask_university");
  });

  it.each([
    { front: "openai", when: "by default", env: openai, key: { OPENAI_API_KEY: "k" }, missing: /OPENAI_API_KEY/ },
    {
      front: "gemini",
      when: "when REALTIME_FRONT=gemini",
      env: gemini,
      key: { GEMINI_API_KEY: "g" },
      missing: /GEMINI_API_KEY/,
    },
  ])("builds the $front front $when, and requires that front's key", ({ front, env, key, missing }) => {
    expect(resolveRealtimeFront(env)).toBe(front);
    expect(buildFront({ ...env, ...key })).toBeTruthy();
    expect(() => buildFront(env)).toThrow(missing);
    expect(hasRealtimeSessionCredentials({ ...env, ...key })).toBe(true);
    expect(hasRealtimeSessionCredentials(env)).toBe(false);
  });
});

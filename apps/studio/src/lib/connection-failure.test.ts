import { describe, expect, it, vi } from "vitest";

import {
  agentRouteCandidates,
  classifyConnectionFailure,
  classNameToRouteSegment,
  httpProbeUrl,
  probeReachable,
  resumeStatus,
} from "./connection-failure";

describe("classifyConnectionFailure", () => {
  const serverError = { component: "session", category: "initialization", message: "no API key" };

  it.each([
    ["names nothing-listening when no HTTP request was answered either", { everOpened: false, reachable: false }, "refused"],
    ["names a rejected upgrade when only the address answered", { everOpened: false, reachable: true }, "upgrade-rejected"],
    ["names an agent that opened and then died", { everOpened: true, closeCode: 1011, serverError }, "agent-init-failed"],
    ["prefers what the socket did over what the probe said", { everOpened: true, reachable: false }, "agent-init-failed"],
    ["admits it could not tell rather than guessing", { everOpened: false }, "unclassified"],
  ])("%s", (_case, evidence, kind) => {
    expect(classifyConnectionFailure(evidence)).toBe(kind);
  });
});

describe("classNameToRouteSegment", () => {
  it.each([
    ["VoiceConversation", "voice-conversation"],
    ["TelnyxVoiceConversation", "telnyx-voice-conversation"],
    ["RealtimeVoiceAgent", "realtime-voice-agent"],
    ["Chat", "chat"],
    ["MY_AGENT", "my-agent"],
    ["snake_case_agent", "snake-case-agent"],
  ])("%s -> %s", (className, expected) => {
    expect(classNameToRouteSegment(className)).toBe(expected);
  });
});

describe("agentRouteCandidates", () => {
  it("builds a usable URL per declared class, keeping the current host", () => {
    const candidates = agentRouteCandidates("ws://127.0.0.1:8787/ws", [
      { worker: "voice", className: "VoiceConversation" },
      { worker: "example", className: "RealtimeVoiceAgent" },
    ]);
    expect(candidates).toEqual([
      {
        worker: "voice",
        className: "VoiceConversation",
        path: "/agents/voice-conversation/default",
        url: "ws://127.0.0.1:8787/agents/voice-conversation/default",
      },
      {
        worker: "example",
        className: "RealtimeVoiceAgent",
        path: "/agents/realtime-voice-agent/default",
        url: "ws://127.0.0.1:8787/agents/realtime-voice-agent/default",
      },
    ]);
  });

  it.each([
    ["the target is not a URL", "not a url", [{ worker: "w", className: "A" }]],
    ["no class was readable", "wss://example.test/ws", []],
  ])("suggests nothing when %s, rather than a guess", (_case, wsUrl, declared) => {
    expect(agentRouteCandidates(wsUrl, declared)).toEqual([]);
  });
});

describe("resumeStatus", () => {
  it.each([
    ["reports the remaining window while it is open", 21_000, { state: "open", remainingMs: 40_000 }],
    ["says the window elapsed rather than counting below zero", 91_000, { state: "elapsed", remainingMs: 0 }],
  ])("%s", (_case, nowMs, status) => {
    expect(resumeStatus({ resumeWindowMs: 60_000, disconnectedAtMs: 1_000, nowMs })).toEqual(status);
  });

  it.each([
    ["the server never sent a window", { disconnectedAtMs: 1_000 }],
    ["no session ever dropped", { resumeWindowMs: 60_000 }],
  ])("has nothing to report when %s", (_case, known) => {
    expect(resumeStatus({ ...known, nowMs: 2_000 }).state).toBe("none");
  });
});

describe("httpProbeUrl", () => {
  it.each([
    ["ws://127.0.0.1:4173/ws", "http://127.0.0.1:4173/ws"],
    ["wss://example.test/agents/a/b", "https://example.test/agents/a/b"],
  ])("%s -> %s", (wsUrl, expected) => {
    expect(httpProbeUrl(wsUrl)).toBe(expected);
  });

  it("has no probe address for something that is not a URL", () => {
    expect(httpProbeUrl("nonsense")).toBeUndefined();
  });
});

describe("probeReachable", () => {
  const failing = (error: Error) => async () => Promise.reject(error);

  it.each<[string, string, typeof fetch, boolean | undefined]>([
    ["is reachable on any answer, whatever the status", "ws://h.test/ws", async () => new Response(null, { status: 426 }), true],
    ["is unreachable when the network fails", "ws://h.test/ws", failing(new TypeError("fetch failed")), false],
    ["decides nothing when the probe aborts", "ws://h.test/ws", failing(new DOMException("aborted", "AbortError")), undefined],
    ["decides nothing with no address to probe", "nonsense", vi.fn(), undefined],
  ])("%s", async (_case, wsUrl, fetchImpl, reachable) => {
    expect(await probeReachable(wsUrl, fetchImpl)).toBe(reachable);
  });
});

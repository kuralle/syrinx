import { describe, expect, it } from "vitest";

import { ErrorCategory } from "./packets.js";
import { categorizeLlmError, categorizeSttError, categorizeTtsError, isRecoverable } from "./error-handler.js";

const { NetworkTimeout, InvalidInput, RateLimit } = ErrorCategory;

describe("provider error categorization", () => {
  it.each([
    ["malformed LLM tool calls", "AI SDK provider step failed: MALFORMED_FUNCTION_CALL", categorizeLlmError, NetworkTimeout],
    [
      "provider 500/internal TTS failures",
      "code 500: An internal error has occurred. Please retry.",
      categorizeTtsError,
      NetworkTimeout,
    ],
    [
      "Deepgram NET websocket close frames",
      "Deepgram STT WebSocket closed unexpectedly: code=1011 reason=NET-0000",
      categorizeSttError,
      NetworkTimeout,
    ],
    [
      "provider finalization timed-out wording",
      "Deepgram STT Finalize timed out before speech_final/from_finalize confirmation",
      categorizeSttError,
      NetworkTimeout,
    ],
    ["a connection that dropped", "WebSocket closed unexpectedly: code=1006", categorizeSttError, NetworkTimeout],
    ["a provider that restarts", "WebSocket closed unexpectedly: code=1012 reason=restart", categorizeTtsError, NetworkTimeout],
    ["a provider that stays away", "failed to reconnect after 6 attempts", categorizeSttError, NetworkTimeout],
    ["a provider that refuses the connection for now", "Unexpected server response: 503", categorizeTtsError, NetworkTimeout],
    ["concurrency limits (G8)", "Cartesia TTS provider error: concurrency limit exceeded", categorizeTtsError, RateLimit],
    ["concurrency limits (G8)", "Too many concurrent connections", categorizeTtsError, RateLimit],
    ["concurrency limits (G8)", "max concurrency reached", categorizeTtsError, RateLimit],
    ["concurrency limits (G8)", "concurrency_limit_exceeded", categorizeTtsError, RateLimit],
  ])("treats %s as recoverable: %s", (_name, message, categorize, expected) => {
    const category = categorize(new Error(message));
    expect(category).toBe(expected);
    expect(isRecoverable(category)).toBe(true);
  });

  it.each([
    "WebSocket closed unexpectedly: code=1008 reason=policy",
    "WebSocket closed unexpectedly: code=1007",
    "Unexpected server response: 401",
    "WebSocket closed within 5000ms of connecting 3 times — check credentials or provider policy",
  ])("does not expect %j to go away", (message) => {
    expect(isRecoverable(categorizeSttError(new Error(message)))).toBe(false);
  });

  it("maps Deepgram DATA websocket close frames to fatal input failures", () => {
    const category = categorizeSttError(
      new Error("Deepgram STT WebSocket closed unexpectedly: code=1008 reason=DATA-0000"),
    );
    expect(category).toBe(InvalidInput);
    expect(isRecoverable(category)).toBe(false);
  });
});

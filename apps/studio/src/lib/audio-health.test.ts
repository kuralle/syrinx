import { describe, expect, it } from "vitest";

import { classifyMicFailure, diagnoseAudioOutput, type AudioOutputObservation } from "./audio-health";

describe("classifyMicFailure", () => {
  it.each([
    ["NotAllowedError", "denied"],
    ["PermissionDeniedError", "denied"],
    ["NotFoundError", "no-device"],
    ["DevicesNotFoundError", "no-device"],
    ["OverconstrainedError", "no-device"],
    ["NotReadableError", "in-use"],
    ["TrackStartError", "in-use"],
    ["AbortError", "in-use"],
    ["SecurityError", "insecure-context"],
  ])("reads %s as %s", (name, kind) => {
    expect(classifyMicFailure(new DOMException("boom", name)).kind).toBe(kind);
  });

  it("reads a missing mediaDevices API as unsupported", () => {
    expect(classifyMicFailure(new TypeError("navigator.mediaDevices is undefined")).kind).toBe("unsupported");
  });

  it.each([
    ["keeps the browser's own message for a cause it cannot name", new DOMException("went away", "SomeNewError"), "went away"],
    ["survives something that is not an Error at all", "nope", "nope"],
  ])("%s", (_case, error, detail) => {
    expect(classifyMicFailure(error)).toEqual({ kind: "unknown", detail });
  });
});

describe("diagnoseAudioOutput", () => {
  const nothing = { serverAudioBytes: 0, framesReceived: 0, peakLevel: 0, turnCount: 0 };
  const audible = { serverAudioBytes: 1_000, framesReceived: 42, peakLevel: 0.3 };

  it.each<[string, Partial<AudioOutputObservation>, string]>([
    ["has nothing to say before anything has happened", {}, "idle"],
    ["separates audio that never arrived from silence", { serverAudioBytes: 108_000, turnCount: 1 }, "not-reaching-page"],
    ["calls a turn with no server speech silence, not a playback fault", { turnCount: 1 }, "silent"],
    ["separates arriving-but-silent frames from frames that never came", { ...audible, peakLevel: 0 }, "arriving-silent"],
    ["reports suspended playback ahead of everything else", { ...audible, playbackState: "suspended" }, "playback-suspended"],
    ["is healthy when audible frames play", { ...audible, playbackState: "running", turnCount: 1 }, "healthy"],
  ])("%s", (_case, observed, condition) => {
    expect(diagnoseAudioOutput({ ...nothing, ...observed })).toBe(condition);
  });
});

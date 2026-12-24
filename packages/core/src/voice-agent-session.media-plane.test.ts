// SPDX-License-Identifier: MIT
//
// The session skips per-frame work that nobody consumes. These tests pin what a
// consumer must still receive.

import { describe, expect, it, vi } from "vitest";
import { VoiceAgentSession } from "./voice-agent-session.js";
import {
  Route,
  type InteractionObservation,
  type InteractionPolicy,
  type RecordAssistantAudioPacket,
  type RecordUserAudioPacket,
  type SpeechToTextAudioPacket,
  type VoicePacket,
} from "./index.js";

const PCM = new Uint8Array([0x34, 0x12, 0xcc, 0xff]); // samples 4660, -52

function newSession(interactionPolicy?: InteractionPolicy): VoiceAgentSession {
  return new VoiceAgentSession({
    plugins: {},
    ...(interactionPolicy ? { interactionPolicy } : {}),
    ttsStallMs: 0,
    vaqiMissedResponseMs: 0,
    inputCadenceTimeoutMs: 0,
  });
}

function pushDuplexFrame(session: VoiceAgentSession, userAudio: Uint8Array, assistantAudio: Uint8Array): void {
  session.bus.push(Route.Media, {
    kind: "user.audio_received",
    contextId: "turn-1",
    timestampMs: 1000,
    audio: userAudio,
    sampleRateHz: 16_000,
  });
  session.bus.push(Route.Media, {
    kind: "tts.audio",
    contextId: "turn-1",
    timestampMs: 1020,
    audio: assistantAudio,
    sampleRateHz: 24_000,
  });
}

describe("VoiceAgentSession media plane", () => {
  it("gives an injected policy the caller's audio and the assistant's audio", async () => {
    const seen: Array<{ kind: string; samples: number[]; sampleRateHz: number | undefined }> = [];
    const session = newSession({
      observe(obs: InteractionObservation) {
        if (obs.kind === "audio_frame" || obs.kind === "playout_tick") {
          seen.push({ kind: obs.kind, samples: [...(obs.audio ?? [])], sampleRateHz: obs.sampleRateHz });
        }
        return [];
      },
      reset() {},
    });
    await session.start();

    pushDuplexFrame(session, PCM, PCM);

    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      { kind: "audio_frame", samples: [4660, -52], sampleRateHz: 16_000 },
      { kind: "playout_tick", samples: [4660, -52], sampleRateHz: 24_000 },
    ]);
    await session.close();
  });

  it("does not let a policy that changes its audio change what speech-to-text receives", async () => {
    const session = newSession({
      observe(obs: InteractionObservation) {
        if (obs.kind === "audio_frame" || obs.kind === "playout_tick") obs.audio?.fill(0);
        return [];
      },
      reset() {},
    });
    const toStt: number[][] = [];
    session.bus.on<SpeechToTextAudioPacket>("stt.audio", (pkt) => {
      toStt.push([...pkt.audio]);
    });
    await session.start();
    const userAudio = PCM.slice();
    const assistantAudio = PCM.slice();

    pushDuplexFrame(session, userAudio, assistantAudio);

    await vi.waitFor(() => expect(toStt).toHaveLength(1));
    expect(toStt[0]).toEqual([...PCM]);
    expect([...userAudio]).toEqual([...PCM]);
    expect([...assistantAudio]).toEqual([...PCM]);
    await session.close();
  });

  it("sends recording audio to a listener that subscribes after the session started", async () => {
    const session = newSession();
    let processed = 0;
    session.bus.on("tts.audio", () => {
      processed += 1;
    });
    await session.start();
    pushDuplexFrame(session, PCM, PCM);
    await vi.waitFor(() => expect(processed).toBe(1));

    const user: number[][] = [];
    const assistant: number[][] = [];
    session.bus.on<RecordUserAudioPacket>("record.user_audio", (pkt) => {
      user.push([...pkt.audio]);
    });
    session.bus.on<RecordAssistantAudioPacket>("record.assistant_audio", (pkt) => {
      assistant.push([...pkt.audio]);
    });
    const later = new Uint8Array([1, 0, 2, 0]);
    pushDuplexFrame(session, later, later);

    await vi.waitFor(() => {
      expect(user).toHaveLength(1);
      expect(assistant).toHaveLength(1);
    });
    expect(user[0]).toEqual([...later]);
    expect(assistant[0]).toEqual([...later]);
    await session.close();
  });

  it("sends recording audio to a reader of bus.allPackets when no handler is registered", async () => {
    const session = newSession();
    const kinds: string[] = [];
    const reader = session.bus.allPackets.getReader();
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        kinds.push(value.packet.kind);
      }
    })();
    await session.start();

    pushDuplexFrame(session, PCM, PCM);

    await vi.waitFor(() => {
      expect(kinds).toContain("record.user_audio");
      expect(kinds).toContain("record.assistant_audio");
    });
    await session.close();
  });

  it("reports assistant audio with an odd byte count as a pipeline error", async () => {
    const session = newSession();
    const errors: VoicePacket[] = [];
    session.bus.on("pipeline.error", (pkt) => {
      errors.push(pkt);
    });
    await session.start();

    pushDuplexFrame(session, PCM, new Uint8Array(5));

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    await session.close();
  });
});

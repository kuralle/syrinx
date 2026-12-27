import { afterEach, describe, expect, it } from "vitest";
import { SyrinxBrowserClient, type ClientBackground } from "./index.js";
import type { ClientTransport, ClientTransportHandlers } from "./transport.js";

interface Glide {
  readonly target: number;
  readonly at: number;
  readonly timeConstant: number;
}

class FakeParam {
  value = 1;
  private glides: Glide[] = [];

  setTargetAtTime(target: number, at: number, timeConstant: number): void {
    this.glides.push({ target, at, timeConstant });
  }
  cancelScheduledValues(from: number): void {
    this.glides = this.glides.filter(({ at }) => at < from);
  }
  at(time: number): number {
    let value = this.value;
    this.glides.forEach(({ target, at, timeConstant }, i) => {
      const until = Math.min(time, this.glides[i + 1]?.at ?? time);
      if (until > at) value = target + (value - target) * Math.exp(-(until - at) / timeConstant);
    });
    return value;
  }
}

function fakeSpeakers() {
  const loops: Array<{ level?: FakeParam; playing: boolean }> = [];
  const context = {
    currentTime: 0,
    destination: {},
    createBuffer: (_channels: number, length: number, rate: number) => ({ duration: length / rate, copyToChannel() {} }),
    createGain: () => ({ gain: new FakeParam(), connect() {}, disconnect() {} }),
    createBufferSource: () => {
      const entry: { level?: FakeParam; playing: boolean } = { playing: false };
      return {
        loop: false,
        connect: (node: { gain?: FakeParam }) => void (entry.level = node.gain),
        start() {
          if (!this.loop) return;
          entry.playing = true;
          loops.push(entry);
        },
        stop: () => void (entry.playing = false),
      };
    },
  };
  return { context, loops };
}

const background: ClientBackground = {
  ambient: { pcm: new Int16Array(8000), sampleRateHz: 8000, gain: 0.1 },
  thinking: { pcm: new Int16Array(8000), sampleRateHz: 8000, gain: 0.2 },
  duckWhileSpeaking: 0.5,
};

let client: SyrinxBrowserClient | undefined;
afterEach(() => client?.close());

function startCall(options: ClientBackground = background) {
  let handlers!: ClientTransportHandlers;
  const transport = {
    connected: true,
    setHandlers: (next: ClientTransportHandlers) => void (handlers = next),
    connect() {},
    disconnect() {},
    sendJson() {},
    sendAudio() {},
  } as unknown as ClientTransport;
  const { context, loops } = fakeSpeakers();
  client = new SyrinxBrowserClient({
    url: "ws://agent.test",
    transport,
    audioContext: context as unknown as AudioContext,
    background: options,
  });
  const message = (body: object): void => handlers.onMessage!(JSON.stringify(body));
  message({ type: "ready", sessionId: "s", turnId: "t" });
  return {
    loops,
    message,
    at: (seconds: number) => void (context.currentTime = seconds),
    agentSpeaks: (seconds: number, amplitude = 1000) =>
      handlers.onAudio!(new Int16Array(seconds * 16_000).fill(amplitude).buffer),
    room: (seconds: number) => loops[0]!.level!.at(seconds),
    typing: (seconds: number) => loops[1]!.level!.at(seconds),
  };
}

describe("background sound in the browser", () => {
  it("plays the room for the whole call, lower while the agent speaks", () => {
    const call = startCall();
    expect(call.room(5)).toBeCloseTo(0.1, 3);
    call.at(5);
    call.agentSpeaks(2);
    expect(call.room(6.5)).toBeCloseTo(0.05, 3);
    expect(call.room(12)).toBeCloseTo(0.1, 3);
  });

  it("brings the room back when the caller interrupts", () => {
    const call = startCall();
    call.at(5);
    call.agentSpeaks(20);
    call.at(6);
    call.message({ type: "audio_clear" });
    expect(call.room(10)).toBeCloseTo(0.1, 3);
  });

  it("types from the end of the caller's turn until the agent speaks", () => {
    const call = startCall();
    call.at(5);
    expect(call.typing(5)).toBe(0);
    call.message({ type: "turn_complete", turnId: "t", transcript: "hello" });
    expect(call.typing(5.2)).toBe(0);
    expect(call.typing(6)).toBeCloseTo(0.2, 2);
    call.at(6);
    call.agentSpeaks(2);
    expect(call.typing(7)).toBeCloseTo(0, 3);
  });

  it("matches a louder voice, and stops with the call", () => {
    const call = startCall({ ...background, followVoiceLevel: true });
    call.at(5);
    call.agentSpeaks(2, 6000);
    expect(call.room(12)).toBeCloseTo(0.3, 2);
    client!.close();
    expect(call.loops.map(({ playing }) => playing)).toEqual([false, false]);
  });
});

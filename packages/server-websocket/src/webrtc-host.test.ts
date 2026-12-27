import { afterEach, describe, expect, it } from "vitest";
import { Route, VoiceAgentSession, type VoicePacket } from "@kuralle-syrinx/core";
import {
  attachWebRtcSession,
  exchangeCloudflareRealtimeOffer,
  type WebRtcHostOptions,
  type WebRtcPeerBridge,
} from "./webrtc-host.js";
import * as edge from "./edge.js";
import * as node from "./index.js";
import { waitForCondition } from "./test-helpers.js";
import { collectPackets } from "@kuralle-syrinx/core/testing";

class FakePeer implements WebRtcPeerBridge {
  readonly log: Array<Record<string, unknown>> = [];

  sendControlJson(payload: string): void {
    this.log.push(JSON.parse(payload) as Record<string, unknown>);
  }

  sendAudioPcm16(pcm16: Uint8Array, sampleRateHz: number, contextId: string): void {
    this.log.push({ type: "<audio>", bytes: pcm16.byteLength, sampleRateHz, contextId });
  }

  clearAudio(contextId: string): void {
    this.log.push({ type: "<clear>", contextId });
  }

  close(code?: number, reason?: string): void {
    this.log.push({ type: "<close>", code, reason });
  }

  of(type: string): Array<Record<string, unknown>> {
    return this.log.filter((entry) => entry["type"] === type);
  }

  types(): unknown[] {
    return this.log.map((entry) => entry["type"]).filter((type) => type !== "metrics");
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function call(opts: WebRtcHostOptions = {}) {
  const session = new VoiceAgentSession({ plugins: {} });
  await session.start();
  const peer = new FakePeer();
  const heard = collectPackets(session.bus, "user.audio_received");
  let turns = 0;
  const handle = attachWebRtcSession(session, peer, {
    sessionId: "s1",
    contextId: () => `turn-${String((turns += 1))}`,
    ...opts,
  });
  cleanups.push(async () => {
    handle.close();
    await session.close();
  });
  const emit = (route: Route, packet: Record<string, unknown>): void =>
    session.bus.push(route, { timestampMs: Date.now(), ...packet } as unknown as VoicePacket);
  const speak = (contextId: string, text: string, audioMs: number, sampleRateHz = 16_000): void => {
    emit(Route.Main, { kind: "llm.delta", contextId, text });
    emit(Route.Media, {
      kind: "tts.audio",
      contextId,
      audio: new Uint8Array((sampleRateHz / 1_000) * audioMs * 2),
      sampleRateHz,
    });
  };
  const control = (message: object): void => handle.onControlMessage(JSON.stringify(message));
  return { session, peer, handle, heard, emit, speak, control };
}

describe("attachWebRtcSession", () => {
  it("is available to both Node and edge hosts", () => {
    expect(edge.attachWebRtcSession).toBe(attachWebRtcSession);
    expect(node.attachWebRtcSession).toBe(attachWebRtcSession);
  });

  it("announces the session, its first turn and its audio format on attach", async () => {
    const { peer } = await call({ outputSampleRateHz: 24_000 });
    expect(peer.log[0]).toMatchObject({
      type: "ready",
      sessionId: "s1",
      turnId: "turn-1",
      turnEpoch: 1,
      audio: { inputSampleRateHz: 16_000, outputSampleRateHz: 24_000, encoding: "pcm_s16le", channels: 1 },
    });
  });

  it("carries a spoken turn from microphone to assistant audio", async () => {
    const { peer, handle, heard, emit, speak } = await call();
    handle.onUserAudio(new Uint8Array(640).fill(1), 16_000);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ contextId: "turn-1" });
    expect(heard[0]!.audio.byteLength).toBe(640);

    emit(Route.Main, { kind: "vad.speech_started", contextId: "turn-1", confidence: 1 });
    emit(Route.Main, { kind: "stt.interim", contextId: "turn-1", text: "lab" });
    emit(Route.Main, { kind: "vad.speech_ended", contextId: "turn-1" });
    emit(Route.Main, { kind: "stt.result", contextId: "turn-1", text: "lab fees", confidence: 0.9 });
    emit(Route.Main, { kind: "eos.turn_complete", contextId: "turn-1", text: "lab fees", transcripts: [] });
    await waitForCondition(() => peer.of("turn_complete").length > 0, 2_000);
    speak("turn-1", "Ten dollars.", 20);
    emit(Route.Main, { kind: "llm.done", contextId: "turn-1", text: "Ten dollars." });
    emit(Route.Main, { kind: "tts.end", contextId: "turn-1" });
    await waitForCondition(() => peer.of("tts_end").length > 0, 2_000);

    expect(peer.of("speech_started")).toEqual([{ type: "speech_started", turnId: "turn-1" }]);
    expect(peer.of("speech_ended")).toEqual([{ type: "speech_ended", turnId: "turn-1" }]);
    expect(peer.of("stt_chunk")).toEqual([{ type: "stt_chunk", turnId: "turn-1", transcript: "lab" }]);
    expect(peer.of("stt_output")[0]).toEqual({
      type: "stt_output",
      turnId: "turn-1",
      transcript: "lab fees",
      confidence: 0.9,
    });
    expect(peer.of("turn_complete")).toEqual([{ type: "turn_complete", turnId: "turn-1", transcript: "lab fees" }]);
    expect(peer.of("agent_chunk")).toEqual([{ type: "agent_chunk", turnId: "turn-1", text: "Ten dollars." }]);
    expect(peer.of("<audio>")).toEqual([
      { type: "<audio>", bytes: 640, sampleRateHz: 16_000, contextId: "turn-1" },
    ]);
    expect(peer.of("tts_end")).toEqual([{ type: "tts_end", turnId: "turn-1" }]);
  });

  it("moves to the turn a text message opens and announces its epoch before its audio", async () => {
    const { peer, handle, heard, speak, control } = await call();
    control({ type: "text", text: "hello", contextId: "typed" });
    await waitForCondition(() => peer.of("turn_change").length > 0, 2_000);
    expect(peer.of("turn_change")).toEqual([{ type: "turn_change", turnId: "typed", turnEpoch: 3 }]);
    handle.onUserAudio(new Uint8Array(640), 16_000);
    expect(heard.at(-1)).toMatchObject({ contextId: "turn-2" });
    await waitForCondition(() => peer.of("turn_change").length > 1);

    speak("typed", "Hi.", 20);
    speak("proactive", "By the way.", 20);
    const announced = peer.log.findIndex((entry) => entry["turnId"] === "proactive" && entry["type"] === "turn_change");
    const played = peer.log.findIndex((entry) => entry["contextId"] === "proactive");
    expect(announced).toBeGreaterThan(-1);
    expect(announced).toBeLessThan(played);
    expect(peer.of("turn_change").map((entry) => entry["turnId"])).toEqual(["typed", "turn-2", "proactive"]);
  });

  it("uses the epoch the client assigned to a turn", async () => {
    const { peer, speak, control } = await call();
    control({ type: "turn_change", turnId: "client-turn", turnEpoch: 2 });
    speak("client-turn", "Hi.", 20);
    expect(peer.of("<audio>")).toHaveLength(1);
    expect(peer.of("turn_change")).toEqual([]);
  });

  it("stops the assistant on barge-in, reports what was heard and speaks again next turn", async () => {
    const { session, peer, emit, speak, control } = await call();
    emit(Route.Main, { kind: "eos.turn_complete", contextId: "turn-1", text: "story", transcripts: [] });
    await waitForCondition(() => peer.of("turn_complete").length > 0, 2_000);
    speak("turn-1", "Once upon a time.", 4_000);
    emit(Route.Main, { kind: "tts.text", contextId: "turn-1", text: "Once upon a time." });
    emit(Route.Main, {
      kind: "tts.word_timestamps",
      contextId: "turn-1",
      words: ["Once", "upon", "a", "time."].map((word, i) => ({ word, startMs: i * 1_000, endMs: (i + 1) * 1_000 })),
    });
    control({ type: "playout_progress", contextId: "turn-1", playedOutMs: 2_100 });
    await waitForCondition(() => peer.of("agent_chunk").length > 0, 2_000);
    control({ type: "client_interrupt", assistantContextId: "turn-1" });
    await waitForCondition(() => peer.of("agent_interrupted").length > 0, 2_000);

    expect(peer.types().slice(-3)).toEqual(["<clear>", "audio_clear", "agent_interrupted"]);
    expect(peer.of("audio_clear")).toEqual([{ type: "audio_clear", turnId: "turn-1", reason: "barge_in" }]);
    expect(peer.of("agent_interrupted")[0]).toMatchObject({ turnId: "turn-1", text: "Once upon" });
    expect(session.committedTranscript("turn-1").at(-1)).toMatchObject({ role: "assistant", text: "Once upon" });

    const played = peer.of("<audio>").length;
    speak("turn-1", " more", 20);
    expect(peer.of("<audio>")).toHaveLength(played);

    emit(Route.Main, { kind: "eos.turn_complete", contextId: "turn-2", text: "go on", transcripts: [] });
    await waitForCondition(() => peer.of("turn_complete").length > 1, 2_000);
    speak("turn-2", "Fine.", 20);
    expect(peer.of("<audio>")).toHaveLength(played + 1);
  });

  it("resamples both directions to the session's and the peer's rates", async () => {
    const { peer, handle, heard, speak } = await call({ outputSampleRateHz: 48_000 });
    for (let i = 0; i < 10; i += 1) handle.onUserAudio(new Uint8Array(1_920), 48_000);
    const heardBytes = heard.reduce((sum, { audio }) => sum + audio.byteLength, 0);
    expect(heardBytes).toBeGreaterThan(6_000);
    expect(heardBytes).toBeLessThanOrEqual(6_400);

    for (let i = 0; i < 10; i += 1) speak("turn-1", "x", 20);
    const sent = peer.of("<audio>");
    const sentBytes = sent.reduce((sum, entry) => sum + (entry["bytes"] as number), 0);
    expect(sent.every((entry) => entry["sampleRateHz"] === 48_000)).toBe(true);
    expect(sentBytes).toBeGreaterThan(18_000);
    expect(sentBytes).toBeLessThanOrEqual(19_200);
  });

  it("puts what the caller says after a finished turn on a new turn", async () => {
    const { session, handle, heard, emit } = await call();
    const turns = collectPackets(session.bus, "turn.change");
    handle.onUserAudio(new Uint8Array(640), 16_000);
    emit(Route.Main, { kind: "eos.turn_complete", contextId: "turn-1", text: "Hi.", transcripts: [] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    handle.onUserAudio(new Uint8Array(640), 16_000);
    await waitForCondition(() => turns.length === 1);
    expect(heard.map((packet) => packet.contextId)).toEqual(["turn-1", "turn-2"]);
  });

  it("answers bad input with an error and keeps the call up", async () => {
    const { peer, handle, control } = await call();
    handle.onControlMessage("not json");
    control({ type: "warp" });
    control({ type: "audio", audio: "AAAA", sampleRateHz: 16_000 });
    control({ type: "ping" });
    control({ type: "codec_capability", downlinkEncoding: "opus" });
    expect(peer.of("error")).toHaveLength(3);
    expect(peer.of("error")[1]).toMatchObject({ component: "transport", category: "invalid_input" });
    expect(peer.of("<close>")).toEqual([]);
  });

  it("hangs up when the session ends", async () => {
    const { session, peer } = await call();
    await session.close();
    expect(peer.of("<close>")).toHaveLength(1);
  });

  it("detaches completely on close and leaves the session running", async () => {
    const { session, peer, handle, heard, speak, control } = await call({ outputSampleRateHz: 8_000 });
    handle.onUserAudio(new Uint8Array(1_920), 48_000);
    speak("turn-1", "x", 20);
    handle.close(1000, "bye");
    handle.close();
    expect(peer.of("<close>")).toEqual([{ type: "<close>", code: 1000, reason: "bye" }]);

    const [messages, frames] = [peer.log.length, heard.length];
    handle.onUserAudio(new Uint8Array(1_920), 48_000);
    speak("turn-1", "y", 20);
    control({ type: "text", text: "anyone?" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(peer.log).toHaveLength(messages);
    expect(heard).toHaveLength(frames);

    const next = new FakePeer();
    const reattached = attachWebRtcSession(session, next);
    speak("turn-9", "z", 20);
    expect(next.of("<audio>")).toHaveLength(1);
    reattached.close();
  });
});

describe("exchangeCloudflareRealtimeOffer", () => {
  const OFFER = [
    "v=0",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "a=mid:0",
    "a=sendrecv",
    "a=msid:stream mic-track",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "a=mid:1",
    "a=recvonly",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "a=mid:2",
    "",
  ].join("\r\n");
  const answer = { sessionDescription: { type: "answer", sdp: "answer-sdp" }, tracks: [{ mid: "0" }] };

  function realtime(responses: Record<string, [number, unknown]>) {
    const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({
        url,
        auth: new Headers(init.headers).get("Authorization"),
        body: init.body === undefined ? undefined : JSON.parse(init.body as string),
      });
      const [status, body] = responses[url.split("/").slice(-1)[0]! === "new" ? url.split("/").at(-2)! : ""]!;
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    return { calls, exchange: (sessionId?: string) =>
      exchangeCloudflareRealtimeOffer({ appId: "app", apiToken: "token", offerSdp: OFFER, fetchImpl, sessionId }) };
  }

  it("opens a session and publishes the tracks the browser sends", async () => {
    const { calls, exchange } = realtime({ sessions: [201, { sessionId: "cf-1" }], tracks: [200, answer] });
    expect(await exchange()).toEqual({
      sessionId: "cf-1",
      answerSdp: "answer-sdp",
      tracks: [{ mid: "0", trackName: "mic-track" }],
    });
    expect(calls).toEqual([
      { url: "https://rtc.live.cloudflare.com/v1/apps/app/sessions/new", auth: "Bearer token", body: undefined },
      {
        url: "https://rtc.live.cloudflare.com/v1/apps/app/sessions/cf-1/tracks/new",
        auth: "Bearer token",
        body: {
          sessionDescription: { type: "offer", sdp: OFFER },
          tracks: [{ location: "local", mid: "0", trackName: "mic-track" }],
        },
      },
    ]);
  });

  it("reuses a session it is given", async () => {
    const { calls, exchange } = realtime({ tracks: [200, answer] });
    expect(await exchange("cf-7")).toMatchObject({ sessionId: "cf-7" });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["a request error", [403, { errorCode: "forbidden", errorDescription: "bad secret" }], "forbidden bad secret"],
    ["a failed track", [200, { ...answer, tracks: [{ mid: "0", errorCode: "track_failed" }] }], "track_failed"],
    ["a bare HTTP failure", [502, {}], "HTTP 502"],
    ["a missing answer", [200, {}], "missing sdp"],
  ] as Array<[string, [number, unknown], string]>)("rejects on %s without leaking the token", async (_name, tracks, text) => {
    const error = await realtime({ sessions: [201, { sessionId: "cf-1" }], tracks })
      .exchange()
      .catch((err: unknown) => err as Error);
    expect((error as Error).message).toContain(text);
    expect((error as Error).message).not.toContain("token");
  });
});

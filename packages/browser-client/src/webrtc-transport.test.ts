import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeSyrinxAudioEnvelope, encodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { SyrinxBrowserClient, type SyrinxBrowserClientEvent } from "./index.js";
import {
  WebRtcClientTransport,
  WhipSignalingAdapter,
  type WebRtcClientTransportOptions,
  type WebRtcSignalingAdapter,
  type WebRtcTransportStats,
} from "./webrtc-transport.js";

const WHIP_URL = "https://media.example/whip/agent";

class FakeChannel extends EventTarget {
  binaryType = "blob";
  readyState = "connecting";
  readonly sent: unknown[] = [];

  constructor(readonly label: string) {
    super();
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }

  open(): void {
    this.readyState = "open";
    this.dispatchEvent(new Event("open"));
  }

  receive(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  json(): Array<Record<string, unknown>> {
    return this.sent.filter((data) => typeof data === "string").map((data) => JSON.parse(data as string));
  }
}

class FakePeer extends EventTarget {
  iceGatheringState = "new";
  connectionState = "new";
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  closed = false;
  channel: FakeChannel | null = null;
  readonly tracks: Array<{ readonly track: unknown; readonly stream: unknown }> = [];
  readonly transceivers: Array<{ readonly kind: string; readonly direction?: string }> = [];
  stats = new Map<string, Record<string, unknown>>();

  constructor(readonly config?: RTCConfiguration) {
    super();
  }

  createDataChannel(label: string): FakeChannel {
    this.channel = new FakeChannel(label);
    return this.channel;
  }

  addTrack(track: unknown, stream: unknown): void {
    this.tracks.push({ track, stream });
  }

  addTransceiver(kind: string, init?: { direction?: string }): void {
    this.transceivers.push({ kind, ...init });
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: "offer", sdp: "offer-without-candidates" };
  }

  async setLocalDescription(description: { type: string; sdp: string }): Promise<void> {
    this.localDescription = description;
    this.iceGatheringState = "gathering";
  }

  async setRemoteDescription(description: { type: string; sdp: string }): Promise<void> {
    this.remoteDescription = description;
  }

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return this.stats;
  }

  finishGathering(): void {
    this.localDescription = { type: "offer", sdp: "offer-with-candidates" };
    this.iceGatheringState = "complete";
    this.dispatchEvent(new Event("icegatheringstatechange"));
  }

  close(): void {
    this.closed = true;
  }
}

interface HttpCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function whipServer(respond: (call: HttpCall) => Response | Promise<Response>) {
  const calls: HttpCall[] = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const call: HttpCall = {
      url: input,
      method: init.method ?? "GET",
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const accepting = (call: HttpCall): Response =>
  call.method === "DELETE"
    ? new Response(null, { status: 200 })
    : new Response("answer-sdp", {
        status: 201,
        headers: { "Content-Type": "application/sdp", Location: "/whip/sessions/42" },
      });

function harness(options: WebRtcClientTransportOptions = {}) {
  const peers: FakePeer[] = [];
  const events: Array<readonly unknown[]> = [];
  const transport = new WebRtcClientTransport({
    signaling: { exchangeOffer: async () => ({ answerSdp: "answer-sdp" }) },
    ...options,
    peerConnectionFactory: (config) => {
      const peer = new FakePeer(config);
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
  });
  transport.setHandlers({
    onOpen: () => events.push(["open"]),
    onClose: (code, reason) => events.push(["close", code, reason]),
    onError: (error) => events.push(["error", error instanceof Error ? error.message : error.type]),
    onMessage: (data) => events.push(["message", data]),
    onAudio: (data) => events.push(["audio", [...new Uint8Array(data)]]),
  });
  const peer = (): FakePeer => peers.at(-1)!;
  const establish = async (): Promise<FakeChannel> => {
    transport.connect(WHIP_URL);
    await settled();
    peer().finishGathering();
    await settled();
    peer().channel!.open();
    return peer().channel!;
  };
  return { transport, peers, peer, events, establish };
}

async function settled(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("WHIP handshake", () => {
  it("posts the gathered offer, applies the answer and opens with the data channel", async () => {
    const server = whipServer(accepting);
    const { transport, peer, events } = harness({
      signaling: new WhipSignalingAdapter({ fetchImpl: server.fetchImpl, bearerToken: "secret" }),
      rtcConfiguration: { iceServers: [{ urls: "stun:stun.example" }] },
    });
    transport.connect(WHIP_URL);
    await settled();
    expect(server.calls).toEqual([]);

    peer().finishGathering();
    await settled();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]).toMatchObject({
      url: WHIP_URL,
      method: "POST",
      body: "offer-with-candidates",
      headers: { "Content-Type": "application/sdp", Authorization: "Bearer secret" },
    });
    expect(peer().config).toEqual({ iceServers: [{ urls: "stun:stun.example" }] });
    expect(peer().remoteDescription).toEqual({ type: "answer", sdp: "answer-sdp" });
    expect(transport.connected).toBe(false);
    expect(events).toEqual([]);

    peer().channel!.open();
    expect(transport.connected).toBe(true);
    expect(events).toEqual([["open"]]);
    expect(peer().channel!.label).toBe("syrinx-control");
    expect(peer().channel!.binaryType).toBe("arraybuffer");
  });

  it("sends the candidates it has when gathering stalls", async () => {
    const offers: string[] = [];
    const { transport } = harness({
      signaling: {
        exchangeOffer: async (offerSdp) => {
          offers.push(offerSdp);
          return { answerSdp: "answer-sdp" };
        },
      },
    });
    transport.connect(WHIP_URL);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(offers).toEqual(["offer-without-candidates"]);
  });

  it("reports a rejected offer as an error and an abnormal close, and can connect again", async () => {
    let status = 503;
    const server = whipServer((call) => (status === 503 ? new Response("busy", { status }) : accepting(call)));
    const { transport, peers, events, establish } = harness({
      signaling: new WhipSignalingAdapter({ fetchImpl: server.fetchImpl }),
    });
    transport.connect(WHIP_URL);
    await settled();
    peers[0]!.finishGathering();
    await settled();
    expect(events).toEqual([
      ["error", "WHIP offer was rejected with HTTP 503"],
      ["close", 1006, "WHIP offer was rejected with HTTP 503"],
    ]);
    expect(peers[0]!.closed).toBe(true);

    status = 201;
    await establish();
    expect(transport.connected).toBe(true);
    expect(peers).toHaveLength(2);
  });
});

describe("media and data", () => {
  it("offers the microphone and hands over the assistant's remote stream", async () => {
    const track = { kind: "audio" };
    const localStream = { getTracks: () => [track] } as unknown as MediaStream;
    const remote: MediaStream[] = [];
    const { peer, establish } = harness({ localStream, onRemoteStream: (stream) => remote.push(stream) });
    await establish();
    expect(peer().tracks).toEqual([{ track, stream: localStream }]);
    expect(peer().transceivers).toEqual([]);

    const assistant = { id: "assistant" } as MediaStream;
    peer().dispatchEvent(Object.assign(new Event("track"), { streams: [assistant], track: {} }));
    expect(remote).toEqual([assistant]);
  });

  it("still negotiates audio when it only listens", async () => {
    const { peer, establish } = harness({ onRemoteStream: () => undefined });
    await establish();
    expect(peer().transceivers).toEqual([{ kind: "audio", direction: "sendrecv" }]);
  });

  it("carries JSON and binary audio both ways", async () => {
    const { transport, events, establish } = harness();
    expect(() => transport.sendJson({})).toThrow("not open");
    const channel = await establish();
    transport.sendJson({ type: "ping" });
    transport.sendAudio(new Uint8Array([1, 2]));
    transport.sendAudio(new Uint8Array([3, 4]).buffer);
    expect(channel.sent).toEqual(['{"type":"ping"}', new Uint8Array([1, 2]), new Uint8Array([3, 4])]);

    channel.receive("hello");
    channel.receive(new Uint8Array([5, 6]).buffer);
    vi.useRealTimers();
    channel.receive(new Blob([new Uint8Array([7, 8])]));
    await vi.waitFor(() => expect(events).toHaveLength(4));
    expect(events.slice(1)).toEqual([
      ["message", "hello"],
      ["audio", [5, 6]],
      ["audio", [7, 8]],
    ]);
  });
});

describe("stats", () => {
  it("reports the active path and RTP counters, and stops with the connection", async () => {
    const seen: WebRtcTransportStats[] = [];
    const { transport, peer, establish } = harness({ onStats: (stats) => seen.push(stats), statsIntervalMs: 1_000 });
    await establish();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen[0]).toMatchObject({ rttMs: null, jitterMs: null, packetsLost: 0, bytesReceived: 0, bytesSent: 0 });

    peer().stats = new Map(
      [
        { id: "T", type: "transport", selectedCandidatePairId: "P2" },
        { id: "P1", type: "candidate-pair", state: "succeeded", nominated: true, currentRoundTripTime: 0.9 },
        { id: "P2", type: "candidate-pair", state: "succeeded", nominated: true, currentRoundTripTime: 0.042 },
        { id: "I", type: "inbound-rtp", jitter: 0.008, packetsLost: 3, bytesReceived: 4_000 },
        { id: "O", type: "outbound-rtp", bytesSent: 5_000 },
      ].map((entry) => [entry.id, entry]),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen[1]).toMatchObject({
      rttMs: 42,
      jitterMs: 8,
      packetsLost: 3,
      bytesReceived: 4_000,
      bytesSent: 5_000,
      timestampMs: Date.now(),
    });

    transport.disconnect();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen).toHaveLength(2);
  });

  it("does not poll when the interval is 0", async () => {
    const seen: WebRtcTransportStats[] = [];
    const { establish } = harness({ onStats: (stats) => seen.push(stats), statsIntervalMs: 0 });
    await establish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toEqual([]);
  });
});

describe("teardown", () => {
  it("closes the peer, deletes the WHIP session and reports one close", async () => {
    const server = whipServer(accepting);
    const { transport, peer, events, establish } = harness({
      signaling: new WhipSignalingAdapter({ fetchImpl: server.fetchImpl, bearerToken: "secret" }),
    });
    const channel = await establish();
    transport.disconnect();
    transport.disconnect();
    await settled();
    expect(channel.readyState).toBe("closed");
    expect(peer().closed).toBe(true);
    expect(transport.connected).toBe(false);
    expect(events).toEqual([["open"], ["close", 1000, ""]]);
    expect(server.calls.slice(1)).toMatchObject([
      {
        url: "https://media.example/whip/sessions/42",
        method: "DELETE",
        headers: { Authorization: "Bearer secret" },
      },
    ]);
  });

  it("aborts signaling in flight and deletes a session that arrives too late", async () => {
    let answer = (_: { answerSdp: string; sessionUrl: string }): void => undefined;
    let signal: AbortSignal | undefined;
    const closed: string[] = [];
    const signaling: WebRtcSignalingAdapter = {
      exchangeOffer: (_offer, _url, abort) => {
        signal = abort;
        return new Promise((resolve) => (answer = resolve));
      },
      close: async (sessionUrl) => void closed.push(sessionUrl),
    };
    const { transport, peer, events } = harness({ signaling });
    transport.connect(WHIP_URL);
    await settled();
    peer().finishGathering();
    await settled();
    transport.disconnect(4000, "left");
    expect(signal?.aborted).toBe(true);
    answer({ answerSdp: "late", sessionUrl: "https://media.example/s/1" });
    await settled();
    expect(closed).toEqual(["https://media.example/s/1"]);
    expect(peer().remoteDescription).toBeNull();
    expect(events).toEqual([["close", 4000, "left"]]);
  });

  it.each([
    ["the server closes the channel", (peer: FakePeer) => peer.channel!.close(), "control channel closed"],
    [
      "the peer connection fails",
      (peer: FakePeer) => {
        peer.connectionState = "failed";
        peer.dispatchEvent(new Event("connectionstatechange"));
      },
      "peer connection failed",
    ],
  ])("ends abnormally when %s", async (_name, breakIt, reason) => {
    const { peer, events, establish } = harness();
    await establish();
    breakIt(peer());
    expect(events.at(-1)).toEqual(["close", 1006, reason]);
    expect(peer().closed).toBe(true);
  });

  it("survives a transient disconnect", async () => {
    const { transport, peer, establish } = harness();
    await establish();
    peer().connectionState = "disconnected";
    peer().dispatchEvent(new Event("connectionstatechange"));
    expect(transport.connected).toBe(true);
  });
});

describe("SyrinxBrowserClient over WebRTC", () => {
  const ready = (turnId: string, turnEpoch: number): string =>
    JSON.stringify({
      type: "ready",
      sessionId: "s1",
      turnId,
      turnEpoch,
      audio: { inputSampleRateHz: 16_000, outputSampleRateHz: 16_000, encoding: "pcm_s16le", channels: 1 },
    });

  function fakeAudioContext() {
    const stopped: string[] = [];
    const context = {
      currentTime: 0,
      destination: {},
      createGain: () => ({ gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {}, disconnect() {} }),
      createBuffer: (_channels: number, length: number, sampleRate: number) => ({
        duration: length / sampleRate,
        copyToChannel() {},
        getChannelData: () => new Float32Array(length),
      }),
      createBufferSource: () => ({
        buffer: null,
        playbackRate: { value: 1 },
        connect() {},
        disconnect() {},
        addEventListener() {},
        start() {},
        stop: () => stopped.push("stop"),
      }),
    };
    return { context: context as unknown as AudioContext, stopped };
  }

  it("keeps turn identity on uplink and downlink, clears on barge-in and reports playout", async () => {
    const { transport, peer } = harness();
    const audio = fakeAudioContext();
    const client = new SyrinxBrowserClient({
      url: WHIP_URL,
      transport,
      reconnect: false,
      keepaliveIntervalMs: false,
      audioContext: audio.context,
    });
    const events: SyrinxBrowserClientEvent[] = [];
    client.on((event) => events.push(event));
    client.connect();
    await settled();
    peer().finishGathering();
    await settled();
    const channel = peer().channel!;
    channel.open();
    channel.receive(ready("turn-1", 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.sessionId).toBe("s1");

    client.sendAudioPcm(new Uint8Array(640), 16_000, { contextId: "turn-1" });
    const uplink = channel.sent.find((data) => data instanceof Uint8Array) as Uint8Array;
    expect(decodeSyrinxAudioEnvelope(uplink).header).toMatchObject({ turnEpoch: 1, sampleRateHz: 16_000 });

    channel.receive(JSON.stringify({ type: "turn_change", turnId: "reply-2", turnEpoch: 3 }));
    const frame = encodeSyrinxAudioEnvelope(
      { sequence: 1, turnEpoch: 3, sampleRateHz: 16_000, encoding: "pcm_s16le", durationMs: 200, audioMode: "speech" },
      new Uint8Array(6_400),
    );
    channel.receive(frame.slice().buffer);
    const downlink = events.find((event) => event.type === "audio");
    expect(downlink).toMatchObject({ metadata: { contextId: "reply-2" } });

    await vi.advanceTimersByTimeAsync(400);
    const progress = channel.json().filter((message) => message["type"] === "playout_progress");
    expect(progress[0]).toMatchObject({ contextId: "reply-2", complete: false });

    channel.receive(JSON.stringify({ type: "audio_clear", turnId: "reply-2", reason: "barge_in" }));
    expect(audio.stopped).toEqual(["stop"]);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    client.close();
    expect(events.at(-1)).toEqual({ type: "close", code: 1000, reason: "" });
  });
});

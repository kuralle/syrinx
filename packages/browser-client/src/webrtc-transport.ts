import type { ClientTransport, ClientTransportHandlers } from "./transport.js";

const DEFAULT_DATA_CHANNEL_LABEL = "syrinx-control";
const DEFAULT_STATS_INTERVAL_MS = 5_000;
const ICE_GATHERING_TIMEOUT_MS = 2_000;
const NORMAL_CLOSURE = 1000;
const ABNORMAL_CLOSURE = 1006;

export interface WebRtcSignalingAdapter {
  exchangeOffer(
    offerSdp: string,
    url: string,
    signal: AbortSignal,
  ): Promise<{ readonly answerSdp: string; readonly sessionUrl?: string }>;
  close?(sessionUrl: string): Promise<void>;
}

export interface WhipSignalingAdapterOptions {
  readonly bearerToken?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface WebRtcTransportStats {
  readonly rttMs: number | null;
  readonly jitterMs: number | null;
  readonly packetsLost: number;
  readonly bytesReceived: number;
  readonly bytesSent: number;
  readonly timestampMs: number;
}

export interface WebRtcClientTransportOptions {
  readonly rtcConfiguration?: RTCConfiguration;
  readonly signaling?: WebRtcSignalingAdapter;
  readonly dataChannelLabel?: string;
  readonly localStream?: MediaStream;
  readonly onRemoteStream?: (stream: MediaStream) => void;
  readonly onStats?: (stats: WebRtcTransportStats) => void;
  readonly statsIntervalMs?: number;
  readonly peerConnectionFactory?: (config?: RTCConfiguration) => RTCPeerConnection;
}

export class WhipSignalingAdapter implements WebRtcSignalingAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly authorization: Record<string, string>;

  constructor({ bearerToken, fetchImpl }: WhipSignalingAdapterOptions = {}) {
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
    this.authorization = bearerToken === undefined ? {} : { Authorization: `Bearer ${bearerToken}` };
  }

  async exchangeOffer(
    offerSdp: string,
    url: string,
    signal: AbortSignal,
  ): Promise<{ readonly answerSdp: string; readonly sessionUrl?: string }> {
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/sdp", Accept: "application/sdp", ...this.authorization },
      body: offerSdp,
      signal,
    });
    if (!response.ok) throw new Error(`WHIP offer was rejected with HTTP ${String(response.status)}`);
    const location = response.headers.get("Location");
    const answerSdp = await response.text();
    if (location === null) return { answerSdp };
    return { answerSdp, sessionUrl: new URL(location, response.url || url).toString() };
  }

  async close(sessionUrl: string): Promise<void> {
    const response = await this.fetchImpl(sessionUrl, {
      method: "DELETE",
      headers: this.authorization,
      keepalive: true,
    });
    if (response.ok || response.status === 404 || response.status === 410) return;
    throw new Error(`WHIP teardown failed with HTTP ${String(response.status)}`);
  }
}

interface Connection {
  readonly peer: RTCPeerConnection;
  readonly channel: RTCDataChannel;
  readonly signaling: AbortController;
  statsTimer: ReturnType<typeof setInterval> | null;
  sessionUrl: string | null;
}

export class WebRtcClientTransport implements ClientTransport {
  private readonly signaling: WebRtcSignalingAdapter;
  private handlers: ClientTransportHandlers = {};
  private connection: Connection | null = null;

  constructor(private readonly options: WebRtcClientTransportOptions = {}) {
    this.signaling = options.signaling ?? new WhipSignalingAdapter();
  }

  get connected(): boolean {
    return this.connection?.channel.readyState === "open";
  }

  setHandlers(handlers: ClientTransportHandlers): void {
    this.handlers = handlers;
  }

  connect(url: string): void {
    if (this.connection) return;
    const connection = this.open();
    this.connection = connection;
    this.negotiate(connection, url).catch((err: unknown) => {
      if (this.connection !== connection) return;
      const error = toError(err);
      this.handlers.onError?.(error);
      this.end(connection, ABNORMAL_CLOSURE, error.message);
    });
  }

  disconnect(code?: number, reason?: string): void {
    if (this.connection) this.end(this.connection, code ?? NORMAL_CLOSURE, reason ?? "");
  }

  sendAudio(data: Uint8Array | ArrayBuffer): void {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.requireOpenChannel().send(bytes as Uint8Array<ArrayBuffer>);
  }

  sendJson(value: unknown): void {
    this.requireOpenChannel().send(JSON.stringify(value));
  }

  private open(): Connection {
    const { rtcConfiguration, localStream, onRemoteStream, dataChannelLabel, peerConnectionFactory } = this.options;
    const peer = peerConnectionFactory?.(rtcConfiguration) ?? new RTCPeerConnection(rtcConfiguration);
    const channel = peer.createDataChannel(dataChannelLabel ?? DEFAULT_DATA_CHANNEL_LABEL);
    channel.binaryType = "arraybuffer";
    const connection: Connection = {
      peer,
      channel,
      signaling: new AbortController(),
      statsTimer: null,
      sessionUrl: null,
    };
    const whileCurrent = <E>(handle: (event: E) => void) => (event: E): void => {
      if (this.connection === connection) handle(event);
    };

    peer.addEventListener(
      "track",
      whileCurrent(({ streams, track }) => onRemoteStream?.(streams[0] ?? new MediaStream([track]))),
    );
    peer.addEventListener(
      "connectionstatechange",
      whileCurrent(() => {
        if (peer.connectionState !== "failed") return;
        this.handlers.onError?.(new Error("WebRTC peer connection failed"));
        this.end(connection, ABNORMAL_CLOSURE, "peer connection failed");
      }),
    );
    channel.addEventListener(
      "open",
      whileCurrent(() => {
        this.startStats(connection);
        this.handlers.onOpen?.();
      }),
    );
    channel.addEventListener("message", whileCurrent(({ data }) => this.dispatch(connection, data)));
    channel.addEventListener("error", whileCurrent((event) => this.handlers.onError?.(event)));
    channel.addEventListener(
      "close",
      whileCurrent(() => this.end(connection, ABNORMAL_CLOSURE, "control channel closed")),
    );

    if (localStream) {
      for (const track of localStream.getTracks()) peer.addTrack(track, localStream);
    } else if (onRemoteStream) {
      peer.addTransceiver("audio", { direction: "sendrecv" });
    }
    return connection;
  }

  private async negotiate(connection: Connection, url: string): Promise<void> {
    const { peer, signaling } = connection;
    await peer.setLocalDescription(await peer.createOffer());
    await iceGatheringSettled(peer, signaling.signal);
    signaling.signal.throwIfAborted();
    const offerSdp = peer.localDescription?.sdp;
    if (!offerSdp) throw new Error("WebRTC peer connection produced no offer");

    const { answerSdp, sessionUrl } = await this.signaling.exchangeOffer(offerSdp, url, signaling.signal);
    if (this.connection !== connection) {
      if (sessionUrl !== undefined) this.closeSession(sessionUrl);
      return;
    }
    connection.sessionUrl = sessionUrl ?? null;
    await peer.setRemoteDescription({ type: "answer", sdp: answerSdp });
  }

  private end(connection: Connection, code: number, reason: string): void {
    this.connection = null;
    if (connection.statsTimer !== null) clearInterval(connection.statsTimer);
    connection.signaling.abort();
    connection.channel.close();
    connection.peer.close();
    if (connection.sessionUrl !== null) this.closeSession(connection.sessionUrl);
    this.handlers.onClose?.(code, reason);
  }

  private closeSession(sessionUrl: string): void {
    this.signaling.close?.(sessionUrl).catch((err: unknown) => this.handlers.onError?.(toError(err)));
  }

  private dispatch(connection: Connection, data: unknown): void {
    if (typeof data === "string") this.handlers.onMessage?.(data);
    else if (data instanceof ArrayBuffer) this.handlers.onAudio?.(data);
    else if (data instanceof Blob) {
      data.arrayBuffer().then(
        (buffer) => {
          if (this.connection === connection) this.handlers.onAudio?.(buffer);
        },
        (err: unknown) => this.handlers.onError?.(toError(err)),
      );
    }
  }

  private startStats(connection: Connection): void {
    const { onStats, statsIntervalMs = DEFAULT_STATS_INTERVAL_MS } = this.options;
    if (!onStats || statsIntervalMs <= 0) return;
    connection.statsTimer = setInterval(() => {
      connection.peer.getStats().then(
        (report) => {
          if (this.connection === connection) onStats(summarizeStats(report));
        },
        (err: unknown) => {
          if (this.connection === connection) this.handlers.onError?.(toError(err));
        },
      );
    }, statsIntervalMs);
  }

  private requireOpenChannel(): RTCDataChannel {
    const channel = this.connection?.channel;
    if (channel?.readyState !== "open") throw new Error("ClientTransport WebRTC data channel is not open");
    return channel;
  }
}

function iceGatheringSettled(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const settle = (): void => {
      clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", onChange);
      signal.removeEventListener("abort", settle);
      resolve();
    };
    const onChange = (): void => {
      if (peer.iceGatheringState === "complete") settle();
    };
    const timer = setTimeout(settle, ICE_GATHERING_TIMEOUT_MS);
    peer.addEventListener("icegatheringstatechange", onChange);
    signal.addEventListener("abort", settle);
  });
}

type StatsEntry = Record<string, unknown> & { readonly type: string };

function summarizeStats(report: RTCStatsReport): WebRtcTransportStats {
  const entries: StatsEntry[] = [];
  report.forEach((entry: StatsEntry) => entries.push(entry));
  const ofType = (type: string): StatsEntry[] => entries.filter((entry) => entry.type === type);
  const inbound = ofType("inbound-rtp");
  const rtt = activeCandidatePair(ofType("transport"), ofType("candidate-pair"))?.["currentRoundTripTime"];
  const jitters = inbound.map((entry) => entry["jitter"]).filter((value) => typeof value === "number");
  return {
    rttMs: typeof rtt === "number" ? rtt * 1000 : null,
    jitterMs: jitters.length > 0 ? Math.max(...jitters) * 1000 : null,
    packetsLost: total(inbound, "packetsLost"),
    bytesReceived: total(inbound, "bytesReceived"),
    bytesSent: total(ofType("outbound-rtp"), "bytesSent"),
    timestampMs: Date.now(),
  };
}

function activeCandidatePair(
  transports: readonly StatsEntry[],
  pairs: readonly StatsEntry[],
): StatsEntry | undefined {
  const selected = transports.map((transport) => transport["selectedCandidatePairId"]).find((id) => id !== undefined);
  return (
    pairs.find((pair) => selected !== undefined && pair["id"] === selected) ??
    pairs.find((pair) => pair["nominated"] === true && pair["state"] === "succeeded")
  );
}

function total(entries: readonly StatsEntry[], field: string): number {
  return entries.reduce((sum, entry) => sum + (typeof entry[field] === "number" ? entry[field] : 0), 0);
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

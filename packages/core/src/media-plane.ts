import type { AudioFormat } from "./packets.js";

export type AudioEncoding = "pcm_s16le" | "opus" | "mulaw" | "alaw" | "g722";

export interface AudioFrameView {
  bytes: Uint8Array;
  sampleRateHz: number;
  encoding: AudioEncoding;
  channels: 1;
  seq: number;
  turnEpoch: number;
  contextId: string;
  timestampMs: number;
}

export interface AudioProcessor {
  readonly name: string;
  readonly requiredFormat?: AudioFormat;
  process(frame: AudioFrameView): AudioFrameView | null;
  reset?(): void;
  close?(): void;
}

export type SyncMediaSink = (frame: Readonly<AudioFrameView>) => void;

const NO_BYTES = new Uint8Array(0);

class MediaLane {
  private readonly processors: AudioProcessor[] = [];
  private readonly sinks = new Set<SyncMediaSink>();
  private readonly reusableFrame = emptyFrame();
  private frameInUse = false;
  private closed = false;
  lastSeq = 0;

  addProcessor(proc: AudioProcessor): () => void {
    this.processors.push(proc);
    return () => {
      const index = this.processors.indexOf(proc);
      if (index >= 0) this.processors.splice(index, 1);
    };
  }

  processorsAccept(format: AudioFormat): boolean {
    return this.processors.every(
      ({ requiredFormat }) =>
        requiredFormat !== undefined &&
        requiredFormat.encoding === format.encoding &&
        requiredFormat.sampleRateHz === format.sampleRateHz,
    );
  }

  addSink(sink: SyncMediaSink): () => void {
    this.sinks.add(sink);
    return () => {
      this.sinks.delete(sink);
    };
  }

  push(
    audio: Uint8Array,
    sampleRateHz: number,
    contextId: string,
    timestampMs: number,
    encoding: AudioEncoding,
    turnEpoch: number,
  ): number {
    if (this.closed) return this.lastSeq;
    const ownsReusableFrame = !this.frameInUse;
    const frame = ownsReusableFrame ? this.reusableFrame : emptyFrame();
    this.frameInUse = true;
    frame.bytes = audio;
    frame.sampleRateHz = sampleRateHz;
    frame.encoding = encoding;
    frame.seq = this.lastSeq + 1;
    frame.turnEpoch = turnEpoch;
    frame.contextId = contextId;
    frame.timestampMs = timestampMs;
    try {
      return this.deliver(frame);
    } finally {
      if (ownsReusableFrame) {
        this.reusableFrame.bytes = NO_BYTES;
        this.frameInUse = false;
      }
    }
  }

  reset(): void {
    for (const proc of this.processors) proc.reset?.();
  }

  close(errors: unknown[]): void {
    this.closed = true;
    this.sinks.clear();
    for (const proc of this.processors.splice(0)) {
      try {
        proc.close?.();
      } catch (err) {
        errors.push(err);
      }
    }
  }

  private deliver(input: AudioFrameView): number {
    let frame = input;
    for (const proc of this.processors) {
      if (proc.requiredFormat) assertRequiredFormat(proc.name, proc.requiredFormat, frame);
      const next = proc.process(frame);
      if (next === null) return this.lastSeq;
      frame = next;
    }
    const seq = this.lastSeq + 1;
    this.lastSeq = seq;
    frame.seq = seq;
    for (const sink of this.sinks) sink(frame);
    return seq;
  }
}

export class MediaPlane {
  private readonly inbound = new MediaLane();
  private readonly outbound = new MediaLane();

  get lastInboundSeq(): number {
    return this.inbound.lastSeq;
  }

  get lastOutboundSeq(): number {
    return this.outbound.lastSeq;
  }

  addInboundProcessor(proc: AudioProcessor): () => void {
    return this.inbound.addProcessor(proc);
  }

  addOutboundProcessor(proc: AudioProcessor): () => void {
    return this.outbound.addProcessor(proc);
  }

  inboundProcessorsAccept(format: AudioFormat): boolean {
    return this.inbound.processorsAccept(format);
  }

  outboundProcessorsAccept(format: AudioFormat): boolean {
    return this.outbound.processorsAccept(format);
  }

  onInbound(sink: SyncMediaSink): () => void {
    return this.inbound.addSink(sink);
  }

  onOutbound(sink: SyncMediaSink): () => void {
    return this.outbound.addSink(sink);
  }

  pushInbound(
    audio: Uint8Array,
    sampleRateHz: number,
    contextId: string,
    timestampMs: number = Date.now(),
    encoding: AudioEncoding = "pcm_s16le",
    turnEpoch = 0,
  ): number {
    return this.inbound.push(audio, sampleRateHz, contextId, timestampMs, encoding, turnEpoch);
  }

  pushOutbound(
    audio: Uint8Array,
    sampleRateHz: number,
    contextId: string,
    timestampMs: number = Date.now(),
    encoding: AudioEncoding = "pcm_s16le",
    turnEpoch = 0,
  ): number {
    return this.outbound.push(audio, sampleRateHz, contextId, timestampMs, encoding, turnEpoch);
  }

  resetOutbound(): void {
    this.outbound.reset();
  }

  close(): void {
    const errors: unknown[] = [];
    this.inbound.close(errors);
    this.outbound.close(errors);
    if (errors.length > 0) throw new AggregateError(errors, "MediaPlane: audio processors failed to close");
  }
}

function emptyFrame(): AudioFrameView {
  return {
    bytes: NO_BYTES,
    sampleRateHz: 0,
    encoding: "pcm_s16le",
    channels: 1,
    seq: 0,
    turnEpoch: 0,
    contextId: "",
    timestampMs: 0,
  };
}

function assertRequiredFormat(name: string, required: AudioFormat, frame: AudioFrameView): void {
  if (frame.encoding === required.encoding && frame.sampleRateHz === required.sampleRateHz) return;
  throw new Error(
    `AudioProcessor "${name}" requires ${required.encoding}@${String(required.sampleRateHz)}, ` +
      `got ${frame.encoding}@${String(frame.sampleRateHz)}`,
  );
}

import { resolveObjectURL } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAudioWorkletCapture, openMicrophone } from "./index.js";

interface Port {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(data: unknown, transfer?: ArrayBuffer[]): void;
}

interface Processor {
  process(inputs: Float32Array[][]): boolean;
}

type ProcessorConstructor = new (options: unknown) => Processor;

let pendingPort: Port;

class FakeProcessorBase {
  readonly port = pendingPort;
}

class FakeGraphNode {
  connected = false;
  connect(): void {
    this.connected = true;
  }
  disconnect(): void {
    this.connected = false;
  }
}

class FakeAudioContext {
  readonly destination = new FakeGraphNode();
  readonly source = new FakeGraphNode();
  readonly analyser = Object.assign(new FakeGraphNode(), { fftSize: 2048 });
  readonly processors = new Map<string, ProcessorConstructor>();
  readonly moduleUrls: string[] = [];
  moduleFailures = 0;

  readonly audioWorklet = {
    addModule: async (url: string): Promise<void> => {
      this.moduleUrls.push(url);
      if (this.moduleFailures > 0) {
        this.moduleFailures -= 1;
        throw new Error("blocked by content security policy");
      }
      const code = await resolveObjectURL(url)!.text();
      new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", code)(
        FakeProcessorBase,
        (name: string, processor: ProcessorConstructor) => this.processors.set(name, processor),
        this.sampleRate,
      );
    },
  };

  constructor(readonly sampleRate: number) {}

  createMediaStreamSource(): FakeGraphNode {
    return this.source;
  }

  createAnalyser(): FakeGraphNode {
    return this.analyser;
  }
}

let nodes: FakeWorkletNode[] = [];

class FakeWorkletNode extends FakeGraphNode {
  readonly port: Port;
  onprocessorerror: (() => void) | null = null;
  private readonly processor: Processor;

  constructor(context: FakeAudioContext, name: string, options: unknown) {
    super();
    const main: Port = {
      onmessage: null,
      postMessage: (data) => worklet.onmessage?.({ data }),
    };
    const worklet: Port = {
      onmessage: null,
      postMessage: (data, transfer) => main.onmessage?.({ data: structuredClone(data, { transfer }) }),
    };
    this.port = main;
    pendingPort = worklet;
    this.processor = new (context.processors.get(name)!)(options);
    nodes.push(this);
  }

  render(channel: Float32Array): boolean {
    return this.processor.process([[channel]]);
  }
}

const stream = {} as MediaStream;

async function capture(context: FakeAudioContext, onError?: (error: Error) => void) {
  const frames: Int16Array[] = [];
  const handle = await createAudioWorkletCapture({
    context: context as unknown as AudioContext,
    stream,
    targetSampleRateHz: 16_000,
    onFrame: (frame) => frames.push(frame),
    onError,
  });
  return { frames, handle, node: nodes.at(-1)! };
}

function renderTone(node: FakeWorkletNode, frequencyHz: number, sampleRateHz: number, seconds: number): void {
  for (let start = 0; start < sampleRateHz * seconds; start += 128) {
    node.render(
      Float32Array.from({ length: 128 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * frequencyHz * (start + i)) / sampleRateHz)),
    );
  }
}

function rms(frame: Int16Array): number {
  return Math.sqrt(frame.reduce((total, sample) => total + sample * sample, 0) / frame.length);
}

describe("openMicrophone", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [undefined, true],
    ["speech", true],
    ["music", false],
  ] as const)("in %s mode sets echo cancellation and noise suppression to %s", async (audioMode, enabled) => {
    const getUserMedia = vi.fn(async () => stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

    expect(await openMicrophone({ audioMode, deviceId: "mic-1" })).toBe(stream);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: expect.objectContaining({
        deviceId: { exact: "mic-1" },
        echoCancellation: enabled,
        noiseSuppression: enabled,
      }),
    });
  });
});

describe("createAudioWorkletCapture", () => {
  beforeEach(() => {
    nodes = [];
    vi.stubGlobal("AudioWorkletNode", FakeWorkletNode);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([48_000, 44_100])("delivers 20 ms frames from a %i Hz context without clock drift", async (sampleRate) => {
    const { frames, handle, node } = await capture(new FakeAudioContext(sampleRate));

    renderTone(node, 1_000, sampleRate, 10);

    expect(handle.sampleRateHz).toBe(16_000);
    expect(frames).toHaveLength(500);
    expect(new Set(frames.map((frame) => frame.length))).toEqual(new Set([320]));
    expect(rms(frames.at(-1)!)).toBeGreaterThan(11_500);
    expect(rms(frames.at(-1)!)).toBeLessThan(11_700);
  });

  it("filters out microphone content above the target Nyquist", async () => {
    const { frames, node } = await capture(new FakeAudioContext(48_000));

    renderTone(node, 12_000, 48_000, 1);

    expect(Math.max(...frames.slice(1).map(rms))).toBeLessThan(40);
  });

  it("releases the audio graph and delivers nothing after stop", async () => {
    const context = new FakeAudioContext(48_000);
    const { frames, handle, node } = await capture(context);

    handle.stop();

    expect(node.render(new Float32Array(128))).toBe(false);
    renderTone(node, 1_000, 48_000, 1);
    expect(frames).toHaveLength(0);
    expect([context.source.connected, context.analyser.connected, node.connected]).toEqual([false, false, false]);
  });

  it("reports a processor crash", async () => {
    const errors: Error[] = [];
    const { node } = await capture(new FakeAudioContext(48_000), (error) => errors.push(error));

    node.onprocessorerror?.();

    expect(errors.map((error) => error.message)).toEqual(["audio capture worklet failed"]);
  });

  it("loads the processor once per context and releases its URL", async () => {
    const context = new FakeAudioContext(48_000);
    await capture(context);
    await capture(context);

    expect(context.moduleUrls).toHaveLength(1);
    expect(resolveObjectURL(context.moduleUrls[0]!)).toBeUndefined();
  });

  it("surfaces a module load failure and retries on the next capture", async () => {
    const context = new FakeAudioContext(48_000);
    context.moduleFailures = 1;

    await expect(capture(context)).rejects.toThrow("blocked by content security policy");
    const { frames, node } = await capture(context);
    renderTone(node, 1_000, 48_000, 0.1);

    expect(frames.length).toBeGreaterThan(0);
  });

  it("rejects a target rate that is not a positive integer", async () => {
    await expect(
      createAudioWorkletCapture({
        context: new FakeAudioContext(48_000) as unknown as AudioContext,
        stream,
        targetSampleRateHz: 0,
        onFrame: () => undefined,
      }),
    ).rejects.toThrow("capture needs a positive integer target sample rate");
  });
});

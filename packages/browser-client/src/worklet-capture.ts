import type { AudioMode } from "@kuralle-syrinx/core";
import { getWasmBytes } from "@kuralle-syrinx/media-wasm/browser";

const PROCESSOR_NAME = "syrinx-capture";

const PROCESSOR_SOURCE = `
class SyrinxCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { wasmBytes, targetSampleRateHz, frameSamples } = options.processorOptions;
    const kernel = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
    kernel.init_tables();
    const handle = kernel.resampler_create(sampleRate, targetSampleRateHz);
    if (handle < 0) throw new Error("cannot resample " + sampleRate + " Hz to " + targetSampleRateHz + " Hz");
    this.kernel = kernel;
    this.handle = handle;
    this.input = new Float32Array(kernel.memory.buffer, kernel.in_buf_ptr(), kernel.in_buf_len() >> 2);
    this.output = new Int16Array(kernel.memory.buffer, kernel.out_buf_ptr(), kernel.out_buf_len() >> 1);
    this.frameSamples = frameSamples;
    this.frame = new Int16Array(frameSamples);
    this.filled = 0;
    this.stopped = false;
    this.port.onmessage = () => {
      this.stopped = true;
    };
  }

  process(inputs) {
    if (this.stopped) return false;
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    this.input.set(channel);
    const bytes = this.kernel.resample_f32_to_pcm16(this.handle, channel.length * 4);
    if (bytes < 0) throw new Error("media kernel rejected a capture block");
    const count = bytes >> 1;
    for (let offset = 0; offset < count; ) {
      const take = Math.min(count - offset, this.frameSamples - this.filled);
      this.frame.set(this.output.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled === this.frameSamples) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(this.frameSamples);
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor("${PROCESSOR_NAME}", SyrinxCaptureProcessor);
`;

export interface MicrophoneOptions {
  readonly audioMode?: AudioMode;
  readonly deviceId?: string;
}

export function openMicrophone({ audioMode = "speech", deviceId }: MicrophoneOptions = {}): Promise<MediaStream> {
  const voiceProcessing = audioMode === "speech";
  return navigator.mediaDevices.getUserMedia({
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      channelCount: 1,
      echoCancellation: voiceProcessing,
      noiseSuppression: voiceProcessing,
      autoGainControl: true,
    },
  });
}

export interface AudioWorkletCaptureOptions {
  readonly context: AudioContext;
  readonly stream: MediaStream;
  readonly targetSampleRateHz: number;
  readonly frameDurationMs?: number;
  readonly onFrame: (frame: Int16Array) => void;
  readonly onError?: (error: Error) => void;
}

export interface AudioCaptureHandle {
  readonly analyser: AnalyserNode;
  readonly sampleRateHz: number;
  stop(): void;
}

const modules = new WeakMap<BaseAudioContext, Promise<void>>();

function loadProcessor(context: AudioContext): Promise<void> {
  let loading = modules.get(context);
  if (!loading) {
    const url = URL.createObjectURL(new Blob([PROCESSOR_SOURCE], { type: "text/javascript" }));
    loading = context.audioWorklet
      .addModule(url)
      .catch((error: unknown) => {
        modules.delete(context);
        throw error;
      })
      .finally(() => URL.revokeObjectURL(url));
    modules.set(context, loading);
  }
  return loading;
}

export async function createAudioWorkletCapture(options: AudioWorkletCaptureOptions): Promise<AudioCaptureHandle> {
  const { context, stream, targetSampleRateHz, onFrame, onError } = options;
  const frameSamples = Math.round((targetSampleRateHz * (options.frameDurationMs ?? 20)) / 1000);
  if (!Number.isInteger(targetSampleRateHz) || targetSampleRateHz <= 0 || !(frameSamples > 0)) {
    throw new Error("capture needs a positive integer target sample rate and a positive frame duration");
  }
  await loadProcessor(context);

  const node = new AudioWorkletNode(context, PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: "explicit",
    processorOptions: { wasmBytes: getWasmBytes(), targetSampleRateHz, frameSamples },
  });
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = 256;
  let stopped = false;
  node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
    if (!stopped) onFrame(new Int16Array(event.data));
  };
  node.onprocessorerror = () => onError?.(new Error("audio capture worklet failed"));
  source.connect(analyser);
  analyser.connect(node);
  node.connect(context.destination);

  return {
    analyser,
    sampleRateHz: targetSampleRateHz,
    stop() {
      if (stopped) return;
      stopped = true;
      node.port.postMessage("stop");
      node.disconnect();
      analyser.disconnect();
      source.disconnect();
    },
  };
}

import { createAudioWorkletCapture, openMicrophone } from "@kuralle-syrinx/browser-client";

const CAPTURE_SAMPLE_RATE_HZ = 16_000;

export interface Room {
  readonly analyser: AnalyserNode;
  setTv(on: boolean): void;
  leave(): void;
}

export async function openRoom(context: AudioContext, onFrame: (frame: Int16Array, sampleRateHz: number) => void): Promise<Room> {
  const microphone = await openMicrophone();
  const room = context.createMediaStreamDestination();
  const tvVolume = context.createGain();
  tvVolume.gain.value = 0;
  context.createMediaStreamSource(microphone).connect(room);
  tvVolume.connect(room);

  const capture = await createAudioWorkletCapture({
    context,
    stream: room.stream,
    targetSampleRateHz: CAPTURE_SAMPLE_RATE_HZ,
    onFrame: (frame) => onFrame(frame, CAPTURE_SAMPLE_RATE_HZ),
  });

  let tv: AudioBufferSourceNode | undefined;
  const startTv = async (): Promise<void> => {
    if (tv) return;
    tv = context.createBufferSource();
    const response = await fetch("tv.mp3");
    tv.buffer = await context.decodeAudioData(await response.arrayBuffer());
    tv.loop = true;
    tv.connect(tvVolume);
    tv.start();
  };

  return {
    analyser: capture.analyser,
    setTv(on) {
      tvVolume.gain.value = on ? 1 : 0;
      if (on) void startTv();
    },
    leave() {
      tv?.stop();
      capture.stop();
      for (const track of microphone.getTracks()) track.stop();
    },
  };
}

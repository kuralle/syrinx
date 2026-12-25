import { Route, type AudioEncoding, type InterruptTtsPacket, type TextToSpeechAudioPacket, type TextToSpeechEndPacket, type VoiceAgentSession } from "@kuralle-syrinx/core";
import type { ManagedSocket } from "@kuralle-syrinx/ws";
import type { BackgroundAudioMixer } from "./background-audio.js";
import { wireBackgroundAudio } from "./background-audio.js";
import type { PacedPlayoutFrame } from "./paced-playout.js";
import { PacedPlayoutQueue } from "./paced-playout.js";
import { PlayoutProgressEmitter } from "./playout-progress.js";
import { closeSocket } from "./socket-io.js";
import { requireTtsAudioSampleRate } from "./transport-helpers.js";
import { onUserTurnEnd } from "./user-turn-end.js";

export interface TelephonyOutboundCallbacks {
  readonly carrierLabel: string;
  getContextId(): string;
  isActive(): boolean;
  encodeFrames(
    audio: Uint8Array,
    sourceSampleRateHz: number,
    contextId: string,
    encoding: AudioEncoding,
  ): PacedPlayoutFrame[];
  onInterrupt(contextId: string): void;
  onDrain(contextId: string, playout: PacedPlayoutQueue, progress: PlayoutProgressEmitter): void;
  onStop(reason: "send_buffer"): void;
  onClear?(): void;
}

export interface TelephonyOutboundHandle {
  clearPlayout(reason: string): void;
  isIdle(): boolean;
  drainAndClose(deadlineMs: number): Promise<void>;
}

export interface RotatableTurnContext {
  contextId: string;
  contextBase: string;
  turnCounter: number;
}

export function installTelephonyTurnRotation(
  session: VoiceAgentSession,
  disposers: Array<() => void>,
  state: RotatableTurnContext,
): void {
  disposers.push(
    onUserTurnEnd(session.bus, () => {
      if (!state.contextBase) return;
      state.turnCounter += 1;
      const previousContextId = state.contextId;
      state.contextId = `${state.contextBase}-t${String(state.turnCounter)}`;
      session.bus.push(Route.Main, {
        kind: "turn.change",
        contextId: state.contextId,
        previousContextId,
        timestampMs: Date.now(),
        reason: "telephony_turn_complete",
      });
    }),
  );
}

export function wireTelephonyOutboundPipeline(args: {
  readonly session: VoiceAgentSession;
  readonly socket: ManagedSocket;
  readonly disposers: Array<() => void>;
  readonly outboundFrameDurationMs: number;
  readonly maxQueuedOutputAudioMs: number;
  readonly callbacks: TelephonyOutboundCallbacks;
  readonly backgroundAudio?: BackgroundAudioMixer;
}): TelephonyOutboundHandle {
  const { session, socket, disposers, outboundFrameDurationMs, maxQueuedOutputAudioMs, callbacks, backgroundAudio } = args;
  if (backgroundAudio) wireBackgroundAudio(session, backgroundAudio);

  const recordDiscardedPlayout = (discardedMs: number, reason: string): void => {
    if (discardedMs <= 0) return;
    session.bus.push(Route.Critical, {
      kind: "record.assistant_audio",
      contextId: callbacks.getContextId(),
      timestampMs: Date.now(),
      audio: new Uint8Array(0),
      truncate: true,
    });
    session.bus.push(Route.Critical, {
      kind: "metric.conversation",
      contextId: callbacks.getContextId(),
      timestampMs: Date.now(),
      name: `${callbacks.carrierLabel}.${reason}_playout_cleared_ms`,
      value: String(discardedMs),
    });
  };

  const playoutProgress = new PlayoutProgressEmitter(session.bus);
  const playout = new PacedPlayoutQueue(
    outboundFrameDurationMs,
    maxQueuedOutputAudioMs,
    (droppedMs) => {
      recordDiscardedPlayout(droppedMs, "overflow");
    },
    (discardedMs) => {
      callbacks.onStop("send_buffer");
      recordDiscardedPlayout(discardedMs, "send_buffer");
    },
    (lateMs) => {
      session.bus.push(Route.Background, {
        kind: "metric.conversation",
        contextId: callbacks.getContextId(),
        timestampMs: Date.now(),
        name: `${callbacks.carrierLabel}.pacer_deadline_miss`,
        value: String(lateMs),
      });
    },
    playoutProgress.onFramePlayed,
  );
  const interruptedContextIds = new Set<string>();

  disposers.push(
    () => playout.close(),
    onUserTurnEnd(session.bus, ({ contextId }) => {
      interruptedContextIds.delete(contextId);
    }),
    session.bus.on("interrupt.tts", (pkt) => {
      const interrupt = pkt as InterruptTtsPacket;
      interruptedContextIds.add(interrupt.contextId);
      playoutProgress.discard(interrupt.contextId);
      playout.clearInterruptible();
      callbacks.onClear?.();
      callbacks.onInterrupt(interrupt.contextId);
      session.bus.push(Route.Background, {
        kind: "metric.conversation",
        contextId: interrupt.contextId,
        timestampMs: Date.now(),
        name: `${callbacks.carrierLabel}.interrupt_onset_to_media_silent_ms`,
        value: String(Math.max(0, Date.now() - interrupt.timestampMs)),
      });
    }),
    session.bus.on("tts.audio", (pkt) => {
      const audioPacket = pkt as TextToSpeechAudioPacket;
      if (interruptedContextIds.has(audioPacket.contextId)) return;
      if (!callbacks.isActive()) return;
      if (!socket.isOpen) {
        session.bus.push(Route.Background, {
          kind: "metric.conversation",
          contextId: audioPacket.contextId,
          timestampMs: Date.now(),
          name: "websocket.send_after_close",
          value: "1",
        });
        return;
      }
      const sampleRateHz = requireTtsAudioSampleRate(audioPacket.sampleRateHz);
      const audio = backgroundAudio
        ? backgroundAudio.mix(audioPacket.audio, sampleRateHz)
        : audioPacket.audio;
      const frames = callbacks.encodeFrames(
        audio,
        sampleRateHz,
        audioPacket.contextId,
        audioPacket.encoding ?? "pcm_s16le",
      );
      playout.enqueue(frames);
    }),
    session.bus.on("tts.end", (pkt) => {
      const end = pkt as TextToSpeechEndPacket;
      if (interruptedContextIds.has(end.contextId)) return;
      if (!callbacks.isActive()) return;
      callbacks.onDrain(end.contextId, playout, playoutProgress);
    }),
  );

  return {
    clearPlayout: (reason: string) => {
      callbacks.onClear?.();
      recordDiscardedPlayout(playout.clear(), reason);
    },
    isIdle: () => playout.idle,
    drainAndClose: (deadlineMs: number): Promise<void> => {
      if (!socket.isOpen) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const deadlineTimer = setTimeout(() => {
          if (socket.terminate) socket.terminate();
          else socket.dispose();
          resolve();
        }, Math.max(0, deadlineMs - Date.now()));
        const settle = (): void => {
          clearTimeout(deadlineTimer);
          resolve();
        };
        socket.onClose(settle);
        playout.enqueueControl(() => {
          closeSocket(socket, 1001, "server going away");
          settle();
        });
      });
    },
  };
}

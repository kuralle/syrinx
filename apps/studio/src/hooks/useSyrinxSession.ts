import { useCallback, useEffect, useRef, useState } from "react";

import {
  createAudioWorkletCapture,
  SyrinxBrowserClient,
  type AudioCaptureHandle,
  type SyrinxBrowserClientEvent,
  type SyrinxStudioMessage,
} from "@kuralle-syrinx/browser-client";

import {
  applyMessage,
  emptySessionRecord,
  type SessionRecord,
} from "@kuralle-syrinx/browser-client/record";
import {
  INITIAL_AGENT_STATE,
  nextAgentState,
  type AgentStateSnapshot,
} from "@kuralle-syrinx/browser-client/agent-state";

import {
  classifyConnectionFailure,
  probeReachable,
  type ConnectionFailureKind,
  type ServerSentError,
} from "@/lib/connection-failure";
import { classifyMicFailure, type MicFailure } from "@/lib/audio-health";

import { TurnAudioRecorder } from "@kuralle-syrinx/browser-client/turn-recorder";

export type SessionStatus = "offline" | "connecting" | "connected" | "error";

export interface ConnectionFailure {
  readonly kind: ConnectionFailureKind;
  readonly wsUrl: string;
  readonly closeCode?: number;
  readonly closeReason?: string;
  readonly serverError?: ServerSentError;
  readonly transportMessage?: string;
  readonly retryingAttempt?: number;
}

export type ConversationMode = "voice" | "text";

function pcm16Rms(data: ArrayBuffer): number {
  const samples = new Int16Array(data);
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i]! / 32768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples.length);
}

export interface SyrinxSessionControls {
  readonly status: SessionStatus;
  readonly sessionId: string | null;
  readonly errorMessage?: string;
  readonly failure?: ConnectionFailure;
  readonly disconnectedAtMs?: number;
  readonly micActive: boolean;
  readonly micFailure?: MicFailure;
  readonly micAnalyser: AnalyserNode | null;
  readonly playbackLevel: number;
  readonly audioFramesReceived: number;
  readonly peakPlaybackLevel: number;
  readonly playbackState?: AudioContextState;
  readonly inputSampleRateHz: number;
  readonly record: SessionRecord;
  readonly agentState: AgentStateSnapshot;
  readonly mode: ConversationMode;
  readonly textTurnIds: ReadonlySet<string>;
  connect: () => Promise<void>;
  disconnect: () => void;
  clearTranscript: () => void;
  playSample: () => Promise<void>;
  getTurnAudio: (
    turnId: string,
  ) => { wav: Uint8Array; sampleRateHz: number; durationMs: number; truncated: boolean } | undefined;
  setMode: (mode: ConversationMode) => void;
  sendText: (text: string) => void;
  resumePlayback: () => Promise<void>;
}

export function useSyrinxSession(wsUrl: string): SyrinxSessionControls {
  const [status, setStatus] = useState<SessionStatus>("offline");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | undefined>();
  const [failure, setFailure] = useState<ConnectionFailure | undefined>();
  const [disconnectedAtMs, setDisconnectedAtMs] = useState<number | undefined>();
  const [micActive, setMicActive] = useState(false);
  const [micFailure, setMicFailure] = useState<MicFailure | undefined>();
  const [micAnalyser, setMicAnalyser] = useState<AnalyserNode | null>(null);
  const [playbackLevel, setPlaybackLevel] = useState(0);
  const [audioFramesReceived, setAudioFramesReceived] = useState(0);
  const [peakPlaybackLevel, setPeakPlaybackLevel] = useState(0);
  const [playbackState, setPlaybackState] = useState<AudioContextState | undefined>();
  const [inputSampleRateHz, setInputSampleRateHz] = useState(16000);
  const [record, setRecord] = useState<SessionRecord>(() => emptySessionRecord());
  const [agentState, setAgentState] = useState<AgentStateSnapshot>(INITIAL_AGENT_STATE);
  const [mode, setModeState] = useState<ConversationMode>("voice");
  const [textTurnIds, setTextTurnIds] = useState<ReadonlySet<string>>(() => new Set());
  const recordStartedAtRef = useRef<number>(0);
  const recorderRef = useRef<TurnAudioRecorder>(new TurnAudioRecorder());
  const modeRef = useRef<ConversationMode>("voice");
  const seenTurnIdsRef = useRef<Set<string>>(new Set());

  const clientRef = useRef<SyrinxBrowserClient | null>(null);
  const playbackContextRef = useRef<AudioContext | null>(null);
  const captureContextRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const captureRef = useRef<AudioCaptureHandle | null>(null);
  const micRequestRef = useRef(0);
  const readyRef = useRef(false);
  const uplinkContextIdRef = useRef<string>("");
  const playbackDecayRef = useRef<number | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const everOpenedRef = useRef(false);
  const serverErrorRef = useRef<ServerSentError | undefined>(undefined);
  const attemptTokenRef = useRef(0);
  const probeRef = useRef<Promise<boolean | undefined> | null>(null);

  const stopMic = useCallback((): void => {
    micRequestRef.current += 1;
    captureRef.current?.stop();
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    captureRef.current = null;
    mediaStreamRef.current = null;
    void captureContextRef.current?.close();
    captureContextRef.current = null;
    setMicAnalyser(null);
    setMicActive(false);
  }, []);

  const stopPlayback = useCallback((): void => {
    playbackContextRef.current?.close().catch(() => undefined);
    playbackContextRef.current = null;
  }, []);

  const handleMessage = useCallback((message: SyrinxStudioMessage): void => {
    if (message.type === "ready") {
      readyRef.current = true;
      if (!uplinkContextIdRef.current) uplinkContextIdRef.current = crypto.randomUUID();
      if (message.sessionId) setSessionId(message.sessionId);
      if (message.audio?.inputSampleRateHz) setInputSampleRateHz(message.audio.inputSampleRateHz);
      return;
    }
    if (message.type === "error") {
      serverErrorRef.current = {
        component: message.component,
        category: message.category,
        message: message.message,
      };
      return;
    }
    if (message.type === "turn_complete") uplinkContextIdRef.current = crypto.randomUUID();
  }, []);

  const reportFailure = useCallback(async (observed: {
    readonly closeCode?: number;
    readonly closeReason?: string;
    readonly transportMessage?: string;
    readonly retryingAttempt?: number;
  }): Promise<void> => {
    const token = attemptTokenRef.current;
    const everOpened = everOpenedRef.current;
    let reachable: boolean | undefined;
    if (!everOpened) {
      probeRef.current ??= probeReachable(wsUrl);
      reachable = await probeRef.current;
      if (attemptTokenRef.current !== token) return;
    }
    const serverError = serverErrorRef.current;
    setFailure({
      kind: classifyConnectionFailure({ everOpened, reachable, serverError, ...observed }),
      wsUrl,
      ...observed,
      ...(serverError ? { serverError } : {}),
    });
    setStatus("error");
  }, [wsUrl]);

  const startMic = useCallback(async (client: SyrinxBrowserClient, targetRate: number): Promise<void> => {
    const request = (micRequestRef.current += 1);
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    const captureContext = new AudioContext();
    const release = (): void => {
      stream.getTracks().forEach((track) => track.stop());
      void captureContext.close();
    };
    let capture: AudioCaptureHandle;
    try {
      capture = await createAudioWorkletCapture({
        context: captureContext,
        stream,
        targetSampleRateHz: targetRate,
        onFrame: (frame) => {
          if (!readyRef.current || !client.connected) return;
          client.sendAudioPcm(frame, targetRate, { contextId: uplinkContextIdRef.current });
          recorderRef.current.pushFrame(frame);
        },
        onError: (error) => {
          stopMic();
          setMicFailure(classifyMicFailure(error));
        },
      });
    } catch (error) {
      release();
      throw error;
    }
    if (request !== micRequestRef.current) {
      capture.stop();
      release();
      return;
    }

    mediaStreamRef.current = stream;
    captureContextRef.current = captureContext;
    captureRef.current = capture;
    setMicAnalyser(capture.analyser);
    setMicActive(true);
    setMicFailure(undefined);
  }, [stopMic]);

  const requestMic = useCallback((client: SyrinxBrowserClient, targetRate: number): void => {
    void startMic(client, targetRate).catch((error: unknown) => {
      setMicFailure(classifyMicFailure(error));
      setMicActive(false);
    });
  }, [startMic]);

  const setMode = useCallback((next: ConversationMode): void => {
    modeRef.current = next;
    setModeState(next);
    if (next === "text") {
      stopMic();
      setMicFailure(undefined);
      return;
    }
    const client = clientRef.current;
    if (!client?.connected || !readyRef.current) return;
    requestMic(client, inputSampleRateHz);
  }, [inputSampleRateHz, requestMic, stopMic]);

  const sendText = useCallback((text: string): void => {
    const trimmed = text.trim();
    if (trimmed === "") return;
    clientRef.current?.sendText(trimmed);
  }, []);

  const getTurnAudio = useCallback((turnId: string) => {
    const wav = recorderRef.current.getWav(turnId);
    if (!wav) return undefined;
    const entry = recorderRef.current.list().find((t) => t.turnId === turnId);
    if (!entry) return undefined;
    return { wav, sampleRateHz: entry.sampleRateHz, durationMs: entry.durationMs, truncated: entry.truncated };
  }, []);

  const disconnect = useCallback((): void => {
    readyRef.current = false;
    uplinkContextIdRef.current = "";
    unsubscribeRef.current?.();
    unsubscribeRef.current = null;
    stopMic();
    stopPlayback();
    clientRef.current?.close();
    clientRef.current = null;
    setStatus("offline");
    setSessionId(null);
    setPlaybackLevel(0);
  }, [stopMic, stopPlayback]);

  const connect = useCallback(async (opts?: { readonly mic?: boolean }): Promise<void> => {
    const withMic = opts?.mic !== false && modeRef.current === "voice";
    disconnect();
    setStatus("connecting");
    setErrorMessage(undefined);
    setFailure(undefined);
    setDisconnectedAtMs(undefined);
    setMicFailure(undefined);
    setAudioFramesReceived(0);
    setPeakPlaybackLevel(0);
    attemptTokenRef.current += 1;
    everOpenedRef.current = false;
    serverErrorRef.current = undefined;
    probeRef.current = null;

    const playbackContext = new AudioContext();
    await playbackContext.resume();
    playbackContextRef.current = playbackContext;
    setPlaybackState(playbackContext.state);
    playbackContext.addEventListener?.("statechange", () => {
      setPlaybackState(playbackContextRef.current?.state);
    });

    const client = new SyrinxBrowserClient({
      url: wsUrl,
      audioContext: playbackContext,
      jitterBuffer: { targetBufferMs: 100 },
    });
    clientRef.current = client;
    recordStartedAtRef.current = performance.now();
    setRecord(emptySessionRecord({ wsUrl }));
    setAgentState(INITIAL_AGENT_STATE);
    recorderRef.current.reset();
    seenTurnIdsRef.current = new Set();
    setTextTurnIds(new Set());

    unsubscribeRef.current = client.on((event: SyrinxBrowserClientEvent) => {
      if (event.type === "open" || event.type === "reconnected") {
        everOpenedRef.current = true;
        setStatus("connected");
        setFailure(undefined);
        setDisconnectedAtMs(undefined);
        return;
      }
      if (event.type === "close" || event.type === "reconnecting") {
        stopMic();
        if (readyRef.current) {
          if (event.type === "close") readyRef.current = false;
          setDisconnectedAtMs((prev) => prev ?? Date.now());
          setStatus(event.type === "close" ? "offline" : "connecting");
          return;
        }
        void reportFailure(
          event.type === "close"
            ? { closeCode: event.code, closeReason: event.reason }
            : { retryingAttempt: event.attempt },
        );
        return;
      }
      if (event.type === "error") {
        const message = event.error instanceof Error ? event.error.message : "WebSocket error";
        setErrorMessage(message);
        if (!readyRef.current) void reportFailure({ transportMessage: message });
        return;
      }
      if (event.type === "message") {
        const atMs = Math.round(performance.now() - recordStartedAtRef.current);
        const turnId = (event.message as { turnId?: unknown }).turnId;
        if (typeof turnId === "string" && !seenTurnIdsRef.current.has(turnId)) {
          seenTurnIdsRef.current.add(turnId);
          if (modeRef.current === "text") {
            setTextTurnIds((prev) => new Set(prev).add(turnId));
          }
        }
        recorderRef.current.onMessage(event.message);
        setRecord((prev) => applyMessage(prev, event.message, atMs));
        setAgentState((prev) => nextAgentState(prev, event.message, atMs));
        handleMessage(event.message);
        if (withMic && event.message.type === "ready" && event.message.audio?.inputSampleRateHz) {
          requestMic(client, event.message.audio.inputSampleRateHz);
        }
        return;
      }
      if (event.type === "audio") {
        const rms = pcm16Rms(event.data);
        setAudioFramesReceived((n) => n + 1);
        setPeakPlaybackLevel((peak) => Math.max(peak, rms));
        setPlaybackLevel(rms);
        if (playbackDecayRef.current !== null) window.clearTimeout(playbackDecayRef.current);
        playbackDecayRef.current = window.setTimeout(() => setPlaybackLevel(0), 120);
      }
    });

    client.connect();
  }, [disconnect, handleMessage, reportFailure, startMic, stopMic, wsUrl]);

  const playSample = useCallback(async (): Promise<void> => {
    if (!clientRef.current?.connected) await connect({ mic: false });
    const client = clientRef.current;
    const ctx = playbackContextRef.current;
    if (!client || !ctx) return;
    const deadline = Date.now() + 8000;
    while (!(readyRef.current && client.connected)) {
      if (Date.now() > deadline) throw new Error("session not ready for sample playback");
      await new Promise((r) => setTimeout(r, 50));
    }
    const buf = await (await fetch("/sample.wav")).arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(buf);
    const samples = audioBuffer.getChannelData(0);
    const rate = audioBuffer.sampleRate;
    const chunk = Math.max(1, Math.round(rate * 0.02));
    for (let offset = 0; offset < samples.length; offset += chunk) {
      client.sendFloat32Audio(samples.subarray(offset, Math.min(offset + chunk, samples.length)), {
        contextId: uplinkContextIdRef.current,
        fromSampleRateHz: rate,
        toSampleRateHz: inputSampleRateHz,
      });
      await new Promise((r) => setTimeout(r, 20));
    }
  }, [connect, inputSampleRateHz]);

  const resumePlayback = useCallback(async (): Promise<void> => {
    const context = playbackContextRef.current;
    if (!context) return;
    await context.resume();
    setPlaybackState(context.state);
  }, []);

  const clearTranscript = useCallback((): void => {
    setRecord((prev) => ({ ...prev, turns: [], droppedTurns: 0, sessionEvents: [] }));
  }, []);

  useEffect(() => () => {
    disconnect();
    if (playbackDecayRef.current !== null) window.clearTimeout(playbackDecayRef.current);
  }, [disconnect]);

  return {
    status,
    sessionId,
    errorMessage,
    failure,
    disconnectedAtMs,
    micActive,
    micFailure,
    micAnalyser,
    playbackLevel,
    audioFramesReceived,
    peakPlaybackLevel,
    playbackState,
    inputSampleRateHz,
    record,
    agentState,
    mode,
    textTurnIds,
    connect,
    disconnect,
    clearTranscript,
    playSample,
    getTurnAudio,
    setMode,
    sendText,
    resumePlayback,
  };
}

import type { PluginConfig, VoicePlugin } from "@kuralle-syrinx/core";
import type { SocketFactory } from "@kuralle-syrinx/ws";
import { wrapWebSocket, type WebSocketLike } from "@kuralle-syrinx/ws/web";
import { DeepgramFluxSTTPlugin } from "./flux.js";
import { DeepgramSTTPlugin } from "./stt.js";
import { DeepgramTTSPlugin } from "./tts.js";

export interface WorkersAiBinding {
  run(model: string, input: Record<string, unknown>, options: Record<string, unknown>): Promise<unknown>;
}

export interface WorkersAiStage {
  readonly plugin: VoicePlugin;
  readonly config: PluginConfig;
}

interface UpgradeResponse {
  readonly status?: number;
  readonly webSocket?: (WebSocketLike & { accept(): void }) | null;
}

const UNUSED_KEY = "workers-ai";
const SILENT_SPEAK_INTERVAL_MS = 2_000;
const FASTER_THAN_SPEECH_VOICE = "aura-luna-en";
const VOICE = /^aura(?<generation>-2)?-(?<speaker>[a-z]+)-(?<language>[a-z]{2})$/;

export function workersAi(ai: WorkersAiBinding) {
  const openSocket = workersAiSocket(ai);
  const stage = (plugin: VoicePlugin, config: PluginConfig): WorkersAiStage => ({
    plugin,
    config: { ...config, api_key: UNUSED_KEY },
  });
  return {
    nova: (config: PluginConfig = {}) => stage(new DeepgramSTTPlugin(openSocket), config),
    flux: (config: PluginConfig = {}) => stage(new DeepgramFluxSTTPlugin(openSocket), config),
    aura: (config: PluginConfig = {}) =>
      stage(new DeepgramTTSPlugin(openSocket), {
        model: FASTER_THAN_SPEECH_VOICE,
        silent_speak_interval_ms: SILENT_SPEAK_INTERVAL_MS,
        ...config,
      }),
  };
}

function workersAiSocket(ai: WorkersAiBinding): SocketFactory {
  return async (url) => {
    const { model, input } = workersAiRequest(new URL(url).searchParams);
    const response = (await ai.run(model, input, { websocket: true })) as UpgradeResponse;
    const socket = response.webSocket;
    if (!socket) throw new Error(`Workers AI did not open ${model} (status ${String(response.status ?? "unknown")})`);
    socket.accept();
    return wrapWebSocket(socket);
  };
}

function workersAiRequest(params: URLSearchParams): { readonly model: string; readonly input: Record<string, unknown> } {
  const { model = "", ...input } = Object.fromEntries(params);
  if (params.getAll("keyterm").length > 1) throw new Error("Workers AI accepts one keyterm");
  if (model === "nova-3") return { model: "@cf/deepgram/nova-3", input };
  if (model === "flux-general-en") return { model: "@cf/deepgram/flux", input };
  const voice = VOICE.exec(model)?.groups;
  if (!voice) throw new Error(`Workers AI does not host the Deepgram model "${model}"`);
  const { generation, speaker, language } = voice;
  return { model: generation ? `@cf/deepgram/aura-2-${language}` : "@cf/deepgram/aura-1", input: { ...input, speaker } };
}

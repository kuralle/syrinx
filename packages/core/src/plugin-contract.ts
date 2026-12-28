import type { AudioFormat } from "./packets.js";
import type { PipelineBus } from "./pipeline-bus.js";

export type EndpointingOwner = "provider_stt" | "smart_turn";

export interface EndpointingCapability {
  readonly owner: EndpointingOwner;
  readonly disableConfig?: PluginConfig;
  readonly supportsSpeculative?: boolean;
}

export interface SttReconfigurePartial {
  readonly keyterms?: readonly string[];
  readonly eotThreshold?: number;
  readonly eagerEotThreshold?: number;
  readonly eotTimeoutMs?: number;
  readonly endpointingMs?: number;
  readonly vadThreshold?: number;
  readonly languageHints?: readonly string[];
  readonly language?: string;
  readonly contextText?: string;
}

export interface SttReconfigure {
  reconfigure(partial: SttReconfigurePartial): void;
}

export interface AudioCapabilities {
  readonly supportedInputFormats?: readonly AudioFormat[];
  readonly supportedOutputFormats?: readonly AudioFormat[];
}

export interface VoicePlugin {
  readonly audioCapabilities?: AudioCapabilities;

  readonly endpointingCapability?: EndpointingCapability;

  readonly sttReconfigure?: SttReconfigure;

  readonly speculative?: boolean;

  bindIuLedger?(ledger: import("./iu-ledger.js").IuLedger): void;

  bindIsListening?(isListening: () => boolean): void;

  readonly watchesFirstAudio?: boolean;

  bindTranscriptViews?(views: import("./transcript-views.js").TranscriptViews): void;

  initialize(bus: PipelineBus, config: PluginConfig): Promise<void>;

  prewarm?(): Promise<void>;

  close(): Promise<void>;
}

export type PluginConfig = Record<string, unknown>;

export function requireStringConfig(
  config: PluginConfig,
  key: string,
): string {
  const value = config[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Plugin config missing required key: ${key}`);
  }
  return value;
}

export function optionalStringConfig(
  config: PluginConfig,
  key: string,
): string | undefined {
  const value = config[key];
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

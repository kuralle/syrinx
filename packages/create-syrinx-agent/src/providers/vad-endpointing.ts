import type { EndpointingProvider, VadProvider } from "../options.js";
import type { SidecarPluginEmission } from "./types.js";

const PKG_VERSION = "^6.0.1";

export const VAD_SIDECAR_PROVIDERS: Readonly<Record<VadProvider, SidecarPluginEmission | undefined>> = {
  "silero-vad": {
    packageName: "@kuralle-syrinx/silero-vad",
    packageVersion: PKG_VERSION,
    className: "SileroVADPlugin",
    slot: "vad",
    envKeys: [],
    configFields: () => [],
  },
};

export const ENDPOINTING_SIDECAR_PROVIDERS: Readonly<Record<EndpointingProvider, SidecarPluginEmission | undefined>> = {
  "pipecat-smart-turn": {
    packageName: "@kuralle-syrinx/pipecat-smart-turn",
    packageVersion: PKG_VERSION,
    className: "PipecatEOSPlugin",
    slot: "eos",
    envKeys: [],
    configFields: () => [],
  },
  vap: undefined,
};

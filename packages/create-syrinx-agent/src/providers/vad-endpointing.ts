import type { EndpointingProvider, VadProvider } from "../options.js";
import type { SidecarPluginEmission } from "./types.js";

const PKG_VERSION = "^6.1.1";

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
  "turn-detector": {
    packageName: "@kuralle-syrinx/turn-detector",
    packageVersion: PKG_VERSION,
    className: "TurnDetectorPlugin",
    slot: "eos",
    envKeys: [],
    configFields: () => [],
  },
  vap: undefined,
};

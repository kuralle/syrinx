import type { EndpointingProvider, VadProvider } from "../options.js";
import { SYRINX_VERSION } from "../version.js";
import type { SidecarPluginEmission } from "./types.js";

export const VAD_SIDECAR_PROVIDERS: Readonly<Record<VadProvider, SidecarPluginEmission>> = {
  "silero-vad": {
    packageName: "@kuralle-syrinx/silero-vad",
    packageVersion: SYRINX_VERSION,
    className: "SileroVADPlugin",
  },
};

export const ENDPOINTING_SIDECAR_PROVIDERS: Readonly<Record<EndpointingProvider, SidecarPluginEmission>> = {
  "turn-detector": {
    packageName: "@kuralle-syrinx/turn-detector",
    packageVersion: SYRINX_VERSION,
    className: "TurnDetectorPlugin",
  },
};

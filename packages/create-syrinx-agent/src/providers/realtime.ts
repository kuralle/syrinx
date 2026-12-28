import type { RealtimeProvider } from "../options.js";
import { SYRINX_VERSION } from "../version.js";
import type { RealtimeProviderEmission } from "./types.js";

export const REALTIME_PROVIDERS: Readonly<Record<RealtimeProvider, RealtimeProviderEmission>> = {
  realtime: {
    packageName: "@kuralle-syrinx/realtime",
    packageVersion: SYRINX_VERSION,
    envKeys: [{ key: "OPENAI_API_KEY", required: true }],
    importLines: [`import { fromOpenAIRealtime } from "@kuralle-syrinx/realtime";`],
    adapterExpr: (envRef, socketFactoryIdent) => `fromOpenAIRealtime({ apiKey: ${envRef("OPENAI_API_KEY")}, socketFactory: ${socketFactoryIdent} })`,
  },
  grok: {
    packageName: "@kuralle-syrinx/grok",
    packageVersion: SYRINX_VERSION,
    envKeys: [{ key: "XAI_API_KEY", required: true }],
    importLines: [`import { fromGrokRealtime } from "@kuralle-syrinx/grok/realtime";`],
    adapterExpr: (envRef, socketFactoryIdent) => `fromGrokRealtime({ apiKey: ${envRef("XAI_API_KEY")}, socketFactory: ${socketFactoryIdent} })`,
  },
};

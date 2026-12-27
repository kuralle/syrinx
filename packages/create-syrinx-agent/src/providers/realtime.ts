import type { RealtimeProvider } from "../options.js";
import type { RealtimeProviderEmission } from "./types.js";

const PKG_VERSION = "^6.1.1";

export const REALTIME_PROVIDERS: Readonly<Record<RealtimeProvider, RealtimeProviderEmission | undefined>> = {
  realtime: {
    packageName: "@kuralle-syrinx/realtime",
    packageVersion: PKG_VERSION,
    envKeys: [{ key: "OPENAI_API_KEY", required: true }],
    importLines: [`import { fromOpenAIRealtime } from "@kuralle-syrinx/realtime";`],
    adapterExpr: (envRef, socketFactoryIdent) => `fromOpenAIRealtime({ apiKey: ${envRef("OPENAI_API_KEY")}, socketFactory: ${socketFactoryIdent} })`,
  },
  grok: {
    packageName: "@kuralle-syrinx/grok",
    packageVersion: PKG_VERSION,
    envKeys: [{ key: "XAI_API_KEY", required: true }],
    importLines: [`import { fromGrokRealtime } from "@kuralle-syrinx/grok/realtime";`],
    adapterExpr: (envRef, socketFactoryIdent) => `fromGrokRealtime({ apiKey: ${envRef("XAI_API_KEY")}, socketFactory: ${socketFactoryIdent} })`,
  },
};

import type { ReasonerProvider } from "../options.js";
import type { ReasonerProviderEmission } from "./types.js";

const PKG_VERSION = "^4.3.0";
const OPENAI_SDK_VERSION = "^3.0.67";
const AI_SDK_VERSION = "^6.0.0";
const MASTRA_CORE_VERSION = "^1.41.0";

export const SYSTEM_PROMPT_CONST = "SYSTEM_PROMPT";

export const REASONER_PROVIDERS: Readonly<Record<ReasonerProvider, ReasonerProviderEmission | undefined>> = {
  aisdk: {
    packageName: "@kuralle-syrinx/aisdk",
    packageVersion: PKG_VERSION,
    extraPackages: { "@ai-sdk/openai": OPENAI_SDK_VERSION, ai: AI_SDK_VERSION },
    envKeys: [{ key: "OPENAI_API_KEY", required: true }],
    importLines: () => [
      `import { fromStreamText } from "@kuralle-syrinx/aisdk";`,
      `import { createOpenAI } from "@ai-sdk/openai";`,
    ],
    preludeLines: (envRef) => [`const openai = createOpenAI({ apiKey: ${envRef("OPENAI_API_KEY")} });`],
    reasonerExpr: `fromStreamText({ model: openai("gpt-4.1-mini"), system: ${SYSTEM_PROMPT_CONST} })`,
  },
  mastra: {
    packageName: "@kuralle-syrinx/mastra",
    packageVersion: PKG_VERSION,
    extraPackages: { "@ai-sdk/openai": OPENAI_SDK_VERSION, "@mastra/core": MASTRA_CORE_VERSION },
    envKeys: [{ key: "OPENAI_API_KEY", required: true }],
    importLines: () => [
      `import { fromMastraAgent, type MastraAgentLike } from "@kuralle-syrinx/mastra";`,
      `import { createOpenAI } from "@ai-sdk/openai";`,
      `import { Agent as MastraAgent } from "@mastra/core/agent";`,
    ],
    preludeLines: (envRef) => [
      `const openai = createOpenAI({ apiKey: ${envRef("OPENAI_API_KEY")} });`,
      `const mastraAgent = new MastraAgent({`,
      `  id: "syrinx-agent",`,
      `  name: "syrinx-agent",`,
      `  instructions: ${SYSTEM_PROMPT_CONST},`,
      `  model: openai("gpt-4.1-mini"),`,
      `});`,
    ],
    reasonerExpr: `fromMastraAgent(mastraAgent as unknown as MastraAgentLike)`,
  },
  kuralle: undefined,
};

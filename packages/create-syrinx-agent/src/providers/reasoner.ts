import type { ReasonerProvider } from "../options.js";
import { SYRINX_VERSION } from "../version.js";
import type { ReasonerProviderEmission } from "./types.js";

const OPENAI_SDK_VERSION = "^4.0.0";
const AI_SDK_VERSION = "^7.0.0";
const MASTRA_CORE_VERSION = "^1.47.0";
const KURALLE_VERSION = "^0.32.0";
const ZOD_VERSION = "^4.1.8";

export const SYSTEM_PROMPT_CONST = "SYSTEM_PROMPT";

export const REASONER_PROVIDERS: Readonly<Record<ReasonerProvider, ReasonerProviderEmission>> = {
  aisdk: {
    packageName: "@kuralle-syrinx/aisdk",
    packageVersion: SYRINX_VERSION,
    extraPackages: { "@ai-sdk/openai": OPENAI_SDK_VERSION, ai: AI_SDK_VERSION },
    envKeys: [{ key: "OPENAI_API_KEY", required: true }],
    importLines: [
      `import { fromStreamText } from "@kuralle-syrinx/aisdk";`,
      `import { createOpenAI } from "@ai-sdk/openai";`,
    ],
    preludeLines: (envRef) => [`const openai = createOpenAI({ apiKey: ${envRef("OPENAI_API_KEY")} });`],
    reasonerExpr: `fromStreamText({ model: openai("gpt-4.1-mini"), system: ${SYSTEM_PROMPT_CONST} })`,
  },
  mastra: {
    packageName: "@kuralle-syrinx/mastra",
    packageVersion: SYRINX_VERSION,
    extraPackages: { "@ai-sdk/openai": OPENAI_SDK_VERSION, "@mastra/core": MASTRA_CORE_VERSION },
    envKeys: [{ key: "OPENAI_API_KEY", required: true }],
    importLines: [
      `import { fromMastraAgent } from "@kuralle-syrinx/mastra";`,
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
    reasonerExpr: `fromMastraAgent(mastraAgent)`,
  },
  kuralle: {
    packageName: "@kuralle-syrinx/kuralle",
    packageVersion: SYRINX_VERSION,
    extraPackages: {
      "@ai-sdk/openai": OPENAI_SDK_VERSION,
      "@kuralle-agents/core": KURALLE_VERSION,
      ai: AI_SDK_VERSION,
      zod: ZOD_VERSION,
    },
    envKeys: [{ key: "OPENAI_API_KEY", required: true }],
    importLines: [
      `import { randomUUID } from "node:crypto";`,
      `import { fromKuralleRuntime } from "@kuralle-syrinx/kuralle";`,
      `import { createRuntime, defineAgent, MemoryStore } from "@kuralle-agents/core";`,
      `import { createOpenAI } from "@ai-sdk/openai";`,
    ],
    moduleLines: (envRef) => [
      `const openai = createOpenAI({ apiKey: ${envRef("OPENAI_API_KEY")} });`,
      ``,
      `const runtime = createRuntime({`,
      `  agents: [`,
      `    defineAgent({ id: "assistant", model: openai("gpt-4.1-mini"), instructions: ${SYSTEM_PROMPT_CONST} }),`,
      `  ],`,
      `  defaultAgentId: "assistant",`,
      `  sessionStore: new MemoryStore(),`,
      `});`,
    ],
    preludeLines: () => [],
    reasonerExpr: `fromKuralleRuntime(runtime, { sessionId: randomUUID() })`,
    workerHost: {
      extraPackages: { "@kuralle-agents/cf-agent": KURALLE_VERSION },
      importLines: [
        `import { KuralleAgent } from "@kuralle-agents/cf-agent";`,
        `import { defineAgent } from "@kuralle-agents/core";`,
        `import { fromKuralleRuntime } from "@kuralle-syrinx/kuralle";`,
        `import { createOpenAI } from "@ai-sdk/openai";`,
      ],
      className: "ChatAgent",
      classLines: [
        `class ChatAgent extends KuralleAgent<Env> {`,
        `  protected override getAgents() {`,
        `    return [`,
        `      defineAgent({`,
        `        id: "assistant",`,
        `        model: createOpenAI({ apiKey: this.env.OPENAI_API_KEY })("gpt-4.1-mini"),`,
        `        instructions: ${SYSTEM_PROMPT_CONST},`,
        `      }),`,
        `    ];`,
        `  }`,
        ``,
        `  protected override getDefaultAgentId() {`,
        `    return "assistant";`,
        `  }`,
        `}`,
      ],
      reasonerExpr: `fromKuralleRuntime(() => agent.getRuntime(), { sessionId: agent.getDurableObjectId() })`,
    },
  },
};

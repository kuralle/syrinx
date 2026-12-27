import { createOpenAI } from "@ai-sdk/openai";
import { createRuntime, defineAgent, defineProcedure, defineSkill, defineTool, MemoryStore } from "@kuralle-agents/core";
import type { VectorizeIndex } from "@cloudflare/workers-types";
import { earlyKnowledge, fromKuralleRuntime, type EarlyKnowledgeOptions } from "@kuralle-syrinx/kuralle";
import type { Reasoner } from "@kuralle-syrinx/core";
import { embed, type EmbeddingModel } from "ai";
import { z } from "zod";

const DEFAULT_MODEL = "gpt-4.1-mini";
const KNOWLEDGE_SOURCE = "kuralle-university-kb";

const SCHOLARSHIP_SKILL = defineSkill({
  name: "scholarship-guidance",
  description: "Guide students through scholarship eligibility and application steps",
  instructions: `# Scholarship Guidance

1. Ask whether the student is seeking merit-based aid, need-based aid, or both.
2. For merit: cite the Dean's Merit Scholarship (GPA ≥ 3.5).
3. For need: cite the Need-Based Grant (FAFSA required).
4. Always mention the application deadline of February 15.`,
});

let bookingCounter = 0;

const advisorAppointment = defineProcedure<{ name: string; program: string; preferredDate: string }>({
  id: "advisor_appointment",
  description: "Book an appointment with an academic advisor.",
  stateSchema: z.object({ name: z.string(), program: z.string(), preferredDate: z.string() }),
  instructions:
    "Read the name, program and date back and ask the student to confirm. After booking, say the exact booking reference.",
  actions: {
    book: {
      description: "Book the appointment.",
      requiresConfirmation: true,
      effect: "non_idempotent_write",
      completesProcedure: true,
      execute: async () => {
        bookingCounter += 1;
        return { bookingRef: `ADV-${bookingCounter}` };
      },
    },
  },
});

const requestTranscriptTool = defineTool({
  name: "request_transcript",
  description:
    "Request an official academic transcript. Ask for the student ID first, and say the exact request reference afterwards.",
  input: z.object({ studentId: z.string() }),
  execute: async ({ studentId }) => ({ requestRef: `TR-${studentId}` }),
});

export interface KuralleRealtimeEnv {
  readonly OPENAI_API_KEY?: string;
  readonly OPENAI_MODEL?: string;
  readonly VECTORIZE: VectorizeIndex;
}

export interface CreateRealtimeKuralleReasonerOptions {
  readonly sessionId: string;
  readonly userId?: string;
}

let university: ReturnType<typeof createUniversity> | undefined;

function vectorizeRetriever(index: VectorizeIndex, model: EmbeddingModel): EarlyKnowledgeOptions["retriever"] {
  return {
    async retrieve(query, { topK } = {}) {
      const { embedding } = await embed({ model, value: query });
      const { matches } = await index.query(embedding, { topK, returnMetadata: "all" });
      return matches.map(({ id, score, metadata }) => ({
        id,
        score,
        text: String(metadata?.["_document"] ?? ""),
        sourceId: String(metadata?.["sourceDocId"] ?? KNOWLEDGE_SOURCE),
      }));
    },
  };
}

function createUniversity(env: KuralleRealtimeEnv) {
  const apiKey = requireKey(env.OPENAI_API_KEY, "OPENAI_API_KEY");
  const openai = createOpenAI({ apiKey });
  const model = openai(env.OPENAI_MODEL?.trim() || DEFAULT_MODEL);
  const { knowledge, prepare } = earlyKnowledge({
    retriever: vectorizeRetriever(env.VECTORIZE, openai.embedding("text-embedding-3-small")),
  });

  const agent = defineAgent({
    id: "university",
    model,
    instructions:
      "You are a friendly university support assistant. Answer admissions, program, tuition, and scholarship questions clearly and concisely for voice.",
    knowledge: { autoRetrieve: true },
    skills: [SCHOLARSHIP_SKILL],
    procedures: [advisorAppointment],
    tools: { request_transcript: requestTranscriptTool },
    memory: { workingMemory: { autoLoad: [{ scope: "user", key: "USER" }] } },
  });

  const runtime = createRuntime({
    agents: [agent],
    defaultAgentId: "university",
    sessionStore: new MemoryStore(),
    knowledge,
  });
  return { runtime, prepare };
}

export async function createRealtimeKuralleReasoner(
  env: KuralleRealtimeEnv,
  opts: CreateRealtimeKuralleReasonerOptions,
): Promise<Reasoner> {
  const { runtime, prepare } = (university ??= createUniversity(env));
  return fromKuralleRuntime(runtime, {
    sessionId: opts.sessionId,
    userId: opts.userId ?? "voice",
    prepare,
  });
}

export type KuralleCascadeEnv = KuralleRealtimeEnv;
export type CreateCascadeKuralleReasonerOptions = CreateRealtimeKuralleReasonerOptions;
export const createCascadeKuralleReasoner = createRealtimeKuralleReasoner;

function requireKey(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`${name} is required to start a realtime voice session`);
  return trimmed;
}

import type { KnowledgeProviderConfig } from "@kuralle-agents/core";

type Retriever = NonNullable<KnowledgeProviderConfig["retriever"]>;

export interface EarlyKnowledgeOptions {
  readonly retriever: Retriever;
  readonly topK?: number;
}

interface Lookup {
  readonly startedAt: number;
  readonly results: ReturnType<Retriever["retrieve"]>;
}

const DEFAULT_TOP_K = 5;
const LOOKUP_LIFETIME_MS = 30_000;

export function earlyKnowledge({ retriever, topK = DEFAULT_TOP_K }: EarlyKnowledgeOptions) {
  const lookups = new Map<string, Lookup>();

  const current = (query: string): Lookup | undefined => {
    for (const [key, { startedAt }] of lookups) if (Date.now() - startedAt > LOOKUP_LIFETIME_MS) lookups.delete(key);
    return lookups.get(query);
  };

  const early: Retriever = {
    retrieve(query, options = {}) {
      const search = (): Lookup["results"] => retriever.retrieve(query, options);
      if (options.filter || options.topK !== topK) return search();
      const ready = current(query);
      lookups.delete(query);
      return ready?.results.catch(search) ?? search();
    },
  };

  return {
    async prepare(query: string): Promise<void> {
      if (current(query)) return;
      const results = retriever.retrieve(query, { topK });
      lookups.set(query, { startedAt: Date.now(), results });
      try {
        await results;
      } catch (err) {
        lookups.delete(query);
        throw err;
      }
    },
    knowledge: { defaults: { topK }, retriever: early } satisfies KnowledgeProviderConfig,
  };
}

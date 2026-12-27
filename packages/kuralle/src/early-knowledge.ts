type Embedding = readonly number[];

export interface EarlyEmbedder {
  embed(text: string): Promise<Embedding>;
}

export interface EarlySearchOptions {
  readonly topK?: number;
  readonly filter?: Record<string, unknown>;
  readonly queryEmbedding?: Embedding;
  readonly includeEmbeddings?: boolean;
}

export interface EarlyRetriever<Result> {
  retrieve(query: string, options?: EarlySearchOptions): Promise<Result[]>;
}

export interface EarlyKnowledgeOptions<Result> {
  readonly embedder: EarlyEmbedder;
  readonly retriever: EarlyRetriever<Result>;
  readonly topK?: number;
}

interface Lookup<Result> {
  readonly startedAt: number;
  readonly embedding: Promise<Embedding>;
  readonly results: Promise<Result[]>;
}

const DEFAULT_TOP_K = 5;
const LOOKUP_LIFETIME_MS = 30_000;

export function earlyKnowledge<Result>({ embedder, retriever, topK = DEFAULT_TOP_K }: EarlyKnowledgeOptions<Result>) {
  const lookups = new Map<string, Lookup<Result>>();

  const current = (query: string): Lookup<Result> | undefined => {
    for (const [key, { startedAt }] of lookups) if (Date.now() - startedAt > LOOKUP_LIFETIME_MS) lookups.delete(key);
    return lookups.get(query);
  };

  return {
    async prepare(query: string): Promise<void> {
      if (current(query)) return;
      const embedding = embedder.embed(query);
      const results = embedding.then((queryEmbedding) =>
        retriever.retrieve(query, { topK, queryEmbedding, includeEmbeddings: true }),
      );
      lookups.set(query, { startedAt: Date.now(), embedding, results });
      try {
        await results;
      } catch (err) {
        lookups.delete(query);
        throw err;
      }
    },
    knowledge: {
      defaults: { topK },
      embedder: {
        embed: (text: string): Promise<Embedding> =>
          current(text)?.embedding.catch(() => embedder.embed(text)) ?? embedder.embed(text),
      },
      retriever: {
        retrieve(query: string, options: EarlySearchOptions = {}): Promise<Result[]> {
          const search = (): Promise<Result[]> => retriever.retrieve(query, options);
          if (options.filter || options.topK !== topK) return search();
          const ready = current(query);
          lookups.delete(query);
          return ready?.results.catch(search) ?? search();
        },
      },
    },
  };
}

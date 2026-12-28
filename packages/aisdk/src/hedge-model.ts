import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";

type Model = Parameters<typeof wrapLanguageModel>[0]["model"];
type StreamCall = Parameters<NonNullable<LanguageModelMiddleware["wrapStream"]>>[0];
type StreamResult = Awaited<ReturnType<StreamCall["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

export interface HedgeModelOptions {
  readonly afterMs?: number;
}

interface Answer {
  readonly result: StreamResult;
  readonly opening: readonly StreamPart[];
  readonly rest: ReadableStreamDefaultReader<StreamPart>;
  readonly request: AbortController;
}

const DEFAULT_HEDGE_AFTER_MS = 1_000;
const BEFORE_THE_ANSWER: ReadonlySet<StreamPart["type"]> = new Set(["stream-start", "response-metadata", "raw"]);

export function hedgeModel(model: Model, { afterMs = DEFAULT_HEDGE_AFTER_MS }: HedgeModelOptions = {}): Model {
  return wrapLanguageModel({
    model,
    middleware: { specificationVersion: "v4", wrapStream: (call) => streamFromFirstToAnswer(call, afterMs) },
  });
}

async function streamFromFirstToAnswer({ model, params }: StreamCall, afterMs: number): Promise<StreamResult> {
  const requests: AbortController[] = [];

  const ask = async (): Promise<Answer> => {
    const request = new AbortController();
    requests.push(request);
    const abortSignal = params.abortSignal ? AbortSignal.any([params.abortSignal, request.signal]) : request.signal;
    const result = await model.doStream({ ...params, abortSignal });
    const rest = result.stream.getReader();
    const opening: StreamPart[] = [];
    while (true) {
      const { done, value } = await rest.read();
      if (done) break;
      if (value.type === "error") throw value.error;
      opening.push(value);
      if (!BEFORE_THE_ANSWER.has(value.type)) break;
    }
    return { result, opening, rest, request };
  };

  const first = ask();
  const second = isLate(first, afterMs).then((late) => (late && !params.abortSignal?.aborted ? ask() : first));
  const winner = await Promise.any([first, second]).catch((error: AggregateError) => {
    throw error.errors[0];
  });
  for (const request of requests) if (request !== winner.request) request.abort();
  return { ...winner.result, stream: resumed(winner) };
}

async function isLate(answer: Promise<unknown>, afterMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), afterMs);
  });
  const settled = answer.then(
    () => false,
    () => false,
  );
  const result = await Promise.race([settled, late]);
  clearTimeout(timer);
  return result;
}

function resumed({ opening, rest, request }: Answer): ReadableStream<StreamPart> {
  return new ReadableStream<StreamPart>({
    start(controller) {
      for (const part of opening) controller.enqueue(part);
    },
    async pull(controller) {
      const { done, value } = await rest.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      request.abort();
      await rest.cancel(reason);
    },
  });
}

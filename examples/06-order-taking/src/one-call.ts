import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";

type Model = Parameters<typeof wrapLanguageModel>[0]["model"];
type StreamCall = Parameters<NonNullable<LanguageModelMiddleware["wrapStream"]>>[0];
type Prompt = StreamCall["params"]["prompt"];
type StreamResult = Awaited<ReturnType<StreamCall["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

export interface Spoken {
  readonly say: string;
  readonly ask?: string;
}

type Openings = Readonly<Record<string, readonly string[]>>;

export function speakToolReplies(model: Model, openings: Openings): Model {
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      wrapStream: async ({ doStream, params }) => {
        const reply = replyFromTools(params.prompt);
        if (reply) return { stream: streamOf(reply) };
        const result = await doStream();
        return { ...result, stream: result.stream.pipeThrough(openWith(openings, params.prompt.length)) };
      },
    },
  });
}

function replyFromTools(prompt: Prompt): string | undefined {
  const lastOther = prompt.findLastIndex(({ role }) => role !== "tool");
  const replies = prompt.slice(lastOther + 1).flatMap((message) =>
    message.role === "tool"
      ? message.content.map((part) => (part.type === "tool-result" && part.output.type === "json" && isSpoken(part.output.value) ? part.output.value : undefined))
      : [],
  );
  const spoken = replies.filter((reply) => reply !== undefined);
  if (spoken.length === 0 || spoken.length < replies.length) return undefined;
  return [...spoken.map(({ say }) => say), spoken.at(-1)?.ask].filter(Boolean).join(" ");
}

function isSpoken(result: unknown): result is Spoken {
  return result !== null && typeof result === "object" && "say" in result && typeof result.say === "string";
}

function openWith(openings: Openings, turn: number): TransformStream<StreamPart, StreamPart> {
  let hasSpoken = false;
  return new TransformStream({
    transform(part, controller) {
      const choices = part.type === "tool-input-start" && !hasSpoken ? openings[part.toolName] : undefined;
      if (choices) {
        const id = "opening";
        controller.enqueue({ type: "text-start", id });
        controller.enqueue({ type: "text-delta", id, delta: `${choices[turn % choices.length] ?? ""} ` });
        controller.enqueue({ type: "text-end", id });
      }
      hasSpoken ||= choices !== undefined || part.type === "text-delta";
      controller.enqueue(part);
    },
  });
}

function streamOf(text: string): ReadableStream<StreamPart> {
  const id = "reply";
  const parts: StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id },
    { type: "text-delta", id, delta: text },
    { type: "text-end", id },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 0, text: 0, reasoning: 0 },
      },
    },
  ];
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

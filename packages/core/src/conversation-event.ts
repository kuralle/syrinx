export interface ConversationEvent {
  readonly component: string;
  readonly type: string;
  readonly data: Readonly<Record<string, string>>;
  readonly timestampMs: number;
}

export function createConversationEventStream(): [
  ReadableStream<ConversationEvent>,
  (event: ConversationEvent) => void,
] {
  let controller: ReadableStreamDefaultController<ConversationEvent> | null =
    null;

  const stream = new ReadableStream<ConversationEvent>({
    start(c) {
      controller = c;
    },
    cancel() {
      controller = null;
    },
  });

  const push = (event: ConversationEvent): void => {
    if (controller && stream.locked) {
      try {
        controller.enqueue(event);
      } catch {
      }
    }
  };

  return [stream, push];
}

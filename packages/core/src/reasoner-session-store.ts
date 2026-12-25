import type { ReasonerMessage } from "./reasoner.js";

export interface ReasonerSessionStore {
  load(sessionId: string): Promise<readonly ReasonerMessage[]> | readonly ReasonerMessage[];
  save(sessionId: string, messages: readonly ReasonerMessage[]): Promise<void> | void;
  clear(sessionId: string): Promise<void> | void;
}

export class InMemoryReasonerSessionStore implements ReasonerSessionStore {
  private readonly sessions = new Map<string, readonly ReasonerMessage[]>();

  load(sessionId: string): readonly ReasonerMessage[] {
    return this.sessions.get(sessionId) ?? [];
  }

  save(sessionId: string, messages: readonly ReasonerMessage[]): void {
    this.sessions.set(sessionId, [...messages]);
  }

  clear(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

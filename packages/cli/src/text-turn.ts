import { randomUUID } from "node:crypto";

import { Route, type VoiceAgentSession, type VoiceAgentSessionEvents } from "@kuralle-syrinx/core";

import { CliError, EXIT_CODES } from "./exit-codes.js";
import type { SessionFactory } from "./turn-runner.js";

const DEFAULT_TIMEOUT_MS = 60_000;

export interface DriveTextOptions {
  readonly session: VoiceAgentSession | SessionFactory;
  readonly message: string;
  readonly timeoutMs?: number;
}

export interface TextTurnResult {
  readonly reply: string;
  readonly ttftMs: number;
  readonly totalMs: number;
  readonly toolCalls: number;
}

async function resolveSession(session: VoiceAgentSession | SessionFactory): Promise<VoiceAgentSession> {
  return typeof session === "function" ? session() : session;
}

export async function driveText(opts: DriveTextOptions): Promise<TextTurnResult> {
  const session = await resolveSession(opts.session);
  const contextId = randomUUID();

  const t0 = performance.now();
  let ttftMs = -1;
  let reply = "";
  let toolCalls = 0;

  const on = <K extends keyof VoiceAgentSessionEvents>(event: K, handler: VoiceAgentSessionEvents[K]): void => {
    session.on(event, handler);
  };

  const finished = new Promise<void>((resolveFinished, reject) => {
    const timeout = setTimeout(() => {
      reject(new CliError(EXIT_CODES.BACKEND, `agent did not finish within ${String(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)}ms`));
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    on("agent_text_delta", (event) => {
      if (event.turnId !== contextId) return;
      if (ttftMs < 0) ttftMs = performance.now() - t0;
      reply += event.delta;
    });
    on("agent_tool_call", (event) => {
      if (event.turnId !== contextId) return;
      toolCalls += 1;
    });
    on("agent_finished", (event) => {
      if (event.turnId !== contextId) return;
      clearTimeout(timeout);
      resolveFinished();
    });
    on("error", (event) => {
      clearTimeout(timeout);
      reject(new CliError(EXIT_CODES.BACKEND, `agent failed: ${event.message} (${event.stage}/${event.category})`));
    });
  });

  void finished.catch(() => {});

  try {
    await session.start();
    session.bus.push(Route.Main, {
      kind: "user.text_received",
      contextId,
      timestampMs: Date.now(),
      text: opts.message,
    });
    await finished;
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(EXIT_CODES.BACKEND, `agent failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await session.close().catch(() => {});
  }

  return {
    reply,
    ttftMs: ttftMs < 0 ? 0 : Math.round(ttftMs),
    totalMs: Math.round(performance.now() - t0),
    toolCalls,
  };
}

import type { VoiceAgentSession, VoiceErrorPacket } from "@kuralle-syrinx/core";

import { CliError, EXIT_CODES } from "./exit-codes.js";

const PROVIDER_ERRORS = ["stt.error", "llm.error", "tts.error", "vad.error"] as const;

export async function untilDoneOrFailed(
  session: VoiceAgentSession,
  timeoutMs: number,
  run: () => Promise<void>,
): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const failed = new Promise<never>((_resolve, reject) => {
    const fail = (message: string): void => reject(new CliError(EXIT_CODES.BACKEND, message));
    timeout = setTimeout(() => fail(`agent did not finish within ${String(timeoutMs)}ms`), timeoutMs);
    for (const kind of PROVIDER_ERRORS) {
      session.bus.on<VoiceErrorPacket>(kind, ({ component, category, cause, isRecovered }) => {
        if (!isRecovered) fail(`agent failed: ${cause.message} (${component}/${category})`);
      });
    }
    session.on("closed", ({ reason }) => fail(`the agent ended the call before it answered: ${reason}`));
  });
  try {
    await Promise.race([run(), failed]);
  } finally {
    clearTimeout(timeout);
  }
}

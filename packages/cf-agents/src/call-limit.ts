import { SessionState, type VoiceAgentSession } from "@kuralle-syrinx/core";
import { CallRefusedError } from "@kuralle-syrinx/server-websocket/edge";

export interface CallCounterStub {
  take(callId: string, maxCalls: number, leaseMs: number): Promise<boolean>;
  renew(callId: string, leaseMs: number): Promise<void>;
  release(callId: string): Promise<void>;
}

export interface CallLimit {
  readonly counter: CallCounterStub;
  readonly maxCalls: number;
}

const LEASE_MS = 90_000;
const RENEW_EVERY_MS = 30_000;

export async function withinCallLimit(
  limit: CallLimit | undefined,
  createSession: () => Promise<VoiceAgentSession>,
): Promise<VoiceAgentSession> {
  if (!limit) return await createSession();
  const { counter, maxCalls } = limit;
  const callId = crypto.randomUUID();
  const isAllowed = await counter.take(callId, maxCalls, LEASE_MS).catch((err: unknown) => {
    console.error("callLimit: the call counter did not answer, so this call is not limited", err);
    return true;
  });
  if (!isAllowed) throw new CallRefusedError("All lines are busy");

  const release = (): void => {
    clearInterval(renewal);
    void counter.release(callId).catch(() => undefined);
  };
  let session: VoiceAgentSession | undefined;
  const renewal = setInterval(() => {
    if (session?.state === SessionState.Failed) release();
    else void counter.renew(callId, LEASE_MS).catch(() => undefined);
  }, RENEW_EVERY_MS);
  try {
    session = await createSession();
  } catch (err) {
    release();
    throw err;
  }
  session.on("closed", release);
  return session;
}

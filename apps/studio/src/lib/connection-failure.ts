export type ConnectionFailureKind =
  | "refused"
  | "upgrade-rejected"
  | "agent-init-failed"
  | "unclassified";

export interface ServerSentError {
  readonly component?: string;
  readonly category?: string;
  readonly message: string;
}

export interface ConnectionAttempt {
  readonly everOpened: boolean;
  readonly closeCode?: number;
  readonly closeReason?: string;
  readonly serverError?: ServerSentError;
  readonly reachable?: boolean;
  readonly transportMessage?: string;
}

export function classifyConnectionFailure(attempt: ConnectionAttempt): ConnectionFailureKind {
  if (attempt.everOpened) return "agent-init-failed";
  if (attempt.reachable === true) return "upgrade-rejected";
  if (attempt.reachable === false) return "refused";
  return "unclassified";
}

export function classNameToRouteSegment(className: string): string {
  if (className === className.toUpperCase() && className !== className.toLowerCase()) {
    return className.toLowerCase().replace(/_/g, "-");
  }
  const kebabified = className.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  return (kebabified.startsWith("-") ? kebabified.slice(1) : kebabified)
    .replace(/_/g, "-")
    .replace(/-$/, "");
}

export const AGENT_ROUTE_INSTANCE = "default";

export interface AgentRouteCandidate {
  readonly worker: string;
  readonly className: string;
  readonly path: string;
  readonly url: string;
}

export function agentRouteCandidates(
  wsUrl: string,
  declared: readonly { readonly worker: string; readonly className: string }[],
): readonly AgentRouteCandidate[] {
  const candidates: AgentRouteCandidate[] = [];
  for (const entry of declared) {
    const path = `/agents/${classNameToRouteSegment(entry.className)}/${AGENT_ROUTE_INSTANCE}`;
    let url: string;
    try {
      const parsed = new URL(wsUrl);
      parsed.pathname = path;
      url = parsed.toString();
    } catch {
      continue;
    }
    candidates.push({ worker: entry.worker, className: entry.className, path, url });
  }
  return candidates;
}

export type ResumeState = "none" | "open" | "elapsed";

export interface ResumeStatus {
  readonly state: ResumeState;
  readonly remainingMs: number;
}

export function resumeStatus(input: {
  readonly resumeWindowMs?: number;
  readonly disconnectedAtMs?: number;
  readonly nowMs: number;
}): ResumeStatus {
  const { resumeWindowMs, disconnectedAtMs, nowMs } = input;
  if (resumeWindowMs === undefined || resumeWindowMs <= 0 || disconnectedAtMs === undefined) {
    return { state: "none", remainingMs: 0 };
  }
  const remainingMs = resumeWindowMs - (nowMs - disconnectedAtMs);
  return remainingMs > 0 ? { state: "open", remainingMs } : { state: "elapsed", remainingMs: 0 };
}

export function httpProbeUrl(wsUrl: string): string | undefined {
  try {
    const url = new URL(wsUrl);
    if (url.protocol === "ws:") url.protocol = "http:";
    else if (url.protocol === "wss:") url.protocol = "https:";
    else if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export async function probeReachable(
  wsUrl: string,
  fetchImpl: typeof fetch | undefined = typeof fetch === "function" ? fetch : undefined,
): Promise<boolean | undefined> {
  const url = httpProbeUrl(wsUrl);
  if (url === undefined || fetchImpl === undefined) return undefined;
  try {
    await fetchImpl(url, { method: "GET", mode: "no-cors", cache: "no-store" });
    return true;
  } catch (error) {
    return error instanceof TypeError ? false : undefined;
  }
}

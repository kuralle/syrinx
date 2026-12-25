import type { SessionRecord } from "@kuralle-syrinx/browser-client/record";

export type ErrorSeverity = "recoverable" | "fatal" | "unknown";

export interface AgentError {
  readonly atMs: number;
  readonly turnId?: string;
  readonly component?: string;
  readonly category?: string;
  readonly message: string;
  readonly severity: ErrorSeverity;
}

export function baseComponent(component: string | undefined): string | undefined {
  if (component === undefined) return undefined;
  return component.endsWith(".error") ? component.slice(0, -".error".length) : component;
}

const RECOVERABLE_CATEGORIES = new Set(["rate_limit", "network_timeout"]);
const FATAL_CATEGORIES = new Set([
  "authentication",
  "invalid_input",
  "internal_fault",
  "resource_exhausted",
]);

export function classifyErrorSeverity(
  component: string | undefined,
  category: string | undefined,
): ErrorSeverity {
  const base = baseComponent(component);
  if (base === "pipeline") return "recoverable";
  if (base === "session") {
    return category === "initialization" || category === "startup_timeout" ? "fatal" : "unknown";
  }
  if (base === "transport") {
    if (category === "invalid_input") return "recoverable";
    if (category === "session_timeout" || category === "idle_timeout") return "fatal";
    return "unknown";
  }
  if (category === undefined) return "unknown";
  if (RECOVERABLE_CATEGORIES.has(category)) return "recoverable";
  if (FATAL_CATEGORIES.has(category)) return "fatal";
  return "unknown";
}

export function collectAgentErrors(record: SessionRecord): readonly AgentError[] {
  const errors: AgentError[] = [];
  for (const turn of record.turns) {
    for (const error of turn.errors) {
      errors.push({
        atMs: error.atMs,
        turnId: turn.turnId,
        component: error.component,
        category: error.category,
        message: error.message,
        severity: classifyErrorSeverity(error.component, error.category),
      });
    }
  }
  for (const event of record.sessionEvents) {
    if (event.message.type !== "error") continue;
    const message = event.message as { component?: unknown; category?: unknown; message?: unknown };
    errors.push({
      atMs: event.atMs,
      component: typeof message.component === "string" ? message.component : undefined,
      category: typeof message.category === "string" ? message.category : undefined,
      message: typeof message.message === "string" ? message.message : "",
      severity: classifyErrorSeverity(
        typeof message.component === "string" ? message.component : undefined,
        typeof message.category === "string" ? message.category : undefined,
      ),
    });
  }
  return errors.sort((a, b) => b.atMs - a.atMs);
}

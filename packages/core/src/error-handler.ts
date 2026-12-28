import { ErrorCategory, type VoiceErrorPacket } from "./packets.js";

export function categorizeSttError(err: unknown): ErrorCategory {
  const msg = extractMessage(err).toLowerCase();
  const code = extractHttpStatus(err) ?? refusedUpgradeStatus(msg);

  if (
    code === 429 ||
    msg.includes("rate limit") ||
    msg.includes("rate_limit") ||
    msg.includes("too many requests") ||
    msg.includes("concurrency limit") ||
    msg.includes("concurrency_limit") ||
    msg.includes("concurrent limit") ||
    msg.includes("too many concurrent") ||
    msg.includes("max concurrency") ||
    (msg.includes("concurren") && (msg.includes("exceed") || msg.includes("limit")))
  ) {
    return ErrorCategory.RateLimit;
  }
  if (code === 401 || code === 403 || msg.includes("unauthorized") || msg.includes("forbidden")) {
    return ErrorCategory.Authentication;
  }
  if (code === 400 || code === 422 || msg.includes("invalid") || msg.includes("bad request")) {
    return ErrorCategory.InvalidInput;
  }
  if (msg.includes("data-000")) {
    return ErrorCategory.InvalidInput;
  }
  if (code === 402 || msg.includes("payment required") || msg.includes("insufficient")) {
    return ErrorCategory.ResourceExhausted;
  }
  if (
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("enotfound") ||
    msg.includes("network") ||
    msg.includes("net-000") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("econnrefused") ||
    msg.includes("socket hang up") ||
    isDroppedConnection(msg) ||
    msg.includes("internal error has occurred") ||
    (code !== null && code >= 500 && code <= 599)
  ) {
    return ErrorCategory.NetworkTimeout;
  }

  return ErrorCategory.InternalFault;
}

export function categorizeTtsError(err: unknown): ErrorCategory {
  return categorizeSttError(err);
}

export function categorizeLlmError(err: unknown): ErrorCategory {
  const msg = extractMessage(err).toLowerCase();

  if (msg.includes("context length") || msg.includes("token limit") || msg.includes("too many tokens")) {
    return ErrorCategory.InvalidInput;
  }
  if (msg.includes("content filter") || msg.includes("safety") || msg.includes("blocked")) {
    return ErrorCategory.InvalidInput;
  }
  if (msg.includes("malformed_function_call")) {
    return ErrorCategory.NetworkTimeout;
  }

  return categorizeSttError(err);
}

export function isRecoverable(category: ErrorCategory): boolean {
  return category === ErrorCategory.RateLimit || category === ErrorCategory.NetworkTimeout;
}

const DROPPED_CONNECTION_CLOSE_CODES = new Set(["1000", "1001", "1005", "1006", "1011", "1012", "1013", "1014"]);

function isDroppedConnection(msg: string): boolean {
  const closeCode = /\bcode=(\d{4})\b/.exec(msg)?.[1];
  if (closeCode !== undefined) return DROPPED_CONNECTION_CLOSE_CODES.has(closeCode);
  return msg.includes("failed to reconnect") || msg.includes("websocket reconnect exceeded");
}

function extractMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

function refusedUpgradeStatus(msg: string): number | null {
  const status = /unexpected server response: (\d{3})\b/.exec(msg)?.[1];
  return status === undefined ? null : Number(status);
}

const MAX_WRAPPED_ERROR_DEPTH = 5;

function extractHttpStatus(err: unknown, depth = 0): number | null {
  if (!err || typeof err !== "object" || depth > MAX_WRAPPED_ERROR_DEPTH) return null;
  const e = err as Record<string, unknown>;
  if (typeof e.status === "number") return e.status;
  if (typeof e.statusCode === "number") return e.statusCode;
  if (typeof e.code === "number") return e.code;
  return extractHttpStatus(e.lastError, depth + 1) ?? extractHttpStatus(e.cause, depth + 1);
}

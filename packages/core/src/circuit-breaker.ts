import { ErrorCategory } from "./packets.js";
import type { Scheduler } from "./scheduler.js";

const DEFAULT_FAILURE_THRESHOLD = 2;
const DEFAULT_COOLDOWN_MS = 30_000;

const TRIPS_IMMEDIATELY: ReadonlySet<ErrorCategory> = new Set([
  ErrorCategory.Authentication,
  ErrorCategory.ResourceExhausted,
]);

export interface CircuitBreakerKey {
  readonly provider: string;
  readonly model: string;
  readonly region?: string;
}

export type CircuitState = "closed" | "open" | "half_open";

export interface ProviderCircuitBreakerOptions {
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly scheduler?: Scheduler;
  readonly now?: () => number;
  readonly onStateChange?: (key: string, state: CircuitState) => void;
}

interface Circuit {
  state: CircuitState;
  failures: number;
  openUntilMs: number;
}

export class ProviderCircuitBreaker {
  private readonly circuits = new Map<string, Circuit>();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: ProviderCircuitBreakerOptions = {}) {
    this.failureThreshold = opts.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.now = opts.now ?? Date.now;
    if (!(this.failureThreshold >= 1)) throw new Error("failureThreshold must be >= 1");
  }

  state(key: CircuitBreakerKey): CircuitState {
    const id = circuitId(key);
    const circuit = this.circuits.get(id);
    if (!circuit) return "closed";
    if (circuit.state === "open" && !this.opts.scheduler && this.now() >= circuit.openUntilMs) {
      this.transition(id, circuit, "half_open");
    }
    return circuit.state;
  }

  isAvailable(key: CircuitBreakerKey): boolean {
    return this.state(key) !== "open";
  }

  recordSuccess(key: CircuitBreakerKey): void {
    const id = circuitId(key);
    const circuit = this.circuits.get(id);
    if (!circuit || this.state(key) === "open") return;
    circuit.failures = 0;
    this.transition(id, circuit, "closed");
  }

  recordFailure(key: CircuitBreakerKey, category: ErrorCategory): void {
    if (category === ErrorCategory.InvalidInput) return;
    const id = circuitId(key);
    const state = this.state(key);
    if (state === "open") return;
    const circuit = this.circuits.get(id) ?? { state, failures: 0, openUntilMs: 0 };
    this.circuits.set(id, circuit);
    circuit.failures += 1;
    if (state === "half_open" || TRIPS_IMMEDIATELY.has(category) || circuit.failures >= this.failureThreshold) {
      this.open(id, circuit);
    }
  }

  close(): void {
    for (const id of this.circuits.keys()) this.opts.scheduler?.cancel(cooldownKey(id));
    this.circuits.clear();
  }

  private open(id: string, circuit: Circuit): void {
    circuit.openUntilMs = this.now() + this.cooldownMs;
    this.opts.scheduler?.schedule(cooldownKey(id), this.cooldownMs, () => {
      this.transition(id, circuit, "half_open");
    });
    this.transition(id, circuit, "open");
  }

  private transition(id: string, circuit: Circuit, state: CircuitState): void {
    if (circuit.state === state) return;
    circuit.state = state;
    this.opts.onStateChange?.(id, state);
  }
}

function circuitId({ provider, model, region }: CircuitBreakerKey): string {
  return region === undefined ? `${provider}/${model}` : `${provider}/${model}@${region}`;
}

function cooldownKey(id: string): string {
  return `voice.circuit_breaker.cooldown:${id}`;
}

import type { PipelineBus } from "./pipeline-bus.js";
import { Route } from "./pipeline-bus.js";
import type {
  InitStepCompletedPacket,
  InitializationFailedPacket,
  InitializationCompletedPacket,
} from "./packets.js";
import { ErrorCategory, InitStage } from "./packets.js";

export interface InitStep {
  readonly name: string;
  readonly stage: InitStage;
  run(): Promise<void>;
  cleanup?(): Promise<void>;
}

export class InitializationError extends Error {
  constructor(
    public readonly stage: InitStage,
    public readonly component: string,
    cause: Error,
  ) {
    super(`Initialization failed at ${stage}/${component}: ${cause.message}`);
    this.name = "InitializationError";
  }
}

export async function runInitChain(
  bus: PipelineBus,
  steps: readonly InitStep[],
): Promise<void> {
  const initialized = new Set<InitStep>();
  const groups = [
    steps.filter((step) => step.stage !== InitStage.Behavior),
    steps.filter((step) => step.stage === InitStage.Behavior),
  ];

  for (const group of groups) {
    const results = await Promise.allSettled(
      group.map(async (step) => {
        await runStep(bus, step);
        initialized.add(step);
      }),
    );
    const failures = results.flatMap((result, index) =>
      result.status === "rejected" ? [{ step: group[index]!, error: toError(result.reason) }] : [],
    );
    const first = failures[0];
    if (!first) continue;

    for (const { step, error } of failures) pushInitFailed(bus, step, error);
    await tearDown(bus, steps.filter((step) => initialized.has(step)));
    throw new InitializationError(first.step.stage, first.step.name, first.error);
  }

  const completed: InitializationCompletedPacket = {
    kind: "init.completed",
    contextId: "",
    timestampMs: Date.now(),
  };
  bus.push(Route.Main, completed);
}

async function runStep(bus: PipelineBus, step: InitStep): Promise<void> {
  const startMs = performance.now();
  await step.run();
  const completed: InitStepCompletedPacket = {
    kind: "init.step_completed",
    contextId: "",
    timestampMs: Date.now(),
    stage: step.stage,
    component: step.name,
    initMs: performance.now() - startMs,
  };
  bus.push(Route.Main, completed);
}

function pushInitFailed(bus: PipelineBus, step: InitStep, error: Error): void {
  const failed: InitializationFailedPacket = {
    kind: "init.failed",
    contextId: "",
    timestampMs: Date.now(),
    stage: step.stage,
    component: step.name,
    category: ErrorCategory.InternalFault,
    cause: error,
    isRecoverable: false,
  };
  bus.push(Route.Main, failed);
}

async function tearDown(bus: PipelineBus, initialized: readonly InitStep[]): Promise<void> {
  for (const step of [...initialized].reverse()) {
    try {
      await step.cleanup?.();
    } catch {
      bus.push(Route.Background, {
        kind: "metric.conversation",
        contextId: "",
        timestampMs: Date.now(),
        name: "init.cleanup_failed",
        value: step.name,
      });
    }
  }
}

function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

export async function runFinalizeChain(
  steps: readonly InitStep[],
): Promise<void> {
  for (const step of [...steps].reverse()) {
    try {
      await step.cleanup?.();
    } catch {
      continue;
    }
  }
}

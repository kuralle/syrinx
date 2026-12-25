import type { SessionConfig, TurnRecord } from "@kuralle-syrinx/browser-client/record";

export const FIXTURE_FORMAT = "syrinx.fixture.v1";

export interface FixtureSidecar {
  readonly format: typeof FIXTURE_FORMAT;
  readonly turnId: string;
  readonly expectedTranscript?: string;
  readonly agentText?: string;
  readonly capturedAtIso: string;
  readonly audioFile: string;
  readonly audio: {
    readonly sampleRateHz: number;
    readonly channels: 1;
    readonly encoding: "pcm_s16le";
    readonly durationMs: number;
    readonly truncated: boolean;
  };
  readonly capture: {
    readonly wsUrl?: string;
    readonly inputSampleRateHz?: number;
    readonly outputSampleRateHz?: number;
    readonly encoding?: string;
    readonly endpointingOwner?: string;
    readonly targetFrameDurationMs?: number;
  };
  readonly observedTimings?: TurnRecord["timings"];
}

export interface FixtureFiles {
  readonly baseName: string;
  readonly wavFileName: string;
  readonly jsonFileName: string;
  readonly wav: Uint8Array;
  readonly json: string;
  readonly sidecar: FixtureSidecar;
}

export function fixtureBaseName(turn: TurnRecord, capturedAtIso: string): string {
  const slug = (turn.userTranscript ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .filter(Boolean)
    .slice(0, 8)
    .join("-");
  const stamp = capturedAtIso.replace(/[:.]/g, "-").replace(/T/, "_").slice(0, 19);
  return slug === "" ? `turn-${turn.turnId}-${stamp}` : `${slug}-${stamp}`;
}

export interface BuildFixtureInput {
  readonly turn: TurnRecord;
  readonly config: SessionConfig;
  readonly wav: Uint8Array;
  readonly sampleRateHz: number;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly capturedAtIso: string;
}

export function buildFixture(input: BuildFixtureInput): FixtureFiles {
  const { turn, config, wav, sampleRateHz, durationMs, truncated, capturedAtIso } = input;
  const baseName = fixtureBaseName(turn, capturedAtIso);
  const wavFileName = `${baseName}.wav`;

  const sidecar: FixtureSidecar = {
    format: FIXTURE_FORMAT,
    turnId: turn.turnId,
    ...(turn.userTranscript !== undefined ? { expectedTranscript: turn.userTranscript } : {}),
    ...(turn.agentText !== "" ? { agentText: turn.agentText } : {}),
    capturedAtIso,
    audioFile: wavFileName,
    audio: { sampleRateHz, channels: 1, encoding: "pcm_s16le", durationMs, truncated },
    capture: {
      ...(config.wsUrl !== undefined ? { wsUrl: config.wsUrl } : {}),
      ...(config.inputSampleRateHz !== undefined ? { inputSampleRateHz: config.inputSampleRateHz } : {}),
      ...(config.outputSampleRateHz !== undefined ? { outputSampleRateHz: config.outputSampleRateHz } : {}),
      ...(config.encoding !== undefined ? { encoding: config.encoding } : {}),
      ...(config.endpointingOwner !== undefined ? { endpointingOwner: config.endpointingOwner } : {}),
      ...(config.targetFrameDurationMs !== undefined
        ? { targetFrameDurationMs: config.targetFrameDurationMs }
        : {}),
    },
    ...(turn.timings !== undefined ? { observedTimings: turn.timings } : {}),
  };

  return {
    baseName,
    wavFileName,
    jsonFileName: `${baseName}.json`,
    wav,
    json: `${JSON.stringify(sidecar, null, 2)}\n`,
    sidecar,
  };
}

export function fixtureBlockedReason(
  turn: TurnRecord,
  hasAudio: boolean,
): string | undefined {
  if (!hasAudio) {
    return "No recorded audio for this turn — typed turns have none, and the oldest turns' audio is dropped to bound memory.";
  }
  if (turn.userTranscript === undefined) {
    return "This turn was never transcribed, so there is nothing for a replay to assert against.";
  }
  return undefined;
}

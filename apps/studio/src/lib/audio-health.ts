export type MicFailureKind =
  | "denied"
  | "no-device"
  | "in-use"
  | "insecure-context"
  | "unsupported"
  | "unknown";

export interface MicFailure {
  readonly kind: MicFailureKind;
  readonly detail: string;
}

export function classifyMicFailure(error: unknown): MicFailure {
  const thrown = (typeof error === "object" && error !== null ? error : {}) as {
    readonly name?: unknown;
    readonly message?: unknown;
  };
  const name = typeof thrown.name === "string" ? thrown.name : "";
  const detail = typeof thrown.message === "string" ? thrown.message : String(error);
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return { kind: "denied", detail };
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return { kind: "no-device", detail };
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return { kind: "in-use", detail };
    case "SecurityError":
      return { kind: "insecure-context", detail };
    case "TypeError":
      return { kind: "unsupported", detail };
    default:
      return { kind: "unknown", detail };
  }
}

export type AudioOutputCondition =
  | "idle"
  | "healthy"
  | "silent"
  | "not-reaching-page"
  | "arriving-silent"
  | "playback-suspended";

export interface AudioOutputObservation {
  readonly serverAudioBytes: number;
  readonly framesReceived: number;
  readonly peakLevel: number;
  readonly playbackState?: AudioContextState;
  readonly turnCount: number;
}

export function diagnoseAudioOutput(observed: AudioOutputObservation): AudioOutputCondition {
  const { serverAudioBytes, framesReceived, peakLevel, playbackState, turnCount } = observed;
  if (framesReceived > 0 && playbackState === "suspended") return "playback-suspended";
  if (serverAudioBytes > 0 && framesReceived === 0) return "not-reaching-page";
  if (framesReceived > 0 && peakLevel === 0) return "arriving-silent";
  if (framesReceived > 0) return "healthy";
  if (turnCount > 0) return "silent";
  return "idle";
}

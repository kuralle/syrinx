import type { SessionConfig } from "@kuralle-syrinx/browser-client/record";

import { formatMs } from "./format";

export interface SessionInfoRow {
  readonly key: string;
  readonly label: string;
  readonly value?: string;
  readonly note?: string;
}

const ENCODING_NOTE: Record<string, string> = {
  pcm_s16le: "16-bit signed PCM, little-endian",
  opus: "Opus, decoded in the browser",
};

export function hasSessionDetails(config: SessionConfig): boolean {
  return (
    config.sessionId !== undefined ||
    config.inputSampleRateHz !== undefined ||
    config.outputSampleRateHz !== undefined ||
    config.encoding !== undefined
  );
}

export function sessionInfoRows(config: SessionConfig): readonly SessionInfoRow[] {
  return [
    { key: "sessionId", label: "Session id", value: config.sessionId },
    {
      key: "target",
      label: "Connection target",
      value: config.wsUrl,
      note: "the address this record came from",
    },
    {
      key: "inputSampleRateHz",
      label: "Microphone uplink",
      value: config.inputSampleRateHz === undefined ? undefined : `${String(config.inputSampleRateHz)} Hz`,
      note: "what the server expects you to send",
    },
    {
      key: "outputSampleRateHz",
      label: "Assistant playback",
      value: config.outputSampleRateHz === undefined ? undefined : `${String(config.outputSampleRateHz)} Hz`,
      note: "what the server sends back",
    },
    {
      key: "encoding",
      label: "Audio encoding",
      value: config.encoding,
      note: config.encoding === undefined ? undefined : ENCODING_NOTE[config.encoding],
    },
    {
      key: "targetFrameDurationMs",
      label: "Audio frame duration",
      value: config.targetFrameDurationMs === undefined ? undefined : `${String(config.targetFrameDurationMs)} ms`,
      note: "how much audio each frame carries; not stated by every host",
    },
    {
      key: "binaryEnvelope",
      label: "Binary audio framing",
      value: config.binaryEnvelope,
      note: "the header wrapped around each audio frame",
    },
    {
      key: "rawBinaryInput",
      label: "Accepts raw binary uplink",
      value: config.rawBinaryInput === undefined ? undefined : config.rawBinaryInput ? "yes" : "no",
      note: "whether audio may be sent without the framing header",
    },
    {
      key: "resumeWindowMs",
      label: "Resume window",
      value: config.resumeWindowMs === undefined ? undefined : formatMs(config.resumeWindowMs),
      note: "how long a dropped session stays resumable",
    },
    {
      key: "endpointingOwner",
      label: "Endpointing owner",
      value: config.endpointingOwner,
      note: "which side decides your turn ended",
    },
  ];
}

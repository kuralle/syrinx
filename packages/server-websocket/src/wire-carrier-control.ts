import {
  Route,
  toError,
  type CallControl,
  type CallTransferPacket,
  type CarrierAnswer,
  type DtmfSendPacket,
  type VoiceAgentSession,
} from "@kuralle-syrinx/core";
import {
  buildTelnyxHangUp,
  buildTelnyxSendDtmf,
  buildTelnyxSpeak,
  buildTelnyxTransfer,
  buildTwilioRescue,
  buildTwilioSendDigits,
  buildTwilioTransfer,
  dispatchTelnyxCommand,
  dispatchTwilioCommand,
  resolveTransferSummary,
  type FetchLike,
  type RescueOptions,
  type TelnyxCommand,
  type TelnyxRestCredentials,
  type TwilioCommand,
  type TwilioRestCredentials,
  type WarmTransferSummarizer,
} from "./carrier-commands.js";
import { openTransferDeskLinks, type TransferDeskLink } from "./transfer-desk.js";

interface SharedCarrierControlOptions {
  readonly fetchImpl?: FetchLike;
  readonly warmSummarizer?: WarmTransferSummarizer;
  readonly rescue?: RescueOptions;
  readonly whenHeard?: () => Promise<void>;
}

export interface TwilioCarrierControlOptions extends SharedCarrierControlOptions {
  readonly carrier: "twilio";
  getCallSid: () => string | undefined;
  readonly credentials?: TwilioRestCredentials;
  readonly redirectUrl?: string;
  readonly transferDesk?: TransferDeskLink;
}

export interface TelnyxCarrierControlOptions extends SharedCarrierControlOptions {
  readonly carrier: "telnyx";
  getCallControlId: () => string | undefined;
  readonly credentials?: TelnyxRestCredentials;
  readonly webhookUrl?: string;
  readonly transferRingSeconds?: number;
  readonly transferAudioUrl?: string;
}

export type CarrierControlOptions = TwilioCarrierControlOptions | TelnyxCarrierControlOptions;

export type CarrierControlSession = Pick<VoiceAgentSession, "bus" | "currentContextId" | "attachCallControl">;

export function wireCarrierControl(
  session: CarrierControlSession,
  disposers: Array<() => void>,
  options: CarrierControlOptions,
): void {
  const { sendDigits, callControl } =
    options.carrier === "twilio" ? twilioControl(session, options) : telnyxControl(session, options);
  disposers.push(
    session.bus.on("dtmf.send", (pkt) => {
      void sendDigits(pkt).catch(() => undefined);
    }),
    session.attachCallControl(callControl),
  );
}

interface CarrierControl {
  readonly sendDigits: (packet: DtmfSendPacket) => Promise<CarrierAnswer>;
  readonly callControl: CallControl;
}

interface CarrierRequest<Command> {
  readonly contextId: string;
  readonly metric: "carrier.dtmf_send" | "carrier.transfer" | "carrier.hang_up" | "carrier.rescue";
  readonly built: Record<string, unknown>;
  readonly command: (callHandle: string) => Command | Promise<Command>;
}

interface CarrierLine<Command> {
  readonly carrier: CarrierControlOptions["carrier"];
  readonly callHandle: () => string | undefined;
  readonly dispatch: ((command: Command) => Promise<Response>) | undefined;
}

function twilioControl(session: CarrierControlSession, options: TwilioCarrierControlOptions): CarrierControl {
  const { credentials, fetchImpl, redirectUrl, transferDesk, rescue, whenHeard } = options;
  const line: CarrierLine<TwilioCommand> = {
    carrier: "twilio",
    callHandle: options.getCallSid,
    dispatch: credentials && ((command) => dispatchTwilioCommand(credentials, command, fetchImpl)),
  };
  return {
    sendDigits: (packet) => sendDigits(session, line, packet, (callSid) => buildTwilioSendDigits(callSid, packet)),
    callControl: {
      whenHeard,
      transfer: (packet) =>
        transfer(session, line, packet, options.warmSummarizer, async (callSid, briefed) => {
          const briefing =
            credentials && transferDesk && briefed.mode === "warm"
              ? await openTransferDeskLinks(transferDesk, credentials.authToken, { callSid, summary: briefed.summary })
              : undefined;
          return buildTwilioTransfer(callSid, briefed, { redirectUrl, briefing });
        }),
      rescue:
        rescue &&
        (() =>
          askCarrier(session, line, {
            contextId: session.currentContextId,
            metric: "carrier.rescue",
            built: { ...rescue },
            command: (callSid) => buildTwilioRescue(callSid, rescue),
          })),
    },
  };
}

function telnyxControl(session: CarrierControlSession, options: TelnyxCarrierControlOptions): CarrierControl {
  const { credentials, fetchImpl, webhookUrl, rescue, whenHeard } = options;
  const line: CarrierLine<TelnyxCommand> = {
    carrier: "telnyx",
    callHandle: options.getCallControlId,
    dispatch: credentials && ((command) => dispatchTelnyxCommand(credentials, command, fetchImpl)),
  };
  const hangUp = (metric: "carrier.hang_up" | "carrier.rescue"): Promise<CarrierAnswer> =>
    askCarrier(session, line, {
      contextId: session.currentContextId,
      metric,
      built: { action: "hangup" },
      command: buildTelnyxHangUp,
    });
  const transferOptions = {
    webhookUrl,
    ringSeconds: options.transferRingSeconds,
    audioUrl: options.transferAudioUrl,
  };
  return {
    sendDigits: (packet) => sendDigits(session, line, packet, (callId) => buildTelnyxSendDtmf(callId, packet)),
    callControl: {
      whenHeard,
      get hangUp() {
        return credentials && options.getCallControlId() ? () => hangUp("carrier.hang_up") : undefined;
      },
      transfer: (packet) =>
        transfer(session, line, packet, options.warmSummarizer, (callId, briefed) =>
          buildTelnyxTransfer(callId, briefed, transferOptions),
        ),
      rescue:
        rescue &&
        (async () => {
          const { say, transferTo, language } = rescue;
          if (say) {
            const isSpeaking = await askCarrier(session, line, {
              contextId: session.currentContextId,
              metric: "carrier.rescue",
              built: { action: "speak", say },
              command: (callId) => buildTelnyxSpeak(callId, say, language),
            }).then((answer) => answer === "accepted", () => false);
            if (isSpeaking) await new Promise((resolve) => setTimeout(resolve, estimatedSpeakingMs(say)));
          }
          if (!transferTo) return hangUp("carrier.rescue");
          return askCarrier(session, line, {
            contextId: session.currentContextId,
            metric: "carrier.rescue",
            built: { action: "transfer", target: transferTo },
            command: (callId) => buildTelnyxTransfer(callId, { mode: "cold", target: transferTo }, transferOptions),
          });
        }),
    },
  };
}

function sendDigits<Command>(
  session: CarrierControlSession,
  line: CarrierLine<Command>,
  { contextId, digits }: DtmfSendPacket,
  command: (callHandle: string) => Command,
): Promise<CarrierAnswer> {
  return askCarrier(session, line, { contextId, metric: "carrier.dtmf_send", built: { digitCount: digits.length }, command });
}

async function transfer<Command>(
  session: CarrierControlSession,
  line: CarrierLine<Command>,
  packet: CallTransferPacket,
  summarizer: WarmTransferSummarizer | undefined,
  command: (callHandle: string, packet: CallTransferPacket) => Command | Promise<Command>,
): Promise<CarrierAnswer> {
  const { contextId, mode, target } = packet;
  const summary = await resolveTransferSummary(packet, summarizer).catch((err: unknown) => {
    emitMetric(session, contextId, "carrier.transfer.summary_failed", toError(err).message);
    return undefined;
  });
  return askCarrier(session, line, {
    contextId,
    metric: "carrier.transfer",
    built: { mode, target, summary: summary ?? null },
    command: (callHandle) => command(callHandle, { ...packet, summary }),
  });
}

async function askCarrier<Command>(
  session: CarrierControlSession,
  { carrier, callHandle, dispatch }: CarrierLine<Command>,
  { contextId, metric, built, command: build }: CarrierRequest<Command>,
): Promise<CarrierAnswer> {
  const report = (outcome: string, value: string): void => emitMetric(session, contextId, `${metric}.${outcome}`, value);
  const handle = callHandle();
  if (!handle) {
    report("missing_call_handle", carrier);
    return "refused";
  }
  let command: Command;
  try {
    command = await build(handle);
  } catch (err) {
    report("error", toError(err).message);
    return "refused";
  }
  report("built", JSON.stringify({ carrier, ...built }));
  if (!dispatch) {
    report("no_credentials", carrier);
    return "refused";
  }
  let response: Response;
  try {
    response = await dispatch(command);
  } catch (err) {
    report("error", toError(err).message);
    throw err;
  }
  report("dispatched", String(response.status));
  if (response.status >= 500) throw new Error(`${carrier} answered ${String(response.status)} to ${metric}`);
  return response.ok ? "accepted" : "refused";
}

const SYNTHESIS_START_MS = 1_000;
const SPEAKING_MS_PER_CHARACTER = 80;

function estimatedSpeakingMs(text: string): number {
  return SYNTHESIS_START_MS + text.length * SPEAKING_MS_PER_CHARACTER;
}

function emitMetric(session: CarrierControlSession, contextId: string, name: string, value: string): void {
  session.bus.push(Route.Background, {
    kind: "metric.conversation",
    contextId,
    timestampMs: Date.now(),
    name,
    value,
  });
}

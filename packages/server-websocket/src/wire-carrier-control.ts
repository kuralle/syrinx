import { Route, toError, type CallTransferPacket, type DtmfSendPacket, type VoiceAgentSession } from "@kuralle-syrinx/core";
import {
  buildTelnyxSendDtmf,
  buildTelnyxTransfer,
  buildTwilioSendDigits,
  buildTwilioTransfer,
  dispatchTelnyxCommand,
  dispatchTwilioCommand,
  resolveTransferSummary,
  type FetchLike,
  type TelnyxSendDtmfCommand,
  type TelnyxTransferCommand,
  type TwilioSendDigitsCommand,
  type TwilioTransferCommand,
  type TelnyxRestCredentials,
  type TwilioRestCredentials,
  type WarmTransferSummarizer,
} from "./carrier-commands.js";

export interface TwilioCarrierControlOptions {
  readonly carrier: "twilio";
  getCallSid: () => string | undefined;
  readonly credentials?: TwilioRestCredentials;
  readonly fetchImpl?: FetchLike;
  readonly redirectUrl?: string;
  readonly warmSummarizer?: WarmTransferSummarizer;
}

export interface TelnyxCarrierControlOptions {
  readonly carrier: "telnyx";
  getCallControlId: () => string | undefined;
  readonly credentials?: TelnyxRestCredentials;
  readonly fetchImpl?: FetchLike;
  readonly webhookUrl?: string;
  readonly warmSummarizer?: WarmTransferSummarizer;
}

export type CarrierControlOptions = TwilioCarrierControlOptions | TelnyxCarrierControlOptions;

export function wireCarrierControl(
  session: VoiceAgentSession,
  disposers: Array<() => void>,
  options: CarrierControlOptions,
): void {
  disposers.push(
    session.bus.on("dtmf.send", (pkt) => {
      void handleDtmfSend(session, pkt as DtmfSendPacket, options);
    }),
    session.bus.on("call.transfer", (pkt) => {
      void handleCallTransfer(session, pkt as CallTransferPacket, options);
    }),
  );
}

interface PreparedCommand {
  readonly built: Record<string, unknown>;
  dispatch(): Promise<Response> | undefined;
}

function prepareTwilio(
  { credentials, fetchImpl }: TwilioCarrierControlOptions,
  command: TwilioSendDigitsCommand | TwilioTransferCommand,
  built: Record<string, unknown>,
): PreparedCommand {
  return { built, dispatch: () => credentials && dispatchTwilioCommand(credentials, command, fetchImpl) };
}

function prepareTelnyx(
  { credentials, fetchImpl }: TelnyxCarrierControlOptions,
  command: TelnyxSendDtmfCommand | TelnyxTransferCommand,
  built: Record<string, unknown>,
): PreparedCommand {
  return { built, dispatch: () => credentials && dispatchTelnyxCommand(credentials, command, fetchImpl) };
}

async function handleDtmfSend(session: VoiceAgentSession, pkt: DtmfSendPacket, options: CarrierControlOptions): Promise<void> {
  await runCommand(session, pkt.contextId, "carrier.dtmf_send", options, (handle) => {
    if (options.carrier === "twilio") {
      const command = buildTwilioSendDigits(handle, pkt);
      return prepareTwilio(options, command, { digits: command.form.SendDigits });
    }
    const command = buildTelnyxSendDtmf(handle, pkt);
    return prepareTelnyx(options, command, { digits: command.json.digits });
  });
}

async function handleCallTransfer(
  session: VoiceAgentSession,
  pkt: CallTransferPacket,
  options: CarrierControlOptions,
): Promise<void> {
  await runCommand(session, pkt.contextId, "carrier.transfer", options, async (handle) => {
    const summary = await resolveTransferSummary(pkt, options.warmSummarizer);
    const resolved = summary !== undefined ? { ...pkt, summary } : pkt;
    const built = { mode: pkt.mode, target: pkt.target, summary: summary ?? null };
    return options.carrier === "twilio"
      ? prepareTwilio(options, buildTwilioTransfer(handle, resolved, { redirectUrl: options.redirectUrl }), built)
      : prepareTelnyx(options, buildTelnyxTransfer(handle, resolved, { webhookUrl: options.webhookUrl }), built);
  });
}

async function runCommand(
  session: VoiceAgentSession,
  contextId: string,
  metric: string,
  options: CarrierControlOptions,
  prepare: (callHandle: string) => PreparedCommand | Promise<PreparedCommand>,
): Promise<void> {
  const { carrier } = options;
  try {
    const handle = options.carrier === "twilio" ? options.getCallSid() : options.getCallControlId();
    if (!handle) {
      emitMetric(session, contextId, `${metric}.missing_call_handle`, carrier);
      return;
    }
    const { built, dispatch } = await prepare(handle);
    emitMetric(session, contextId, `${metric}.built`, JSON.stringify({ carrier, ...built }));
    const response = await dispatch();
    emitMetric(
      session,
      contextId,
      response ? `${metric}.dispatched` : `${metric}.no_credentials`,
      response ? String(response.status) : carrier,
    );
  } catch (err) {
    emitMetric(session, contextId, `${metric}.error`, toError(err).message);
  }
}

function emitMetric(session: VoiceAgentSession, contextId: string, name: string, value: string): void {
  session.bus.push(Route.Background, {
    kind: "metric.conversation",
    contextId,
    timestampMs: Date.now(),
    name,
    value,
  });
}

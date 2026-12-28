import { encodeBase64, type CallTransferPacket, type DtmfSendPacket } from "@kuralle-syrinx/core";

export interface TwilioSendDigitsCommand {
  readonly carrier: "twilio";
  readonly kind: "send_digits";
  readonly path: string;
  readonly method: "POST";
  readonly form: {
    readonly SendDigits: string;
  };
  readonly twiml: string;
}

export interface TelnyxSendDtmfCommand {
  readonly carrier: "telnyx";
  readonly kind: "send_dtmf";
  readonly path: string;
  readonly method: "POST";
  readonly json: {
    readonly digits: string;
    readonly duration_millis?: number;
  };
}

export type SendDtmfCommand = TwilioSendDigitsCommand | TelnyxSendDtmfCommand;

export function buildTwilioSendDigits(
  callSid: string,
  packet: Pick<DtmfSendPacket, "digits">,
): TwilioSendDigitsCommand {
  const digits = packet.digits;
  return {
    carrier: "twilio",
    kind: "send_digits",
    path: `/Calls/${encodeURIComponent(callSid)}.json`,
    method: "POST",
    form: { SendDigits: digits },
    twiml: `<Response><Play digits="${escapeXml(digits)}"/></Response>`,
  };
}

export function buildTelnyxSendDtmf(
  callControlId: string,
  packet: Pick<DtmfSendPacket, "digits">,
  opts?: { readonly durationMillis?: number },
): TelnyxSendDtmfCommand {
  return {
    carrier: "telnyx",
    kind: "send_dtmf",
    path: `/v2/calls/${encodeURIComponent(callControlId)}/actions/send_dtmf`,
    method: "POST",
    json: {
      digits: packet.digits,
      ...(opts?.durationMillis !== undefined ? { duration_millis: opts.durationMillis } : {}),
    },
  };
}

export interface TwilioTransferCommand {
  readonly carrier: "twilio";
  readonly kind: "transfer";
  readonly mode: CallTransferPacket["mode"];
  readonly path: string;
  readonly method: "POST";
  readonly form: {
    readonly Url?: string;
    readonly Method?: "POST" | "GET";
    readonly Twiml?: string;
  };
  readonly twiml: string;
  readonly summary?: string;
}

export interface TelnyxTransferCommand {
  readonly carrier: "telnyx";
  readonly kind: "transfer";
  readonly mode: CallTransferPacket["mode"];
  readonly path: string;
  readonly method: "POST";
  readonly json: {
    readonly to: string;
    readonly timeout_secs?: number;
    readonly audio_url?: string;
    readonly command_id?: string;
    readonly client_state?: string;
    readonly webhook_url?: string;
  };
  readonly summary?: string;
}

export type TransferCommand = TwilioTransferCommand | TelnyxTransferCommand;

export interface RescueOptions {
  readonly say?: string;
  readonly transferTo?: string;
  readonly language?: string;
}

export interface TwilioBriefingLinks {
  readonly briefingUrl: string;
  readonly afterUrl: string;
  readonly ringSeconds: number;
}

export interface TwilioRescueCommand {
  readonly carrier: "twilio";
  readonly kind: "rescue";
  readonly path: string;
  readonly method: "POST";
  readonly form: {
    readonly Twiml: string;
  };
}

export interface TelnyxSpeakCommand {
  readonly carrier: "telnyx";
  readonly kind: "speak";
  readonly path: string;
  readonly method: "POST";
  readonly json: {
    readonly payload: string;
    readonly voice: string;
    readonly language: string;
  };
}

export interface TelnyxHangUpCommand {
  readonly carrier: "telnyx";
  readonly kind: "hangup";
  readonly path: string;
  readonly method: "POST";
  readonly json: Record<string, never>;
}

export type TwilioCommand = TwilioSendDigitsCommand | TwilioTransferCommand | TwilioRescueCommand;
export type TelnyxCommand =
  | TelnyxSendDtmfCommand
  | TelnyxTransferCommand
  | TelnyxSpeakCommand
  | TelnyxHangUpCommand;

export function buildTwilioTransfer(
  callSid: string,
  packet: Pick<CallTransferPacket, "mode" | "target" | "summary">,
  opts?: { readonly redirectUrl?: string; readonly briefing?: TwilioBriefingLinks },
): TwilioTransferCommand {
  const twiml = twilioTransferTwiml(packet, opts?.briefing);
  return {
    carrier: "twilio",
    kind: "transfer",
    mode: packet.mode,
    path: `/Calls/${encodeURIComponent(callSid)}.json`,
    method: "POST",
    form: opts?.redirectUrl && !opts.briefing
      ? { Url: opts.redirectUrl, Method: "POST" }
      : { Twiml: twiml },
    twiml,
    ...(packet.summary !== undefined ? { summary: packet.summary } : {}),
  };
}

export function buildTelnyxTransfer(
  callControlId: string,
  packet: Pick<CallTransferPacket, "mode" | "target" | "summary">,
  opts?: {
    readonly webhookUrl?: string;
    readonly commandId?: string;
    readonly ringSeconds?: number;
    readonly audioUrl?: string;
  },
): TelnyxTransferCommand {
  const clientState =
    packet.mode === "warm" && packet.summary
      ? base64UrlEncode(JSON.stringify({ summary: packet.summary, mode: "warm" }))
      : undefined;
  return {
    carrier: "telnyx",
    kind: "transfer",
    mode: packet.mode,
    path: `/v2/calls/${encodeURIComponent(callControlId)}/actions/transfer`,
    method: "POST",
    json: {
      to: packet.target,
      ...(opts?.ringSeconds !== undefined ? { timeout_secs: opts.ringSeconds } : {}),
      ...(opts?.audioUrl ? { audio_url: opts.audioUrl } : {}),
      ...(opts?.commandId ? { command_id: opts.commandId } : {}),
      ...(clientState ? { client_state: clientState } : {}),
      ...(opts?.webhookUrl ? { webhook_url: opts.webhookUrl } : {}),
    },
    ...(packet.summary !== undefined ? { summary: packet.summary } : {}),
  };
}

export function buildTwilioRescue(callSid: string, rescue: RescueOptions): TwilioRescueCommand {
  const speech = rescue.say ? sayTwiml(rescue.say, rescue.language) : "";
  const ending = rescue.transferTo ? dialTwiml(rescue.transferTo) : "<Hangup/>";
  return {
    carrier: "twilio",
    kind: "rescue",
    path: `/Calls/${encodeURIComponent(callSid)}.json`,
    method: "POST",
    form: { Twiml: `<Response>${speech}${ending}</Response>` },
  };
}

export function buildTelnyxSpeak(callControlId: string, text: string, language = "en-US"): TelnyxSpeakCommand {
  return {
    carrier: "telnyx",
    kind: "speak",
    path: `/v2/calls/${encodeURIComponent(callControlId)}/actions/speak`,
    method: "POST",
    json: { payload: text, voice: "female", language },
  };
}

export function buildTelnyxHangUp(callControlId: string): TelnyxHangUpCommand {
  return {
    carrier: "telnyx",
    kind: "hangup",
    path: `/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`,
    method: "POST",
    json: {},
  };
}

function twilioTransferTwiml({ target }: Pick<CallTransferPacket, "target">, briefing?: TwilioBriefingLinks): string {
  if (!briefing) return `<Response>${dialTwiml(target)}</Response>`;
  const { briefingUrl, afterUrl, ringSeconds } = briefing;
  const noun = isSipAddress(target) ? "Sip" : "Number";
  return (
    `<Response><Dial timeout="${String(ringSeconds)}" answerOnBridge="true" action="${escapeXml(afterUrl)}">` +
    `<${noun} url="${escapeXml(briefingUrl)}">${escapeXml(target)}</${noun}></Dial></Response>`
  );
}

function dialTwiml(target: string): string {
  const callee = escapeXml(target);
  return isSipAddress(target) ? `<Dial><Sip>${callee}</Sip></Dial>` : `<Dial>${callee}</Dial>`;
}

function isSipAddress(target: string): boolean {
  return target.startsWith("sip:");
}

export function sayTwiml(text: string, language?: string): string {
  const spokenIn = language ? ` language="${escapeXml(language)}"` : "";
  return `<Say${spokenIn}>${escapeXml(text)}</Say>`;
}

export interface TwilioRestCredentials {
  readonly accountSid: string;
  readonly authToken: string;
  readonly baseUrl?: string;
}

export interface TelnyxRestCredentials {
  readonly apiKey: string;
  readonly baseUrl?: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export async function dispatchTwilioCommand(
  creds: TwilioRestCredentials,
  command: TwilioCommand,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<Response> {
  const base =
    creds.baseUrl ??
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(creds.accountSid)}`;
  const url = `${base.replace(/\/$/, "")}${command.path}`;
  const body = new URLSearchParams(command.form as Record<string, string>).toString();
  const auth = basicAuth(creds.accountSid, creds.authToken);
  return fetchImpl(url, {
    method: command.method,
    headers: {
      Authorization: auth,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
}

export async function dispatchTelnyxCommand(
  creds: TelnyxRestCredentials,
  command: TelnyxCommand,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<Response> {
  const base = (creds.baseUrl ?? "https://api.telnyx.com").replace(/\/$/, "");
  const url = `${base}${command.path}`;
  return fetchImpl(url, {
    method: command.method,
    headers: {
      Authorization: `Bearer ${creds.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(command.json),
  });
}

export type WarmTransferSummarizer = (args: {
  readonly contextId: string;
  readonly target: string;
}) => string | Promise<string | undefined> | undefined;

export async function resolveTransferSummary(
  packet: CallTransferPacket,
  summarizer?: WarmTransferSummarizer,
): Promise<string | undefined> {
  if (packet.summary !== undefined && packet.summary !== "") return packet.summary;
  if (packet.mode !== "warm" || !summarizer) return packet.summary;
  return summarizer({ contextId: packet.contextId, target: packet.target });
}

const NOT_ALLOWED_IN_XML = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

export function escapeXml(value: string): string {
  return value
    .replace(NOT_ALLOWED_IN_XML, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function basicAuth(user: string, pass: string): string {
  return `Basic ${encodeBase64(new TextEncoder().encode(`${user}:${pass}`))}`;
}

function base64UrlEncode(text: string): string {
  return encodeBase64(new TextEncoder().encode(text)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

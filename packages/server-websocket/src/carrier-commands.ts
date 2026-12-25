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
    readonly command_id?: string;
    readonly client_state?: string;
    readonly webhook_url?: string;
  };
  readonly summary?: string;
}

export type TransferCommand = TwilioTransferCommand | TelnyxTransferCommand;

export function buildTwilioTransfer(
  callSid: string,
  packet: Pick<CallTransferPacket, "mode" | "target" | "summary">,
  opts?: { readonly redirectUrl?: string },
): TwilioTransferCommand {
  const twiml = twilioTransferTwiml(packet);
  return {
    carrier: "twilio",
    kind: "transfer",
    mode: packet.mode,
    path: `/Calls/${encodeURIComponent(callSid)}.json`,
    method: "POST",
    form: opts?.redirectUrl
      ? { Url: opts.redirectUrl, Method: "POST" }
      : { Twiml: twiml },
    twiml,
    ...(packet.summary !== undefined ? { summary: packet.summary } : {}),
  };
}

export function buildTelnyxTransfer(
  callControlId: string,
  packet: Pick<CallTransferPacket, "mode" | "target" | "summary">,
  opts?: { readonly webhookUrl?: string; readonly commandId?: string },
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
      ...(opts?.commandId ? { command_id: opts.commandId } : {}),
      ...(clientState ? { client_state: clientState } : {}),
      ...(opts?.webhookUrl ? { webhook_url: opts.webhookUrl } : {}),
    },
    ...(packet.summary !== undefined ? { summary: packet.summary } : {}),
  };
}

function twilioTransferTwiml(packet: Pick<CallTransferPacket, "mode" | "target" | "summary">): string {
  const target = escapeXml(packet.target);
  if (packet.target.startsWith("sip:")) {
    return `<Response><Dial><Sip>${target}</Sip></Dial></Response>`;
  }
  const warmNote =
    packet.mode === "warm" && packet.summary
      ? `<!-- warm-handoff: ${escapeXml(packet.summary)} -->`
      : "";
  return `<Response>${warmNote}<Dial>${target}</Dial></Response>`;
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
  command: TwilioSendDigitsCommand | TwilioTransferCommand,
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
  command: TelnyxSendDtmfCommand | TelnyxTransferCommand,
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

function escapeXml(value: string): string {
  return value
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

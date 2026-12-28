import { decodeBase64, encodeBase64 } from "@kuralle-syrinx/core";
import { escapeXml, sayTwiml, type TwilioBriefingLinks } from "./carrier-commands.js";

export interface TransferDeskLink {
  readonly url: string;
  readonly ringSeconds?: number;
}

export interface TransferDeskOptions {
  readonly authToken: string;
  readonly url: string;
  readonly returnTo?: string;
  readonly language?: string;
  readonly acceptPrompt?: string;
  readonly unansweredMessage?: string;
}

export interface TransferDesk {
  handle(request: Request): Promise<Response>;
}

interface TransferTicket {
  readonly callSid: string;
  readonly expiresAtMs: number;
  readonly briefing: string;
}

type DeskKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type TicketUse = "briefing" | "after";
type DeskPage = "briefing" | "accept" | "after";

const DEFAULT_RING_SECONDS = 25;
const KEYPRESS_SECONDS = 5;
const MAX_BRIEFING_CHARACTERS = 600;
const NONCE_BYTES = 12;
const TICKET_LIFETIME_MS: Record<TicketUse, number> = {
  briefing: 15 * 60_000,
  after: 25 * 3_600_000,
};
const TICKET_USE: Record<DeskPage, TicketUse> = {
  briefing: "briefing",
  accept: "briefing",
  after: "after",
};

export async function openTransferDeskLinks(
  desk: TransferDeskLink,
  authToken: string,
  call: { readonly callSid: string; readonly summary?: string },
): Promise<TwilioBriefingLinks> {
  const { callSid, summary = "" } = call;
  const key = await deskKey(authToken);
  const [briefing, after] = await Promise.all([
    sealTicket(key, "briefing", callSid, shortenBriefing(summary)),
    sealTicket(key, "after", callSid, ""),
  ]);
  return {
    briefingUrl: pageUrl(desk.url, "briefing", briefing),
    afterUrl: pageUrl(desk.url, "after", after),
    ringSeconds: desk.ringSeconds ?? DEFAULT_RING_SECONDS,
  };
}

export function createTransferDesk(options: TransferDeskOptions): TransferDesk {
  const { authToken, url, language } = options;
  requireAuthToken(authToken);
  const acceptPrompt = sayTwiml(options.acceptPrompt ?? "Press 1 to take the call.", language);
  const unanswered = sayTwiml(options.unansweredMessage ?? "Sorry, nobody could take your call.", language);
  const goBack = options.returnTo === undefined ? "<Hangup/>" : returnTwiml(options.returnTo);

  const respond = (page: DeskPage, token: string, ticket: TransferTicket, form: URLSearchParams): string => {
    switch (page) {
      case "briefing": {
        const briefing = ticket.briefing ? sayTwiml(ticket.briefing, language) : "";
        const accept = escapeXml(pageUrl(url, "accept", token));
        const ask =
          `<Gather numDigits="1" timeout="${String(KEYPRESS_SECONDS)}" action="${accept}">` +
          `${briefing}${acceptPrompt}</Gather>`;
        return `${ask}${ask}<Hangup/>`;
      }
      case "accept":
        return form.get("Digits") === "1" ? "" : "<Hangup/>";
      case "after":
        return form.get("DialBridged") === "true" ? "<Hangup/>" : `${unanswered}${goBack}`;
    }
  };

  return {
    async handle(request) {
      const { pathname, searchParams } = new URL(request.url);
      const page = deskPage(pathname);
      if (!page) return new Response("Not found", { status: 404 });
      const token = searchParams.get("t") ?? "";
      const use = TICKET_USE[page];
      const ticket = await openTicket(await deskKey(authToken), use, token);
      if (!ticket) return new Response("Forbidden", { status: 403 });
      const form = new URLSearchParams(await request.text());
      const callSid = form.get(use === "briefing" ? "ParentCallSid" : "CallSid");
      if (callSid !== ticket.callSid) return new Response("Forbidden", { status: 403 });
      return new Response(`<Response>${respond(page, token, ticket, form)}</Response>`, {
        headers: { "Content-Type": "text/xml; charset=utf-8" },
      });
    },
  };
}

function deskPage(pathname: string): DeskPage | undefined {
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  return last === "briefing" || last === "accept" || last === "after" ? last : undefined;
}

function pageUrl(deskUrl: string, page: DeskPage, token: string): string {
  const url = new URL(deskUrl);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${page}`;
  url.searchParams.set("t", token);
  return url.href;
}

function returnTwiml(returnTo: string): string {
  const { protocol } = new URL(returnTo);
  const target = escapeXml(returnTo);
  if (protocol === "wss:") return `<Connect><Stream url="${target}"/></Connect>`;
  if (protocol === "https:") return `<Redirect method="POST">${target}</Redirect>`;
  throw new Error("Transfer desk returnTo must be a wss:// stream address or an https:// voice webhook");
}

function shortenBriefing(summary: string): string {
  const characters = [...summary.replace(/\s+/g, " ").trim()];
  if (characters.length <= MAX_BRIEFING_CHARACTERS) return characters.join("");
  const kept = characters.slice(0, MAX_BRIEFING_CHARACTERS - 1).join("");
  return `${kept.replace(/ [^ ]{0,30}$/, "")}…`;
}

function requireAuthToken(authToken: string): void {
  if (!authToken) throw new Error("A transfer desk needs the Twilio auth token");
}

async function deskKey(authToken: string): Promise<DeskKey> {
  requireAuthToken(authToken);
  const utf8 = new TextEncoder();
  const secret = await crypto.subtle.importKey("raw", utf8.encode(authToken), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8.encode("syrinx transfer desk") },
    secret,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function sealTicket(key: DeskKey, use: TicketUse, callSid: string, briefing: string): Promise<string> {
  const utf8 = new TextEncoder();
  const ticket: TransferTicket = { callSid, briefing, expiresAtMs: Date.now() + TICKET_LIFETIME_MS[use] };
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: utf8.encode(use) },
    key,
    utf8.encode(JSON.stringify(ticket)),
  );
  const token = new Uint8Array(NONCE_BYTES + sealed.byteLength);
  token.set(nonce);
  token.set(new Uint8Array(sealed), NONCE_BYTES);
  return encodeBase64(token).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function openTicket(key: DeskKey, use: TicketUse, token: string): Promise<TransferTicket | undefined> {
  try {
    const sealed = decodeBase64(token.replace(/-/g, "+").replace(/_/g, "/"));
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: sealed.slice(0, NONCE_BYTES), additionalData: new TextEncoder().encode(use) },
      key,
      sealed.slice(NONCE_BYTES),
    );
    const ticket: TransferTicket = JSON.parse(new TextDecoder().decode(opened));
    return ticket.expiresAtMs > Date.now() ? ticket : undefined;
  } catch {
    return undefined;
  }
}

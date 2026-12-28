export interface SpokenMessage {
  readonly role: string;
  readonly content: unknown;
}

const RECENT_MESSAGES = 6;

export function recentConversation(messages: readonly SpokenMessage[]): readonly { role: string; text: string }[] {
  return messages
    .filter(({ role }) => role === "user" || role === "assistant")
    .map(({ role, content }) => ({ role, text: textOf(content) }))
    .filter(({ text }) => text !== "")
    .slice(-RECENT_MESSAGES);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.map(textOfPart).join("").trim();
}

function textOfPart(part: unknown): string {
  if (typeof part !== "object" || part === null) return "";
  if (!("type" in part) || part.type !== "text") return "";
  return "text" in part && typeof part.text === "string" ? part.text : "";
}

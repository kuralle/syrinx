const UNSPACED_SCRIPT = "[\\p{Script=Han}\\u3000-\\u30ff\\u31f0-\\u31ff\\uff01-\\uff9f]";
const ENDS_UNSPACED_SCRIPT = new RegExp(`${UNSPACED_SCRIPT}$`, "u");
const STARTS_UNSPACED_SCRIPT = new RegExp(`^${UNSPACED_SCRIPT}`, "u");

export function appendVoiceText(existing: string, next: string): string {
  const normalizedNext = next.trim();
  if (!existing) return normalizedNext;
  if (!normalizedNext) return existing;
  if (/\s$/.test(existing) || /^\s/.test(next)) return `${existing}${normalizedNext}`;
  if (ENDS_UNSPACED_SCRIPT.test(existing) && STARTS_UNSPACED_SCRIPT.test(normalizedNext)) {
    return `${existing}${normalizedNext}`;
  }
  return `${existing} ${normalizedNext}`;
}

export function stripLeakedToolCalls(text: string): string {
  let out = text;
  out = out.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "");
  out = out.replace(/<tool_response>[\s\S]*?<\/tool_response>/gi, "");
  out = out.replace(/<\|channel\|>\s*(?:analysis|commentary|final)\b/gi, "");
  out = out.replace(/<\|[^|]*\|>/g, "");
  out = out.replace(/\[TOOL_CALLS\]/gi, "");
  return out.replace(/[ \t]{2,}/g, " ").trim();
}

export function normalizeForSpeech(text: string): string {
  let out = stripLeakedToolCalls(text);
  out = out.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/(\*\*|__)(.+?)\1/g, "$2");
  out = out.replace(/(\*|_)(?=\S)(.+?)(?<=\S)\1/g, "$2");
  out = out.replace(/~~(.+?)~~/g, "$1");
  out = out.replace(/```[a-zA-Z0-9]*\n?([\s\S]*?)```/g, "$1");
  out = out.replace(/`([^`]+)`/g, "$1");
  out = out.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  out = out.replace(/^\s{0,3}>\s?/gm, "");
  out = out.replace(/^\s{0,3}[-*+]\s+/gm, "");
  out = out.replace(/^\s{0,3}\d+\.\s+/gm, "");
  out = out.replace(/^\s{0,3}([-*_])\1{2,}\s*$/gm, "");
  out = out.replace(/[ \t]{2,}/g, " ");
  return out;
}

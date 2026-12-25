interface SentenceSegment {
  segment: string;
}

export function takeCompleteVoiceText(text: string): { text: string; remaining: string } {
  const segments = segmentSentences(text);
  let emitted = "";
  let remaining = "";
  for (const segment of segments) {
    if (remaining) {
      remaining += segment;
      continue;
    }
    if (isCompleteVoiceText(segment)) {
      emitted += segment;
    } else {
      remaining = segment;
    }
  }
  return { text: emitted.trimEnd(), remaining };
}

const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "eg", "ie",
  "am", "pm", "no", "vol", "inc", "ltd", "co", "gen", "gov", "sen", "rep",
  "apt", "dept", "approx", "est", "min", "max",
]);

function isFalseTerminalDot(endsWithDot: string): boolean {
  const beforeDot = endsWithDot.slice(0, -1);
  if (/\d$/.test(beforeDot)) return true;
  const word = beforeDot.match(/([A-Za-z][A-Za-z.]*)$/);
  if (!word) return false;
  const normalized = word[1]!.replace(/\./g, "").toLowerCase();
  if (ABBREVIATIONS.has(normalized)) return true;
  if (normalized.length === 1) return true;
  return false;
}

export function isCompleteVoiceText(text: string): boolean {
  const trimmed = text.trim();
  for (let index = trimmed.length - 1; index >= 0; index -= 1) {
    const char = trimmed[index]!;
    if (isClosingPunctuation(char)) continue;
    if (!isTerminalPunctuation(char)) return false;
    if (char === "." && isFalseTerminalDot(trimmed.slice(0, index + 1))) return false;
    return true;
  }
  return false;
}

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

function isClosingPunctuation(char: string): boolean {
  return char === ")" || char === "]" || char === "}" || char === "\"" || char === "'" || char === "”" || char === "’";
}

function isTerminalPunctuation(char: string): boolean {
  return char === "." ||
    char === "!" ||
    char === "?" ||
    char === "。" ||
    char === "！" ||
    char === "？" ||
    char === "؟" ||
    char === "।" ||
    char === "॥";
}

let cachedSegmenter: { segment(text: string): Iterable<SentenceSegment> } | null | undefined;

function getSentenceSegmenter(): { segment(text: string): Iterable<SentenceSegment> } | null {
  if (cachedSegmenter === undefined) cachedSegmenter = createSentenceSegmenter();
  return cachedSegmenter;
}

function segmentSentences(text: string): string[] {
  const segmenter = getSentenceSegmenter();
  if (segmenter) {
    return Array.from(segmenter.segment(text), (part) => part.segment);
  }

  const segments: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (!isTerminalPunctuation(text[index]!)) continue;
    let end = index + 1;
    while (end < text.length && isClosingPunctuation(text[end]!)) end += 1;
    if (end < text.length && !/\s/.test(text[end]!)) continue;
    segments.push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) segments.push(text.slice(start));
  return segments;
}

function createSentenceSegmenter(): { segment(text: string): Iterable<SentenceSegment> } | null {
  const Segmenter = (Intl as unknown as { Segmenter?: new (
    locale?: string | string[],
    options?: { granularity: "sentence" },
  ) => { segment(text: string): Iterable<SentenceSegment> } }).Segmenter;
  if (!Segmenter) return null;
  try {
    return new Segmenter(undefined, { granularity: "sentence" });
  } catch {
    return null;
  }
}

export function takeFirstFragment(text: string, minChars: number): { text: string; remaining: string } {
  if (text.length < minChars) return { text: "", remaining: text };
  for (let i = minChars - 1; i < text.length - 1; i += 1) {
    const ch = text[i];
    if (ch !== "," && ch !== ";" && ch !== ":" && ch !== "—") continue;
    const next = text[i + 1];
    if (next !== " " && next !== "\n") continue;
    return { text: text.slice(0, i + 1).trimEnd(), remaining: text.slice(i + 1) };
  }
  return { text: "", remaining: text };
}

const JOINS_NEXT = new Set([
  "mr", "mrs", "ms", "dr", "prof", "st", "vs", "eg", "ie", "no", "vol", "gen", "gov", "sen", "rep", "approx", "est",
]);
const MAY_END = new Set(["am", "pm", "etc", "sr", "jr", "inc", "ltd", "co", "apt", "dept", "min", "max"]);
const CALENDAR = new Set(
  Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2024, i, i + 1))).flatMap((date) =>
    [{ month: "long" }, { weekday: "long" }].map((part) =>
      new Intl.DateTimeFormat("en", { ...part, timeZone: "UTC" } as Intl.DateTimeFormatOptions).format(date),
    ),
  ),
);
const INITIALS = /^(\p{Lu}|(\p{L}\p{M}*\.)+\p{L}\p{M}*)$/u;
const MAY_ABBREVIATE = /^(\p{Lo}\p{M}*|\p{Lu}\p{L})$/u;
const ENDS_ALONE = /[。！？।॥؟]/;
const STOP = /[.!?。！？।॥؟]/;
const CLOSER = /[)\]}"'”’]/;

type Verdict = "end" | "not_end" | "unclear";

export class SpeakableText {
  private pending = "";
  private scanned = 0;
  private started = false;

  constructor(private readonly firstClauseMinChars = 25) {}

  push(delta: string): string {
    this.pending += delta;
    let cut = 0;
    let at = this.scanned;
    while (at < this.pending.length) {
      const char = this.pending[at]!;
      if (char === "\n") {
        cut = at + 1;
      } else if (STOP.test(char)) {
        let end = at + 1;
        while (end < this.pending.length && STOP.test(this.pending[end]!)) end += 1;
        while (end < this.pending.length && CLOSER.test(this.pending[end]!)) end += 1;
        const verdict = this.judge(at, end);
        if (verdict === "unclear") break;
        if (verdict === "end") cut = end;
        at = end;
        continue;
      }
      at += 1;
    }
    if (cut === 0 && !this.started) cut = this.firstClauseEnd();
    this.scanned = Math.max(0, at - cut);
    return this.take(cut);
  }

  private firstClauseEnd(): number {
    if (this.firstClauseMinChars <= 0) return 0;
    for (let at = this.firstClauseMinChars - 1; at < this.pending.length - 1; at += 1) {
      if (/[,;:—]/.test(this.pending[at]!) && /\s/.test(this.pending[at + 1]!)) return at + 1;
    }
    return 0;
  }

  flush(): string {
    this.scanned = 0;
    return this.take(this.pending.length);
  }

  private take(length: number): string {
    const text = this.pending.slice(0, length).trim();
    this.pending = this.pending.slice(length);
    if (text !== "") this.started = true;
    return text;
  }

  private judge(stop: number, end: number): Verdict {
    const { pending } = this;
    const next = pending.slice(end).match(/^(\s*)(\S?)/)!;
    const [spaced, following] = [next[1] !== "", next[2]!];
    const last = pending[end - 1]!;
    if (ENDS_ALONE.test(pending[stop]!)) return "end";
    if (following !== "" && !spaced) return "not_end";
    if (pending[stop] !== "." || pending[stop + 1] === ".") {
      if (following === "") return pending[stop] === "." ? "unclear" : "end";
      return /\p{Ll}/u.test(following) && last !== "!" && last !== "?" ? "not_end" : "end";
    }
    const word = pending.slice(0, stop).match(/[\p{L}\p{M}\p{N}.]*$/u)![0];
    const letters = word.replace(/\./g, "").toLowerCase();
    if (/\d$/.test(word)) {
      const listMarker = pending.slice(0, stop - word.length).trim() === "" && /^\d{1,2}$/.test(word);
      if (listMarker) return "not_end";
      return following === "" ? "unclear" : /\p{Ll}/u.test(following) ? "not_end" : "end";
    }
    if (MAY_END.has(letters)) {
      if (following === "") return "unclear";
      if (!/\p{Lu}/u.test(following)) return "not_end";
      const nextWord = pending.slice(end).match(/^\s*([\p{L}\p{M}]+)(?=[^\p{L}\p{M}])/u)?.[1];
      if (nextWord === undefined) return "unclear";
      return CALENDAR.has(nextWord) ? "not_end" : "end";
    }
    if (INITIALS.test(word) || JOINS_NEXT.has(letters)) return "not_end";
    if (!MAY_ABBREVIATE.test(word)) return "end";
    if (following === "") return "unclear";
    return /\d/.test(following) ? "not_end" : "end";
  }
}

export function isCompleteVoiceText(text: string): boolean {
  const whole = text.trim();
  return whole !== "" && new SpeakableText(0).push(`${whole} X `) === whole;
}

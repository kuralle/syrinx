export class TurnTranscriptStitcher {
  private contextId = "";
  private heard: string[] = [];
  private inherited: string[] = [];
  private replayed: string[] = [];
  private emitted = 0;

  startReplay(): void {
    this.inherited = [...this.heard];
    this.replayed = [];
    this.emitted = 0;
  }

  segment(contextId: string, text: string): string {
    if (contextId !== this.contextId) {
      this.clear();
      this.contextId = contextId;
    }
    const words = splitWords(text);
    if (this.inherited.length === 0) {
      this.heard.push(...words);
      return text;
    }
    this.replayed.push(...words);
    const freshCount = this.replayed.length - overlapLength(this.inherited, this.replayed);
    const unseen = Math.min(words.length, Math.max(0, freshCount - this.emitted));
    this.emitted += unseen;
    const fresh = words.slice(words.length - unseen);
    this.heard.push(...fresh);
    return unseen === words.length ? text : fresh.join(" ");
  }

  turn(contextId: string, text: string): string {
    if (contextId !== this.contextId || this.inherited.length === 0) return text;
    if (this.replayed.length > 0) return this.heard.join(" ");
    const words = splitWords(text);
    return [...this.inherited, ...words.slice(overlapLength(this.inherited, words))].join(" ");
  }

  settle(contextId: string): void {
    if (contextId === this.contextId) this.clear();
  }

  clear(): void {
    this.contextId = "";
    this.heard = [];
    this.startReplay();
  }
}

function overlapLength(earlier: readonly string[], replayed: readonly string[]): number {
  for (let start = 0; start < earlier.length; start += 1) {
    const length = Math.min(earlier.length - start, replayed.length);
    let matched = 0;
    while (matched < length && sameWord(earlier[start + matched]!, replayed[matched]!)) matched += 1;
    if (matched === length) return length;
  }
  return 0;
}

function sameWord(a: string, b: string): boolean {
  return normalized(a) === normalized(b);
}

function normalized(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

function splitWords(text: string): string[] {
  return text.split(/\s+/).filter((word) => word !== "");
}

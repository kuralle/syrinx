export type TurnCompletionTag = "complete" | "incomplete_short" | "incomplete_long";

const TAG_BY_MARKER: ReadonlyMap<string, TurnCompletionTag> = new Map([
  ["✓", "complete"],
  ["○", "incomplete_short"],
  ["◐", "incomplete_long"],
]);

export const TURN_COMPLETION_PROMPT_MIXIN = `Before every reply, judge whether the user has finished their turn, and begin your output with exactly one marker character:
✓ The user finished their thought or asked something you can answer. Output ✓, then one space, then your reply.
○ The user stopped mid-sentence and will continue within a few seconds. Output only ○ and nothing else.
◐ The user asked for time, or is thinking before continuing. Output only ◐ and nothing else.
Judge the meaning of the words, not their length: a short answer such as "yes" is finished. When unsure, use ✓. Never mention or explain the markers.`;

export interface TurnCompletionPush {
  readonly tag?: TurnCompletionTag;
  readonly emit: string;
  readonly decided: boolean;
}

export interface TurnCompletionResult {
  readonly tag: TurnCompletionTag;
  readonly emit: string;
}

export class TurnCompletionStreamFilter {
  private leading = "";
  private tag: TurnCompletionTag | undefined;
  private separatorPending = false;

  push(delta: string): TurnCompletionPush {
    if (this.tag !== undefined) return this.decided(this.tag, delta);

    this.leading += delta;
    const body = this.leading.trimStart();
    const first = body.charAt(0);
    if (first === "") return { emit: "", decided: false };

    const marked = TAG_BY_MARKER.get(first);
    this.tag = marked ?? "complete";
    this.separatorPending = marked === "complete";
    const text = marked === undefined ? this.leading : body.slice(1);
    this.leading = "";
    return this.decided(this.tag, text);
  }

  finish(): TurnCompletionResult {
    const emit = this.leading;
    this.leading = "";
    this.tag ??= "complete";
    return { tag: this.tag, emit };
  }

  private decided(tag: TurnCompletionTag, text: string): TurnCompletionPush {
    return { tag, emit: tag === "complete" ? this.dropSeparator(text) : "", decided: true };
  }

  private dropSeparator(text: string): string {
    if (!this.separatorPending || text === "") return text;
    this.separatorPending = false;
    return text.startsWith(" ") ? text.slice(1) : text;
  }
}

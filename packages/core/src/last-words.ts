export type CallEvent =
  | "hearing_fails" | "hearing_doubtful" | "hearing_ready" | "hearing_lost" | "words_heard"
  | "voice_fails" | "voice_ready" | "voice_lost" | "voice_heard"
  | "cannot_go_on" | "played" | "end_call" | "transfer" | "time_up"
  | "accepted" | "refused" | "answer_lost" | "caller_leaves";

export type CallAction =
  | "restart_hearing" | "restart_voice"
  | "say_sorry" | "say_transfer_failed" | "say_goodbye"
  | "hang_up" | "transfer" | "rescue" | "close";

type Exit = "hang_up" | "transfer" | "rescue";
type Sense = "fine" | "restarting" | "restarted" | "lost";

type Phase =
  | { readonly at: "talking" }
  | { readonly at: "recovering"; readonly played: boolean }
  | { readonly at: "goodbye"; readonly exit: Exit }
  | { readonly at: "leaving"; readonly exit: Exit; readonly tries: number }
  | { readonly at: "gone" };

const MAX_HANG_UP_TRIES = 2;
const ENDS_THE_GOODBYE: ReadonlySet<CallEvent> = new Set(["played", "time_up", "voice_fails", "voice_lost"]);

export class LastWords {
  private phase: Phase = { at: "talking" };
  private hearing: Sense = "fine";
  private voice: Sense = "fine";

  get isWaiting(): boolean {
    return this.phase.at !== "talking" && this.phase.at !== "gone";
  }

  get isEnding(): boolean {
    return this.phase.at === "goodbye" || this.phase.at === "leaving" || this.phase.at === "gone";
  }

  get exit(): Exit | null {
    return this.phase.at === "goodbye" || this.phase.at === "leaving" ? this.phase.exit : null;
  }

  on(event: CallEvent): CallAction[] {
    if (this.phase.at === "gone") return [];
    if (event === "caller_leaves") return this.close();
    const restarts = this.mayTalkAgain() ? this.noticeHealth(event) : [];
    return [...restarts, ...this.advance(event, restarts.length > 0)];
  }

  private mayTalkAgain(): boolean {
    return this.exit === null || this.exit === "transfer";
  }

  private noticeHealth(event: CallEvent): CallAction[] {
    switch (event) {
      case "hearing_fails":
        if (this.hearing === "restarted") this.hearing = "lost";
        if (this.hearing !== "fine") return [];
        this.hearing = "restarting";
        return ["restart_hearing"];
      case "hearing_doubtful":
        if (this.hearing !== "fine") return [];
        this.hearing = "restarting";
        return ["restart_hearing"];
      case "voice_fails":
        if (this.voice === "restarted") this.voice = "lost";
        if (this.voice !== "fine") return [];
        this.voice = "restarting";
        return ["restart_voice"];
      case "hearing_ready":
        if (this.hearing === "restarting") this.hearing = "restarted";
        return [];
      case "voice_ready":
        if (this.voice === "restarting") this.voice = "restarted";
        return [];
      case "hearing_lost":
        this.hearing = "lost";
        return [];
      case "voice_lost":
        this.voice = "lost";
        return [];
      case "words_heard":
        if (this.hearing === "restarted") this.hearing = "fine";
        return [];
      case "voice_heard":
        if (this.voice === "restarted") this.voice = "fine";
        return [];
      default:
        return [];
    }
  }

  private advance(event: CallEvent, isRestarting: boolean): CallAction[] {
    switch (this.phase.at) {
      case "talking":
      case "recovering":
        if (event === "end_call") return this.sayGoodbye("hang_up");
        if (event === "transfer") return this.sayGoodbye("transfer");
        if (event === "cannot_go_on" || this.hearing === "lost" || this.voice === "lost") return this.giveUp();
        return this.recover(event, isRestarting);
      case "goodbye":
        return ENDS_THE_GOODBYE.has(event) ? this.leave(this.phase.exit) : [];
      case "leaving":
        if (event === "accepted") return this.close();
        if (event === "refused") return this.afterRefusal(this.phase.exit, this.phase.tries);
        if (event === "answer_lost" && this.phase.exit === "hang_up") return this.hangUpAgain(this.phase.tries);
        if (event === "time_up") return this.phase.exit === "hang_up" ? this.hangUpAgain(this.phase.tries) : this.close();
        return [];
      case "gone":
        return [];
    }
  }

  private recover(event: CallEvent, isRestarting: boolean): CallAction[] {
    if (isRestarting) {
      const isFirst = this.phase.at === "talking";
      if (isFirst || event === "voice_fails") this.phase = { at: "recovering", played: false };
      return isFirst && this.voice !== "restarting" ? ["say_sorry"] : [];
    }
    if (this.phase.at !== "recovering") return [];
    if (event === "time_up") return this.phase.played ? this.giveUp() : this.leave("rescue");
    if (event === "voice_ready" && this.voice === "restarted") return ["say_sorry"];
    if (event === "played" && this.voice !== "restarting") this.phase = { at: "recovering", played: true };
    if (this.phase.played && this.hearing !== "restarting") this.phase = { at: "talking" };
    return [];
  }

  private giveUp(): CallAction[] {
    return this.voice === "fine" || this.voice === "restarted" ? this.sayGoodbye("rescue") : this.leave("rescue");
  }

  private sayGoodbye(exit: Exit): CallAction[] {
    this.phase = { at: "goodbye", exit };
    return ["say_goodbye"];
  }

  private leave(exit: Exit, tries = 1): CallAction[] {
    this.phase = { at: "leaving", exit, tries };
    return [exit];
  }

  private afterRefusal(exit: Exit, tries: number): CallAction[] {
    if (exit === "rescue") return this.leave("hang_up");
    if (exit === "hang_up") return this.hangUpAgain(tries);
    if (this.hearing === "lost" || this.voice === "lost") return this.giveUp();
    this.phase = { at: "recovering", played: false };
    return this.voice === "restarting" ? [] : ["say_transfer_failed"];
  }

  private hangUpAgain(tries: number): CallAction[] {
    return tries < MAX_HANG_UP_TRIES ? this.leave("hang_up", tries + 1) : this.close();
  }

  private close(): CallAction[] {
    this.phase = { at: "gone" };
    return ["close"];
  }
}

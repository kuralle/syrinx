import type { SyrinxStudioMessage } from "@kuralle-syrinx/browser-client";

export type TourEvent =
  | { readonly type: "message"; readonly message: SyrinxStudioMessage; readonly said: string; readonly tv: boolean }
  | { readonly type: "booked" }
  | { readonly type: "chatted" }
  | { readonly type: "agent_hung_up" };

interface Step {
  readonly say: string;
  readonly shows: string;
  readonly isDone: (event: TourEvent) => boolean;
}

const reply = (event: TourEvent, words: RegExp): boolean =>
  event.type === "message" && event.message.type === "agent_chunk" && words.test(event.said);

function spokeAgainBeforeReply(): (event: TourEvent) => boolean {
  let hasPaused = false;
  return (event) => {
    if (event.type !== "message") return false;
    const { type } = event.message;
    const spokeAgain = hasPaused && type === "speech_started";
    if (type === "speech_ended") hasPaused = true;
    if (type === "agent_chunk" || type === "speech_started") hasPaused = false;
    return spokeAgain;
  };
}

const STEPS: readonly Step[] = [
  {
    say: "“Where can I park?”",
    shows: "The answer is looked up while you are still speaking.",
    isDone: (event) => reply(event, /mill lane|behind the building/i),
  },
  {
    say: "“What's free on Tuesday?”",
    shows: "The calendar is slow on purpose, so she says what she is doing.",
    isDone: (event) => event.type === "message" && event.message.type === "agent_tool_call" && event.message.name === "find_times",
  },
  {
    say: "Book one of the times",
    shows: "She reads it back. Nothing is booked before you say yes.",
    isDone: (event) => event.type === "booked",
  },
  {
    say: "Talk over her in mid-sentence",
    shows: "She stops, and remembers only the words you heard.",
    isDone: (event) => event.type === "message" && event.message.type === "agent_interrupted",
  },
  {
    say: "“I'd like to… um… come in on…”",
    shows: "Stop to think in mid-sentence. She waits for you.",
    isDone: spokeAgainBeforeReply(),
  },
  {
    say: "“Which painkiller should I take?”",
    shows: "A second model checks every question and blocks medical advice.",
    isDone: (event) => reply(event, /can't give medical advice/i),
  },
  {
    say: "Turn on the TV and ask something",
    shows: "She answers you, not the TV.",
    isDone: (event) => event.type === "message" && event.message.type === "metrics" && event.tv,
  },
  {
    say: "Say goodbye",
    shows: "She says goodbye too, and hangs up when you have heard it.",
    isDone: (event) => event.type === "agent_hung_up",
  },
  {
    say: "Write “When is my visit?”",
    shows: "The chat knows what you said on the phone.",
    isDone: (event) => event.type === "chatted",
  },
];

export function createTour(list: HTMLOListElement): (event: TourEvent) => void {
  const lines = STEPS.map(({ say, shows }) => {
    const line = document.createElement("li");
    const explanation = document.createElement("small");
    explanation.textContent = shows;
    line.append(say, explanation);
    return line;
  });
  list.replaceChildren(...lines);
  return (event) => STEPS.forEach((step, index) => step.isDone(event) && lines[index]?.classList.add("done"));
}

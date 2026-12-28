import type { SyrinxStudioMessage } from "@kuralle-syrinx/browser-client";

type Speaker = "you" | "rosie";

export class Conversation {
  readonly #list: HTMLOListElement;
  readonly #lines = new Map<string, HTMLLIElement>();
  readonly #finished = new Set<string>();

  constructor(list: HTMLOListElement) {
    this.#list = list;
  }

  show(message: SyrinxStudioMessage): void {
    const turn = "turnId" in message ? (message.turnId ?? "") : "";
    if (message.type === "stt_chunk") this.#write("you", turn, message.transcript).classList.add("hearing");
    if (message.type === "stt_output") this.#write("you", turn, message.transcript).classList.remove("hearing");
    if (message.type === "agent_chunk") {
      if (this.#finished.delete(turn)) this.#lines.delete(`rosie:${turn}`);
      this.#write("rosie", turn, this.said(turn) + message.text);
    }
    if (message.type === "agent_end") this.#finished.add(turn);
    if (message.type === "agent_interrupted") this.#cut(turn, message.text ?? "");
    if (message.type === "agent_tool_call") this.note(toolNote(message.name, message.args));
  }

  said(turn: string): string {
    return this.#lines.get(`rosie:${turn}`)?.textContent ?? "";
  }

  write(speaker: Speaker, text: string): void {
    this.#write(speaker, crypto.randomUUID(), text);
  }

  note(text: string): void {
    this.#append("note").textContent = text;
  }

  clear(): void {
    this.#lines.clear();
    this.#finished.clear();
    this.#list.replaceChildren();
  }

  #write(speaker: Speaker, turn: string, text: string): HTMLLIElement {
    const key = `${speaker}:${turn}`;
    const line = this.#lines.get(key) ?? this.#append(speaker);
    this.#lines.set(key, line);
    line.replaceChildren(paragraph(text));
    this.#list.scrollTop = this.#list.scrollHeight;
    return line;
  }

  #cut(turn: string, heard: string): void {
    const line = this.#lines.get(`rosie:${turn}`);
    const written = line?.textContent ?? "";
    if (!line || !written.startsWith(heard)) return;
    const unheard = document.createElement("s");
    unheard.textContent = written.slice(heard.length);
    const text = paragraph(heard);
    text.append(unheard);
    line.replaceChildren(text);
  }

  #append(kind: Speaker | "note"): HTMLLIElement {
    const line = document.createElement("li");
    line.className = kind;
    this.#list.append(line);
    this.#list.scrollTop = this.#list.scrollHeight;
    return line;
  }
}

function paragraph(text: string): HTMLParagraphElement {
  const element = document.createElement("p");
  element.textContent = text;
  return element;
}

function toolNote(name: string, args: unknown): string {
  const details = args && typeof args === "object" ? Object.values(args).filter((value) => typeof value === "string") : [];
  return [name.replaceAll("_", " "), ...details].join(" · ");
}

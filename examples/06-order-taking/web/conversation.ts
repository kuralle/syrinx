import type { SyrinxStudioMessage } from "@kuralle-syrinx/browser-client";

type Speaker = "you" | "shop";

export class Conversation {
  readonly #list: HTMLElement;
  readonly #lines = new Map<string, HTMLLIElement>();

  constructor(list: HTMLElement) {
    this.#list = list;
  }

  show(message: SyrinxStudioMessage): void {
    const turn = "turnId" in message ? (message.turnId ?? "") : "";
    if (message.type === "stt_chunk") this.write("you", message.transcript, turn).classList.add("hearing");
    if (message.type === "stt_output") this.write("you", message.transcript, turn).classList.remove("hearing");
    if (message.type === "agent_chunk") this.write("shop", (this.#lines.get(`shop:${turn}`)?.textContent ?? "") + message.text, turn);
    if (message.type === "agent_interrupted") this.#cut(turn, message.text ?? "");
  }

  write(speaker: Speaker, text: string, turn: string = crypto.randomUUID()): HTMLLIElement {
    const key = `${speaker}:${turn}`;
    let line = this.#lines.get(key);
    if (!line) {
      line = document.createElement("li");
      line.className = speaker;
      this.#lines.set(key, line);
      this.#list.append(line);
    }
    line.textContent = text;
    this.#list.scrollTop = this.#list.scrollHeight;
    return line;
  }

  clear(): void {
    this.#lines.clear();
    this.#list.replaceChildren();
  }

  #cut(turn: string, heard: string): void {
    const line = this.#lines.get(`shop:${turn}`);
    const written = line?.textContent ?? "";
    if (!line || !written.startsWith(heard)) return;
    const unheard = document.createElement("s");
    unheard.textContent = written.slice(heard.length);
    line.replaceChildren(heard, unheard);
  }
}

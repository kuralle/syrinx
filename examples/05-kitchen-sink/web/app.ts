import { SyrinxBrowserClient, type SyrinxBrowserClientEvent, type SyrinxStudioMessage } from "@kuralle-syrinx/browser-client";
import { INITIAL_AGENT_STATE, nextAgentState, type AgentState } from "@kuralle-syrinx/browser-client/agent-state";
import { officeBackground } from "@kuralle-syrinx/core/office-sounds";
import { Conversation } from "./conversation.js";
import { openRoom, type Room } from "./microphone.js";
import { createTour } from "./tour.js";

const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const STATES: Readonly<Record<AgentState, string>> = {
  idle: "Rosie is listening",
  listening: "Rosie hears you",
  endpointing: "Are you done?",
  thinking: "Rosie is thinking",
  speaking: "Rosie is speaking",
  interrupted: "Rosie stopped for you",
};
const PARTS: Readonly<Record<string, string>> = {
  end_of_turn: "knowing you are done",
  model: "thinking",
  first_sentence: "first sentence",
  tools: "calendar",
  voice: "voice",
};

const HUNG_UP = "caller hung up";

const callButton = element<HTMLButtonElement>("call");
const stateLine = element("state");
const tvSwitch = element<HTMLInputElement>("tv");
const isolationSwitch = element<HTMLInputElement>("isolation");
const chatForm = element<HTMLFormElement>("chat");
const messageInput = element<HTMLInputElement>("message");
const conversation = new Conversation(element("conversation"));
const visit = createTour(element("tour"));
const key = new URLSearchParams(location.search).get("key") ?? "";

function person(): string {
  const id = localStorage.getItem("person") ?? crypto.randomUUID();
  localStorage.setItem("person", id);
  return id;
}

function address(path: string, params: Readonly<Record<string, string>> = {}): string {
  return `${location.origin}/agents/front-desk/${person()}${path}?${new URLSearchParams({ key, ...params }).toString()}`;
}

async function showVisits(): Promise<void> {
  const response = await fetch(address("/visits"));
  if (!response.ok) {
    stateLine.textContent = response.status === 401 ? "Open this page with its access key" : "The clinic does not answer";
    callButton.disabled = response.status === 401;
    return;
  }
  const visits = (await response.json()) as readonly { reference: string; treatment: string; time: string; name: string }[];
  const lines = visits.map(({ reference, treatment, time, name }) => {
    const line = document.createElement("li");
    const details = document.createElement("small");
    details.textContent = `${time} · ${reference}`;
    line.append(`${name}, ${treatment}`, details);
    return line;
  });
  if (lines.length > 0) visit({ type: "booked" });
  const empty = document.createElement("li");
  empty.className = "empty";
  empty.textContent = "No visits yet";
  element("visits").replaceChildren(...(lines.length > 0 ? lines : [empty]));
}

function showLatency({ ttfaMs, parts = [] }: Extract<SyrinxStudioMessage, { type: "metrics" }>): void {
  if (ttfaMs === undefined) return;
  const total = document.createElement("div");
  total.className = "total";
  total.textContent = `${(ttfaMs / 1000).toFixed(2)} s`;
  const bar = document.createElement("div");
  bar.className = "bar";
  bar.append(
    ...parts.map(({ name, ms }) => {
      const segment = document.createElement("i");
      segment.dataset.part = name;
      segment.style.flex = String(ms);
      return segment;
    }),
  );
  const details = parts.map(({ name, ms }) => `${PARTS[name] ?? name} ${String(Math.round(ms))} ms`).join(", ");
  element("latency").replaceChildren(total, bar, `From your last word to her first: ${details}.`);
}

interface Call {
  hangUp(): void;
  setTv(on: boolean): void;
}

async function startCall(onEnd: () => void): Promise<Call> {
  const context = new AudioContext();
  await context.resume();
  const url = address("", { voice: "1", isolation: isolationSwitch.checked ? "on" : "off" }).replace(/^http/, "ws");
  const client = new SyrinxBrowserClient({ url, audioContext: context, background: officeBackground() });
  let room: Room | undefined;
  let state = INITIAL_AGENT_STATE;

  const end = (): void => {
    room?.leave();
    void context.close();
    onEnd();
  };
  client.on((event: SyrinxBrowserClientEvent) => {
    if (event.type === "reconnecting") stateLine.textContent = "Connection lost, calling again";
    if (event.type === "close") {
      if (event.reason !== HUNG_UP) visit({ type: "agent_hung_up" });
      end();
    }
    if (event.type !== "message") return;
    const { message } = event;
    conversation.show(message);
    state = nextAgentState(state, message, Date.now());
    stateLine.textContent = STATES[state.state];
    if (message.type === "metrics") showLatency(message);
    if (message.type === "agent_end" || message.type === "agent_tool_result") void showVisits();
    if (message.type === "error") conversation.note(message.message);
    const said = "turnId" in message ? conversation.said(message.turnId ?? "") : "";
    visit({ type: "message", message, said, tv: tvSwitch.checked });
  });

  try {
    room = await openRoom(context, (frame, sampleRateHz) => {
      if (client.connected) client.sendAudioPcm(frame, sampleRateHz);
    });
  } catch (error) {
    await context.close();
    throw error;
  }
  room.setTv(tvSwitch.checked);
  drawLevel(room.analyser);
  client.connect();
  return { hangUp: () => client.close(1000, HUNG_UP), setTv: (on) => room?.setTv(on) };
}

function drawLevel(analyser: AnalyserNode): void {
  const canvas = element<HTMLCanvasElement>("level");
  const pen = canvas.getContext("2d");
  if (!pen) return;
  const bands = new Uint8Array(48);
  const draw = (): void => {
    pen.clearRect(0, 0, canvas.width, canvas.height);
    if (!call) return;
    analyser.getByteFrequencyData(bands);
    pen.fillStyle = getComputedStyle(stateLine).color;
    const step = canvas.width / bands.length;
    bands.forEach((level, index) => {
      const height = Math.max(3, (level / 255) * canvas.height);
      pen.fillRect(index * step, (canvas.height - height) / 2, step * 0.55, height);
    });
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}

let call: Call | undefined;

callButton.addEventListener("click", () => {
  if (call) {
    call.hangUp();
    return;
  }
  callButton.disabled = true;
  stateLine.textContent = "Calling";
  startCall(() => {
    call = undefined;
    callButton.textContent = "Call";
    callButton.className = "";
    isolationSwitch.disabled = false;
    stateLine.textContent = "Call ended";
    conversation.note("Call ended");
    void showVisits();
  })
    .then((started) => {
      call = started;
      callButton.textContent = "Hang up";
      callButton.className = "live";
      isolationSwitch.disabled = true;
    })
    .catch((error: unknown) => {
      stateLine.textContent = error instanceof DOMException && error.name === "NotAllowedError" ? "Allow the microphone to call" : "The call did not start";
    })
    .finally(() => {
      callButton.disabled = false;
    });
});

tvSwitch.addEventListener("change", () => call?.setTv(tvSwitch.checked));

element("new-person").addEventListener("click", () => {
  call?.hangUp();
  localStorage.removeItem("person");
  conversation.clear();
  void showVisits();
});

chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const message = messageInput.value.trim();
  if (!message) return;
  messageInput.value = "";
  conversation.write("you", message);
  void sendChat(message);
});

async function sendChat(message: string): Promise<void> {
  const response = await fetch(address("/chat"), { method: "POST", body: JSON.stringify({ message }) });
  const answer = (await response.json().catch(() => ({}))) as { response?: string };
  if (answer.response) {
    conversation.write("rosie", answer.response);
    visit({ type: "chatted" });
  } else conversation.note("No answer. Try again.");
  void showVisits();
}

void showVisits();

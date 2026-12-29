import { createAudioWorkletCapture, openMicrophone, SyrinxBrowserClient, type SyrinxStudioMessage } from "@kuralle-syrinx/browser-client";
import { INITIAL_AGENT_STATE, nextAgentState, type AgentState } from "@kuralle-syrinx/browser-client/agent-state";
import { Conversation } from "./conversation.js";

interface OrderView {
  readonly items: readonly string[];
  readonly total: string;
  readonly placed: readonly { readonly number: string; readonly name: string }[];
}

const CAPTURE_SAMPLE_RATE_HZ = 16_000;
const QUIETEST_SHOWN_DB = -60;
const STATES: Readonly<Record<AgentState, string>> = {
  idle: "Mia is listening",
  listening: "Mia hears you",
  endpointing: "Are you done?",
  thinking: "Mia is writing it down",
  speaking: "Mia is speaking",
  interrupted: "Mia stopped for you",
};

const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const callButton = element<HTMLButtonElement>("call");
const stateLine = element("state");
const microphoneLine = element("microphone");
const microphoneLevel = element<HTMLMeterElement>("microphone-level");
const messageInput = element<HTMLInputElement>("message");
const conversation = new Conversation(element("conversation"));
const key = new URLSearchParams(location.search).get("key") ?? "";
let hangUp: (() => void) | undefined;

function address(path: string, params: Readonly<Record<string, string>> = {}): string {
  const customer = localStorage.getItem("customer") ?? crypto.randomUUID();
  localStorage.setItem("customer", customer);
  return `${location.origin}/agents/order-desk/${customer}${path}?${new URLSearchParams({ key, ...params }).toString()}`;
}

function entry(tag: string, text: string, className = ""): HTMLElement {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

async function showOrder(): Promise<void> {
  const response = await fetch(address("/order"));
  if (!response.ok) {
    stateLine.textContent = response.status === 401 ? "Open this page with its access key" : "The shop does not answer";
    callButton.disabled = response.status === 401;
    return;
  }
  const { items, total, placed } = (await response.json()) as OrderView;
  element("items").replaceChildren(...(items.length > 0 ? items.map((item) => entry("li", item)) : [entry("li", "Nothing yet", "empty")]));
  element("total").textContent = items.length > 0 ? total : "";
  element("placed").replaceChildren(...placed.map(({ number, name }) => entry("p", `Order ${number} for ${name} is placed.`)));
}

function loudness(frame: Int16Array): number {
  const power = frame.reduce((sum, sample) => sum + (sample / 32_768) ** 2, 0) / frame.length;
  return Math.max(0, 1 - (10 * Math.log10(power)) / QUIETEST_SHOWN_DB);
}

async function startCall(onEnd: () => void): Promise<() => void> {
  const audioContext = new AudioContext();
  await audioContext.resume();
  const microphone = await openMicrophone().catch(async (error: unknown) => {
    await audioContext.close();
    throw error;
  });
  const client = new SyrinxBrowserClient({ url: address("", { voice: "1" }).replace("http", "ws"), audioContext });
  const capture = await createAudioWorkletCapture({
    context: audioContext,
    stream: microphone,
    targetSampleRateHz: CAPTURE_SAMPLE_RATE_HZ,
    onFrame: (frame) => {
      microphoneLevel.value = Math.max(loudness(frame), microphoneLevel.value * 0.9);
      if (client.connected) client.sendAudioPcm(frame, CAPTURE_SAMPLE_RATE_HZ);
    },
  });
  element("microphone-name").textContent = microphone.getAudioTracks()[0]?.label ?? "";
  microphoneLevel.value = 0;
  microphoneLine.hidden = false;
  let state = INITIAL_AGENT_STATE;
  const onMessage = (message: SyrinxStudioMessage): void => {
    conversation.show(message);
    state = nextAgentState(state, message, Date.now());
    stateLine.textContent = STATES[state.state];
    if (message.type === "agent_tool_result" || message.type === "agent_end") void showOrder();
  };
  client.on((event) => {
    if (event.type === "message") onMessage(event.message);
    if (event.type === "reconnecting") stateLine.textContent = "Connection lost, calling again";
    if (event.type !== "close") return;
    capture.stop();
    for (const track of microphone.getTracks()) track.stop();
    void audioContext.close();
    microphoneLine.hidden = true;
    onEnd();
  });
  client.connect();
  return () => client.close(1000, "caller hung up");
}

async function call(): Promise<void> {
  callButton.disabled = true;
  stateLine.textContent = "Calling";
  try {
    hangUp = await startCall(() => {
      hangUp = undefined;
      callButton.textContent = "Call";
      callButton.className = "";
      stateLine.textContent = "Call ended";
      void showOrder();
    });
    callButton.textContent = "Hang up";
    callButton.className = "live";
  } catch (error) {
    stateLine.textContent = error instanceof DOMException && error.name === "NotAllowedError" ? "Allow the microphone to call" : "The call did not start";
  } finally {
    callButton.disabled = false;
  }
}

async function write(message: string): Promise<void> {
  conversation.write("you", message);
  const response = await fetch(address("/chat"), { method: "POST", body: JSON.stringify({ message }) });
  const answer = response.ok ? ((await response.json()) as { response: string }).response : "Sorry, I missed that. Could you say it again?";
  conversation.write("shop", answer);
  void showOrder();
}

callButton.addEventListener("click", () => (hangUp ? hangUp() : void call()));
element("chat").addEventListener("submit", (event) => {
  event.preventDefault();
  const message = messageInput.value.trim();
  messageInput.value = "";
  if (message) void write(message);
});
element("new-person").addEventListener("click", () => {
  hangUp?.();
  localStorage.removeItem("customer");
  conversation.clear();
  void showOrder();
});
void showOrder();

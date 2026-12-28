import { fork, type ChildProcess } from "node:child_process";
import { on, once } from "node:events";
import os from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { ReasoningBridge } from "../packages/aisdk/src/index.js";
import { decodeMuLawToPcm16, encodePcm16ToMuLaw, pcm16BytesToSamples } from "../packages/core/src/audio/index.js";
import { VoiceAgentSession, type PipelineBus, type Reasoner, type VoicePlugin } from "../packages/core/src/index.js";
import { ToneListener, ToneStt, ToneTts, speakTones } from "../packages/core/src/testing.js";
import { createTwilioMediaStreamServer } from "../packages/server-websocket/src/twilio.js";
import { SileroVADPlugin } from "../packages/silero-vad/src/index.js";
import { openTurnModel } from "../packages/turn-detector/src/index.js";

const DEFAULT_CALLS = [1, 10, 25, 50];
const DEFAULT_SECONDS = 12;

const LIMITS = {
  answeredCorrectly: 1,
  replyDelayP95Ms: 1000,
  lateFrameShare: 0.01,
  serverCpuPercent: 90,
  eventLoopDelayP99Ms: 50,
};

const SILENCE_THAT_ENDS_A_TURN_MS = 300;
const THINKING_MS = 300;

const PHONE_RATE_HZ = 8000;
const FRAME_MS = 20;
const FRAME_BYTES = (PHONE_RATE_HZ * FRAME_MS) / 1000;
const CALLER_JITTER_BUFFER_MS = 40;
const PAUSE_BEFORE_SPEAKING_MS = 400;
const ANSWER_TIMEOUT_MS = 15_000;
const CALLS_START_WITHIN_MS = 1000;
const CALLS_PER_CALLER_PROCESS = 50;
const EVENT_LOOP_RESOLUTION_MS = 10;
const MEMORY_SAMPLE_MS = 250;

interface Answer {
  readonly expected: string;
  readonly heard: string;
  readonly correct: boolean;
  readonly heardToTheEnd: boolean;
  readonly delayMs: number | null;
  readonly frames: number;
  readonly lateFrames: number;
  readonly longestGapMs: number;
  readonly missingWords: number;
  readonly wrongWords: number;
}

interface ServerLoad {
  readonly cpuPercent: number;
  readonly peakMemoryMb: number;
  readonly eventLoopDelayP99Ms: number;
  readonly longestStallMs: number;
}

interface ServerReady {
  readonly port: number;
  readonly idleMemoryMb: number;
  readonly toneCpuPercentPerCall: number;
}

type ServerCommand = "measure" | "report";

type CallerReport =
  | { readonly kind: "talking" }
  | { readonly kind: "time_up" }
  | { readonly kind: "finished"; readonly answers: readonly Answer[]; readonly eventLoopDelayP99Ms: number };

interface Step {
  readonly calls: number;
  readonly answers: readonly Answer[];
  readonly callerDelayP99Ms: number;
  readonly server: ServerLoad;
}

function replyTo(text: string): string {
  return `You said this. ${text}`;
}

const repeatingReasoner: Reasoner = {
  async *stream({ userText, signal }) {
    await sleep(THINKING_MS, undefined, { signal });
    const text = replyTo(userText);
    for (const word of text.match(/\s*\S+/g) ?? []) yield { type: "text-delta", text: word };
    yield { type: "finish", reason: "stop", text };
  },
};

class TurnModelListener implements VoicePlugin {
  private readonly model = openTurnModel();

  async initialize(bus: PipelineBus): Promise<void> {
    bus.on("vad.audio", ({ audio }) => {
      this.model.hear(pcm16BytesToSamples(audio));
    });
  }

  async close(): Promise<void> {
    this.model.close();
  }
}

function createSession(withModels: boolean): VoiceAgentSession {
  const session = new VoiceAgentSession({
    plugins: { stt: { endpointing: SILENCE_THAT_ENDS_A_TURN_MS } },
    endpointingOwner: "provider_stt",
  });
  session.registerPlugin("stt", new ToneStt());
  session.registerPlugin("bridge", new ReasoningBridge(repeatingReasoner));
  session.registerPlugin("tts", new ToneTts());
  if (withModels) {
    session.registerPlugin("vad", new SileroVADPlugin());
    session.registerPlugin("turn_model", new TurnModelListener());
  }
  return session;
}

function cpuMs(since?: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(since);
  return (user + system) / 1000;
}

function measureToneCpuPercent(): number {
  const text = "How much work are these tones for this machine. ".repeat(40);
  const warmUpRounds = 3;
  let percent = 0;
  for (let round = 0; round <= warmUpRounds; round += 1) {
    const before = process.cpuUsage();
    const pcm = speakTones(text, 16_000);
    const listener = new ToneListener(16_000);
    for (let start = 0; start < pcm.length; start += 320) listener.push(pcm.subarray(start, start + 320));
    percent = (100 * cpuMs(before)) / (pcm.length / 16);
  }
  return percent;
}

function memoryMb(): number {
  return process.memoryUsage.rss() / 2 ** 20;
}

function eventLoopDelayP99Ms(loop: ReturnType<typeof monitorEventLoopDelay>): number {
  return Math.max(0, loop.percentile(99) / 1e6 - EVENT_LOOP_RESOLUTION_MS);
}

function report(message: ServerReady | ServerLoad | CallerReport): void {
  process.send?.(message);
}

async function runServer(withModels: boolean): Promise<void> {
  const server = await createTwilioMediaStreamServer({
    host: "127.0.0.1",
    port: 0,
    createSession: () => createSession(withModels),
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");

  const toneCpuPercentPerCall = measureToneCpuPercent();
  const loop = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS });
  let startedAt = 0;
  let cpuAtStart = process.cpuUsage();
  let peakMemoryMb = 0;
  let memorySampler: ReturnType<typeof setInterval> | undefined;

  process.on("message", (command: ServerCommand) => {
    if (command === "measure") {
      startedAt = performance.now();
      cpuAtStart = process.cpuUsage();
      peakMemoryMb = memoryMb();
      memorySampler = setInterval(() => (peakMemoryMb = Math.max(peakMemoryMb, memoryMb())), MEMORY_SAMPLE_MS);
      loop.reset();
      loop.enable();
      return;
    }
    loop.disable();
    clearInterval(memorySampler);
    report({
      cpuPercent: (100 * cpuMs(cpuAtStart)) / (performance.now() - startedAt),
      peakMemoryMb,
      eventLoopDelayP99Ms: eventLoopDelayP99Ms(loop),
      longestStallMs: loop.max / 1e6,
    });
  });
  report({ port: address.port, idleMemoryMb: memoryMb(), toneCpuPercentPerCall });
}

function wordsOf(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

function absentFrom(words: readonly string[], others: readonly string[]): number {
  return words.filter((word) => !others.includes(word)).length;
}

class PhoneCall {
  private readonly streamSid: string;
  private readonly silence = Buffer.alloc(FRAME_BYTES, 0xff).toString("base64");
  private speech: string[] = [];
  private framesSent = 0;
  private nextFrameAt = 0;
  private lastSpokenAt = 0;
  private firstReplyAt: number | null = null;
  private playsUntil = 0;
  private frames = 0;
  private lateFrames = 0;
  private longestGapMs = 0;
  private listener = new ToneListener(PHONE_RATE_HZ);
  private heard = "";
  private onReplyPlayed: () => void = () => undefined;

  private constructor(
    private readonly name: string,
    private readonly socket: WebSocket,
  ) {
    this.streamSid = `MZ${name}`;
    socket.addEventListener("message", ({ data }) => this.receive(String(data)));
  }

  static async dial(url: string, name: string): Promise<PhoneCall> {
    const socket = new WebSocket(url);
    await once(socket, "open");
    const call = new PhoneCall(name, socket);
    const { streamSid } = call;
    call.send({ event: "connected", protocol: "Call", version: "1.0.0" });
    call.send({
      event: "start",
      streamSid,
      start: {
        streamSid,
        callSid: `CA${name}`,
        mediaFormat: { encoding: "audio/x-mulaw", sampleRate: PHONE_RATE_HZ, channels: 1 },
      },
    });
    call.nextFrameAt = performance.now();
    call.sendFrame();
    return call;
  }

  async askUntil(deadline: number): Promise<Answer[]> {
    const answers: Answer[] = [];
    do {
      await sleep(PAUSE_BEFORE_SPEAKING_MS);
      answers.push(await this.ask(`Move order ${this.name}-${answers.length + 1} to Friday`));
    } while (performance.now() < deadline);
    return answers;
  }

  hangUp(): void {
    this.send({ event: "stop", streamSid: this.streamSid });
    this.socket.close();
  }

  private async ask(question: string): Promise<Answer> {
    this.firstReplyAt = null;
    this.frames = 0;
    this.lateFrames = 0;
    this.longestGapMs = 0;
    this.listener = new ToneListener(PHONE_RATE_HZ);
    this.heard = "";
    const played = new Promise<void>((resolve) => (this.onReplyPlayed = resolve));
    this.speech = this.framesOf(question);

    const timeout = new AbortController();
    const heardToTheEnd = await Promise.race([
      played.then(() => true),
      sleep(ANSWER_TIMEOUT_MS, false, { signal: timeout.signal }).catch(() => false),
    ]);
    timeout.abort();

    const expected = wordsOf(replyTo(question));
    const heard = wordsOf(this.heard);
    return {
      expected: expected.join(" "),
      heard: heard.join(" "),
      correct: heard.join(" ") === expected.join(" "),
      heardToTheEnd,
      delayMs: this.firstReplyAt === null ? null : this.firstReplyAt - this.lastSpokenAt,
      frames: this.frames,
      lateFrames: this.lateFrames,
      longestGapMs: this.longestGapMs,
      missingWords: absentFrom(expected, heard),
      wrongWords: absentFrom(heard, expected),
    };
  }

  private framesOf(text: string): string[] {
    const mulaw = Buffer.from(encodePcm16ToMuLaw(speakTones(text, PHONE_RATE_HZ)));
    return Array.from({ length: mulaw.length / FRAME_BYTES }, (_, index) =>
      mulaw.subarray(index * FRAME_BYTES, (index + 1) * FRAME_BYTES).toString("base64"),
    );
  }

  private sendFrame(): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    const spoken = this.speech.shift();
    this.framesSent += 1;
    this.send({
      event: "media",
      streamSid: this.streamSid,
      media: {
        track: "inbound",
        chunk: String(this.framesSent),
        timestamp: String((this.framesSent - 1) * FRAME_MS),
        payload: spoken ?? this.silence,
      },
    });
    if (spoken !== undefined) this.lastSpokenAt = performance.now();
    this.nextFrameAt += FRAME_MS;
    setTimeout(() => this.sendFrame(), Math.max(0, this.nextFrameAt - performance.now()));
  }

  private receive(data: string): void {
    const message: { event: string; media?: { payload: string }; mark?: { name: string } } = JSON.parse(data);
    const now = performance.now();
    if (message.media) this.playFrame(Buffer.from(message.media.payload, "base64"), now);
    if (message.mark) {
      const { name } = message.mark;
      setTimeout(() => this.confirmPlayed(name), Math.max(0, this.playsUntil - now));
    }
  }

  private playFrame(mulaw: Buffer, now: number): void {
    if (this.firstReplyAt === null) {
      this.firstReplyAt = now;
      this.playsUntil = now + CALLER_JITTER_BUFFER_MS;
    } else if (now > this.playsUntil) {
      this.lateFrames += 1;
      this.longestGapMs = Math.max(this.longestGapMs, now - this.playsUntil);
      this.playsUntil = now;
    }
    this.playsUntil += (mulaw.length / PHONE_RATE_HZ) * 1000;
    this.frames += 1;
    this.heard += this.listener.push(decodeMuLawToPcm16(mulaw));
  }

  private confirmPlayed(name: string): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.send({ event: "mark", streamSid: this.streamSid, mark: { name } });
    if (name.endsWith(":end")) this.onReplyPlayed();
  }

  private send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }
}

async function runCallers(url: string, firstCaller: number, calls: number, seconds: number): Promise<void> {
  const loop = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS });
  const phones = await Promise.all(
    Array.from({ length: calls }, async (_, index) => {
      await sleep((CALLS_START_WITHIN_MS * index) / calls);
      return PhoneCall.dial(url, String(firstCaller + index));
    }),
  );
  report({ kind: "talking" });
  loop.enable();
  const deadline = performance.now() + seconds * 1000;
  const timeUp = sleep(seconds * 1000).then(() => report({ kind: "time_up" }));
  const answers = await Promise.all(
    phones.map(async (phone, index) => {
      await sleep((CALLS_START_WITHIN_MS * index) / calls);
      const answered = await phone.askUntil(deadline);
      phone.hangUp();
      return answered;
    }),
  );
  await timeUp;
  loop.disable();
  report({ kind: "finished", answers: answers.flat(), eventLoopDelayP99Ms: eventLoopDelayP99Ms(loop) });
  process.disconnect();
}

class LoadTestProcess {
  private readonly child: ChildProcess;
  private readonly messages: ReturnType<typeof on>;

  constructor(role: "server" | "callers", ...args: Array<string | number>) {
    this.child = fork(process.argv[1]!, [`--${role}`, ...args.map(String)], {
      env: { ...process.env, NODE_ENV: "production" },
    });
    this.messages = on(this.child, "message", { close: ["exit"] });
  }

  send(command: ServerCommand): void {
    this.child.send(command);
  }

  async next<T extends ServerReady | ServerLoad | CallerReport>(): Promise<T> {
    const { done, value } = await this.messages.next();
    if (done) throw new Error("A load test process stopped before it reported");
    return value[0];
  }

  stop(): void {
    this.child.kill();
  }
}

async function runStep(server: LoadTestProcess, port: number, calls: number, seconds: number): Promise<Step> {
  const callers = Array.from({ length: Math.ceil(calls / CALLS_PER_CALLER_PROCESS) }, (_, index) => {
    const before = index * CALLS_PER_CALLER_PROCESS;
    const share = Math.min(CALLS_PER_CALLER_PROCESS, calls - before);
    return new LoadTestProcess("callers", `ws://127.0.0.1:${port}/twilio`, 1001 + before, share, seconds);
  });
  const next = (): Promise<CallerReport[]> => Promise.all(callers.map((process) => process.next<CallerReport>()));

  await next();
  server.send("measure");
  await next();
  const load = server.next<ServerLoad>();
  const finished = next();
  server.send("report");
  const results = (await finished).filter((result) => result.kind === "finished");
  return {
    calls,
    answers: results.flatMap(({ answers }) => answers),
    callerDelayP99Ms: Math.max(...results.map(({ eventLoopDelayP99Ms }) => eventLoopDelayP99Ms)),
    server: await load,
  };
}

function percentile(values: readonly number[], percent: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1)] ?? Number.POSITIVE_INFINITY;
}

function sumOf(answers: readonly Answer[], field: "frames" | "lateFrames" | "missingWords" | "wrongWords"): number {
  return answers.reduce((sum, answer) => sum + answer[field], 0);
}

function delaysOf(answers: readonly Answer[]): number[] {
  return answers.map(({ delayMs }) => delayMs ?? Number.POSITIVE_INFINITY);
}

function lateShare(answers: readonly Answer[]): number {
  return sumOf(answers, "lateFrames") / Math.max(1, sumOf(answers, "frames"));
}

function brokenLimits({ answers, server }: Step): string[] {
  const correct = answers.filter((answer) => answer.correct).length / answers.length;
  const checks: Array<readonly [boolean, string]> = [
    [correct >= LIMITS.answeredCorrectly, "not every question was answered correctly"],
    [percentile(delaysOf(answers), 95) <= LIMITS.replyDelayP95Ms, `the reply delay passed ${LIMITS.replyDelayP95Ms} ms`],
    [lateShare(answers) <= LIMITS.lateFrameShare, `more than ${100 * LIMITS.lateFrameShare}% of the reply audio was late`],
    [server.cpuPercent <= LIMITS.serverCpuPercent, `the server used more than ${LIMITS.serverCpuPercent}% of one core`],
    [
      server.eventLoopDelayP99Ms <= LIMITS.eventLoopDelayP99Ms,
      `the event loop delay passed ${LIMITS.eventLoopDelayP99Ms} ms`,
    ],
  ];
  return checks.filter(([held]) => !held).map(([, problem]) => problem);
}

function delayText(delayMs: number): string {
  return Number.isFinite(delayMs) ? `${delayMs.toFixed(0)} ms` : "no reply";
}

const COLUMNS: ReadonlyArray<readonly [string, (step: Step, tonePercentPerCall: number) => string]> = [
  ["calls", ({ calls }) => String(calls)],
  ["correct", ({ answers }) => `${answers.filter(({ correct }) => correct).length}/${answers.length}`],
  ["words missing/wrong", ({ answers }) => `${sumOf(answers, "missingWords")}/${sumOf(answers, "wrongWords")}`],
  ["delay median", ({ answers }) => delayText(percentile(delaysOf(answers), 50))],
  ["delay 95%", ({ answers }) => delayText(percentile(delaysOf(answers), 95))],
  ["late frames", ({ answers }) => `${(100 * lateShare(answers)).toFixed(2)}%`],
  ["longest gap", ({ answers }) => `${Math.max(...answers.map(({ longestGapMs }) => longestGapMs)).toFixed(0)} ms`],
  ["server CPU", ({ server }) => `${server.cpuPercent.toFixed(1)}%`],
  ["of it tones", ({ calls }, tonePercentPerCall) => `<${(calls * tonePercentPerCall).toFixed(1)}%`],
  ["memory", ({ server }) => `${server.peakMemoryMb.toFixed(0)} MB`],
  ["loop delay 99%", ({ server }) => `${server.eventLoopDelayP99Ms.toFixed(1)} ms`],
  ["longest stall", ({ server }) => `${server.longestStallMs.toFixed(0)} ms`],
  ["callers' loop", ({ callerDelayP99Ms }) => `${callerDelayP99Ms.toFixed(1)} ms`],
];

function tableRow(cells: readonly string[]): string {
  return cells.map((cell, index) => cell.padStart(COLUMNS[index]![0].length + 2)).join("");
}

function conclusion(steps: readonly Step[]): string {
  const broken = steps.map(brokenLimits);
  const firstBroken = broken.findIndex((problems) => problems.length > 0);
  if (firstBroken === -1) {
    return `This machine carried ${steps.at(-1)!.calls} calls at once and no limit broke, so its real limit is higher.`;
  }
  const why = `at ${steps[firstBroken]!.calls}, ${broken[firstBroken]!.join(" and ")}`;
  if (firstBroken === 0) return `This machine did not carry the smallest number of calls tried: ${why}.`;
  return `This machine carried ${steps[firstBroken - 1]!.calls} calls at once; ${why}.`;
}

function option(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

function positiveInteger(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new Error(`Expected a whole number above zero, got ${value}`);
  return number;
}

async function main(): Promise<void> {
  const callCounts = option("--calls")?.split(",").map(positiveInteger) ?? DEFAULT_CALLS;
  const seconds = positiveInteger(option("--seconds") ?? String(DEFAULT_SECONDS));
  const withModels = !process.argv.includes("--no-models");

  const server = new LoadTestProcess("server", withModels ? "with-models" : "without-models");
  const { port, idleMemoryMb, toneCpuPercentPerCall } = await server.next<ServerReady>();

  console.log(`Syrinx load test: ${seconds} s for each number of calls, one server process, callers in their own process`);
  console.log(
    `Node ${process.version}, ${os.cpus()[0]?.model ?? "unknown CPU"}, ${os.cpus().length} cores, load average ${os.loadavg()[0]!.toFixed(1)} before the test`,
  );
  console.log(
    withModels
      ? "Silero VAD and the turn model run on all caller audio for their cost. They do not take tones for speech, so ToneStt ends each turn."
      : "Silero VAD and the turn model are off. ToneStt ends each turn.",
  );
  console.log(
    `Every reply delay includes about ${SILENCE_THAT_ENDS_A_TURN_MS} ms of silence that ends the turn and ${THINKING_MS} ms of scripted thinking.`,
  );
  console.log(`The server uses ${idleMemoryMb.toFixed(0)} MB before the first call.\n`);
  console.log(tableRow(COLUMNS.map(([title]) => title)));

  const steps: Step[] = [];
  for (const calls of callCounts) {
    const step = await runStep(server, port, calls, seconds);
    steps.push(step);
    console.log(tableRow(COLUMNS.map(([, cell]) => cell(step, toneCpuPercentPerCall))));
    const mistake = step.answers.find(({ correct }) => !correct);
    if (mistake) {
      const when = mistake.heardToTheEnd ? "by the end of the reply" : `after ${ANSWER_TIMEOUT_MS / 1000} s`;
      console.log(`\nA caller expected "${mistake.expected}" and had heard "${mistake.heard}" ${when}.`);
    }
    if (brokenLimits(step).length > 0) break;
  }
  server.stop();
  console.log(`\n${conclusion(steps)}`);
  if (brokenLimits(steps[0]!).length > 0) process.exitCode = 1;
}

function start(): Promise<void> {
  const [role, ...args] = process.argv.slice(2);
  if (role === "--server") return runServer(args[0] === "with-models");
  if (role === "--callers") return runCallers(args[0]!, Number(args[1]), Number(args[2]), Number(args[3]));
  return main();
}

start().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

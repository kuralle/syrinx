import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderCircuitBreaker, type CircuitState } from "./circuit-breaker.js";
import type { FailoverCandidate } from "./failover-candidate.js";
import {
  DuplexFailoverPool,
  SttFailoverPool,
  TtsFailoverPool,
  type SttFailoverPoolOptions,
  type TtsFailoverPoolOptions,
} from "./failover-pool.js";
import * as make from "./packet-factories.js";
import { ErrorCategory, type AudioFormat, type VoiceErrorPacket, type VoicePacket } from "./packets.js";
import { PipelineBusImpl, Route, type PipelineBus } from "./pipeline-bus.js";
import type { PluginConfig, SttReconfigurePartial, VoicePlugin } from "./plugin-contract.js";
import type { Scheduler } from "./scheduler.js";
import { VoiceAgentSession } from "./voice-agent-session.js";
import { pushPacket } from "./testing.js";
import { settle } from "./test-helpers.js";

class FakeScheduler implements Scheduler {
  private nowMs = 0;
  private readonly tasks = new Map<string, { readonly atMs: number; readonly run: () => void }>();

  schedule(key: string, delayMs: number, run: () => void): void {
    this.tasks.set(key, { atMs: this.nowMs + delayMs, run });
  }

  cancel(key: string): void {
    this.tasks.delete(key);
  }

  advance(ms: number): void {
    this.nowMs += ms;
    for (const [key, task] of [...this.tasks]) {
      if (task.atMs > this.nowMs) continue;
      this.tasks.delete(key);
      task.run();
    }
  }
}

type Packet = VoicePacket & Record<string, unknown>;

class FakeProvider implements VoicePlugin {
  readonly received: Packet[] = [];
  config: PluginConfig = {};
  closed = false;
  bus!: PipelineBus;
  pace: (() => Promise<void>) | null = null;
  audioCapabilities: VoicePlugin["audioCapabilities"];
  endpointingCapability: VoicePlugin["endpointingCapability"];
  sttReconfigure: VoicePlugin["sttReconfigure"];

  constructor(
    private readonly kinds: readonly string[],
    private readonly failOpen?: Error,
    private readonly answer?: (packet: Packet, provider: FakeProvider) => void,
  ) {}

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    if (this.failOpen) throw this.failOpen;
    this.bus = bus;
    this.config = config;
    for (const kind of this.kinds) {
      bus.on(
        kind,
        (packet) => {
          this.received.push(packet as Packet);
          this.answer?.(packet as Packet, this);
          return this.pace?.() ?? undefined;
        },
        { serial: true },
      );
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  fail(kind: string, contextId: string, category = ErrorCategory.NetworkTimeout, isRecoverable = false): Promise<void> {
    this.bus.push(Route.Critical, {
      kind,
      contextId,
      timestampMs: 0,
      component: kind.split(".")[0],
      category,
      cause: new Error(`${category} from provider`),
      isRecoverable,
    } as VoiceErrorPacket);
    return settle();
  }

  audio(contextId: string, samples = 160): void {
    pushPacket(this.bus, "tts.audio", contextId, { audio: new Uint8Array(samples * 2), sampleRateHz: 16_000 }, 0);
  }

  end(contextId: string): void {
    pushPacket(this.bus, "tts.end", contextId, {}, 0);
  }

  result(contextId: string, text: string, isTurnFinal = false): void {
    pushPacket(this.bus, "stt.result", contextId, { text, confidence: 1, isTurnFinal }, 0);
  }
}

const candidate = (id: string, plugin: FakeProvider | (() => FakeProvider), config?: PluginConfig): FailoverCandidate => ({
  id,
  provider: id,
  model: "m",
  createPlugin: typeof plugin === "function" ? plugin : () => plugin,
  ...(config ? { config } : {}),
});

const running: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
});

async function open(pool: VoicePlugin, config: PluginConfig = {}) {
  const seen: Packet[] = [];
  const bus = new PipelineBusImpl({ onPacket: (_route, packet) => seen.push(packet as Packet) });
  const loop = bus.start();
  await pool.initialize(bus, config);
  running.push(async () => {
    await pool.close();
    bus.stop();
    await loop;
  });
  return {
    bus,
    of: (kind: string) => seen.filter((packet) => packet.kind === kind),
    switches: (slot: string) =>
      seen.filter((packet) => packet["name"] === `failover.${slot}.switched`).map((packet) => packet["value"]),
    hear: (contextId: string, ...frames: number[]) => {
      for (const frame of frames) bus.push(Route.Media, make.sttAudio(contextId, frame, new Uint8Array([frame, 0])));
    },
    say: (contextId: string, text: string) => bus.push(Route.Main, make.ttsText(contextId, 0, text)),
    done: (contextId: string) => bus.push(Route.Main, make.ttsDone(contextId, 0, "")),
    interrupt: (contextId: string) => bus.push(Route.Critical, make.interruptTts(contextId, 0)),
  };
}

type PoolOptions = SttFailoverPoolOptions & TtsFailoverPoolOptions;

function pairOpener<Pool extends VoicePlugin>(Pool: new (options: PoolOptions) => Pool, create: () => FakeProvider) {
  return async (options: Omit<PoolOptions, "candidates"> = {}) => {
    const [primary, backup] = [create(), create()];
    const candidates = [candidate("a", primary), candidate("b", backup)];
    const pool = new Pool({ ...options, candidates });
    return { primary, backup, pool, call: await open(pool) };
  };
}

const frameIds = (provider: FakeProvider): unknown[] =>
  provider.received.map((packet) => (packet.kind === "stt.audio" ? (packet["audio"] as Uint8Array)[0] : packet.kind));
const texts = (packets: Packet[]): unknown[] => packets.map((packet) => packet["text"]);
const contexts = (packets: Packet[]): string[] => packets.map((packet) => packet.contextId);
const spoken = (provider: FakeProvider): unknown[] =>
  provider.received.map((packet) => (packet.kind === "tts.text" ? packet["text"] : packet.kind));

describe("ProviderCircuitBreaker", () => {
  const key = { provider: "acme", model: "ears", region: "eu" };

  it("opens at the threshold, half-opens after the cooldown and closes on success", () => {
    const scheduler = new FakeScheduler();
    const changes: Array<[string, CircuitState]> = [];
    const breaker = new ProviderCircuitBreaker({
      scheduler,
      cooldownMs: 1_000,
      onStateChange: (id, state) => changes.push([id, state]),
    });
    breaker.recordFailure(key, ErrorCategory.NetworkTimeout);
    expect(breaker.isAvailable(key)).toBe(true);
    breaker.recordFailure(key, ErrorCategory.RateLimit);
    expect(breaker.isAvailable(key)).toBe(false);
    scheduler.advance(999);
    expect(breaker.isAvailable(key)).toBe(false);
    scheduler.advance(1);
    expect(breaker.isAvailable(key)).toBe(true);
    breaker.recordSuccess(key);
    expect(changes).toEqual([
      ["acme/ears@eu", "open"],
      ["acme/ears@eu", "half_open"],
      ["acme/ears@eu", "closed"],
    ]);
  });

  it("reopens on the first failure while half open", () => {
    let now = 0;
    const breaker = new ProviderCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 3 });
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(key, ErrorCategory.InternalFault);
    now = 100;
    expect(breaker.isAvailable(key)).toBe(true);
    breaker.recordFailure(key, ErrorCategory.NetworkTimeout);
    expect(breaker.isAvailable(key)).toBe(false);
  });

  it("only counts consecutive failures", () => {
    const breaker = new ProviderCircuitBreaker();
    breaker.recordFailure(key, ErrorCategory.NetworkTimeout);
    breaker.recordSuccess(key);
    breaker.recordFailure(key, ErrorCategory.NetworkTimeout);
    expect(breaker.isAvailable(key)).toBe(true);
  });

  it("ignores invalid input", () => {
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 1 });
    breaker.recordFailure(key, ErrorCategory.InvalidInput);
    expect(breaker.isAvailable(key)).toBe(true);
  });

  it.each([ErrorCategory.Authentication, ErrorCategory.ResourceExhausted])("trips at once on %s", (category) => {
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 10 });
    breaker.recordFailure(key, category);
    expect(breaker.isAvailable(key)).toBe(false);
    expect(breaker.isAvailable({ ...key, region: "us" })).toBe(true);
  });
});

describe("SttFailoverPool", () => {
  const ears = (failOpen?: Error): FakeProvider => new FakeProvider(["stt.audio", "stt.finalize"], failOpen);
  const openStt = pairOpener(SttFailoverPool, ears);

  it("replays the turn to the backup in order and hides the failure", async () => {
    const { primary, backup, call } = await openStt();
    call.hear("t1", 1, 2, 3);
    call.bus.push(Route.Main, make.finalizeStt("t1", 0));
    primary.fail("stt.error", "t1");
    call.hear("t1", 4);
    await settle();
    call.hear("t1", 5);

    expect(frameIds(primary)).toEqual([1, 2, 3, "stt.finalize"]);
    expect(frameIds(backup)).toEqual([1, 2, 3, "stt.finalize", 4, 5]);
    expect(primary.closed).toBe(true);
    backup.result("t1", "hello there", true);
    expect(texts(call.of("stt.result"))).toEqual(["hello there"]);
    expect(call.of("stt.error")).toEqual([]);
    expect(call.switches("stt")).toEqual(["a->b"]);
  });

  it("keeps the replayed bytes intact when the caller reuses its buffer", async () => {
    const { primary, backup, call } = await openStt();
    const shared = new Uint8Array([1, 0]);
    call.bus.push(Route.Media, make.sttAudio("t1", 0, shared));
    shared[0] = 9;
    await primary.fail("stt.error", "t1");
    expect(frameIds(backup)).toEqual([1]);
  });

  it("replays only the turn in progress", async () => {
    const { primary, backup, call } = await openStt();
    call.hear("t1", 1, 2);
    primary.result("t1", "done", true);
    call.hear("t2", 3);
    pushPacket(call.bus, "turn.change", "t2", { previousContextId: "t1", reason: "x" }, 0);
    await settle();
    await primary.fail("stt.error", "t2");
    expect(frameIds(backup)).toEqual([3]);
  });

  it("bounds the replay and reports what it lost", async () => {
    const { primary, backup, call } = await openStt({ replayBufferFrames: 2 });
    call.hear("t1", 1, 2, 3, 4, 5);
    await primary.fail("stt.error", "t1");
    expect(frameIds(backup)).toEqual([4, 5]);
    expect(call.of("metric.conversation").map(({ name, value }) => [name, value])).toContainEqual([
      "failover.stt.replay_truncated_frames",
      "3",
    ]);
  });

  it("does not repeat words the failed provider already delivered", async () => {
    const { primary, backup, call } = await openStt();
    call.hear("t1", 1, 2);
    primary.result("t1", "Book a table for two,");
    await primary.fail("stt.error", "t1");
    backup.result("t1", "a table");
    backup.result("t1", "for two tomorrow night");
    backup.bus.push(Route.Main, make.eosTurnComplete("t1", 0, "a table for two tomorrow night", []));

    expect(texts(call.of("stt.result"))).toEqual(["Book a table for two,", "tomorrow night"]);
    expect(texts(call.of("eos.turn_complete"))).toEqual(["Book a table for two, tomorrow night"]);
  });

  it("surfaces the error once every candidate is down, then recovers on the next turn", async () => {
    let now = 0;
    const revived = ears();
    const primaries = [ears(), revived];
    const breaker = new ProviderCircuitBreaker({ now: () => now, cooldownMs: 1_000, failureThreshold: 1 });
    const down = candidate("b", () => ears(new Error("ECONNREFUSED")));
    const first = primaries[0]!;
    const call = await open(
      new SttFailoverPool({ candidates: [candidate("a", () => primaries.shift()!), down], breaker }),
    );
    call.hear("t1", 1);
    await first.fail("stt.error", "t1");
    expect(call.of("stt.error")).toHaveLength(1);
    expect(call.of("stt.error")[0]).toMatchObject({ contextId: "t1", category: "network_timeout" });

    now = 1_000;
    call.hear("t2", 2);
    await settle();
    revived.result("t2", "back", true);
    expect(texts(call.of("stt.result"))).toEqual(["back"]);
  });

  it("forwards invalid input without changing provider", async () => {
    const { primary, backup, call } = await openStt();
    await primary.fail("stt.error", "t1", ErrorCategory.InvalidInput);
    expect(call.of("stt.error")).toHaveLength(1);
    expect(primary.closed).toBe(false);
  });

  it("starts on the backup when the primary cannot open, and fails when none can", async () => {
    const backup = ears();
    const call = await open(
      new SttFailoverPool({ candidates: [candidate("a", ears(new Error("401 unauthorized"))), candidate("b", backup)] }),
    );
    call.hear("t1", 1);
    expect(frameIds(backup)).toEqual([1]);

    await expect(
      open(new SttFailoverPool({ candidates: [candidate("a", ears(new Error("nope")))] })),
    ).rejects.toThrow("nope");
  });

  it("opens again after every candidate was blocked, as a session does when it starts the pool again", async () => {
    let isDown = false;
    const provider = () => new FakeProvider(["stt.audio"], isDown ? new Error("Unexpected server response: 503") : undefined);
    const pool = new SttFailoverPool({ candidates: [candidate("a", provider), candidate("b", provider)] });
    await open(pool);
    await pool.close();
    isDown = true;
    for (let attempt = 0; attempt < 3; attempt += 1) await expect(open(pool)).rejects.toThrow("503");
    isDown = false;
    await expect(open(pool)).resolves.toBeDefined();
  });

  it("converts companded audio for a backup that only takes PCM", async () => {
    const mulaw: AudioFormat = { encoding: "mulaw", sampleRateHz: 8_000, channels: 1 };
    const pcm: AudioFormat = { encoding: "pcm_s16le", sampleRateHz: 16_000, channels: 1 };
    const [primary, backup] = [ears(), ears()];
    primary.audioCapabilities = { supportedInputFormats: [mulaw] };
    backup.audioCapabilities = { supportedInputFormats: [pcm] };
    const pool = new SttFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] });
    const call = await open(pool);
    expect(pool.audioCapabilities?.supportedInputFormats).toEqual([mulaw]);
    call.bus.push(Route.Media, make.sttAudio("t1", 0, new Uint8Array(160).fill(0xff), "mulaw"));
    await primary.fail("stt.error", "t1");
    expect(pool.audioCapabilities?.supportedInputFormats).toEqual([pcm]);
    expect(backup.received[0]!["encoding"] ?? "pcm_s16le").toBe("pcm_s16le");
    expect((backup.received[0]!["audio"] as Uint8Array).byteLength).toBeGreaterThan(400);
  });

  it("carries runtime tuning and the endpointing opt-out over to the backup", async () => {
    const tuned: SttReconfigurePartial[] = [];
    const providers = ["a", "b"].map((id) => {
      const provider = ears();
      provider.endpointingCapability = { owner: "provider_stt", disableConfig: { [`${id}_eos`]: false } };
      provider.sttReconfigure = { reconfigure: (partial) => tuned.push(partial) };
      return provider;
    });
    const pool = new SttFailoverPool({
      candidates: [
        candidate("a", providers[0]!, { api_key: "ka", a_eos: true }),
        candidate("b", providers[1]!, { api_key: "kb", b_eos: true }),
      ],
    });
    const call = await open(pool, { ...pool.endpointingCapability?.disableConfig });
    pool.sttReconfigure!.reconfigure({ keyterms: ["Syrinx"] });
    await providers[0]!.fail("stt.error", "t1");
    expect(call.switches("stt")).toEqual(["a->b"]);
    expect(providers[0]!.config).toMatchObject({ api_key: "ka", a_eos: false });
    expect(providers[1]!.config).toMatchObject({ api_key: "kb", b_eos: false });
    expect(tuned).toEqual([{ keyterms: ["Syrinx"] }, { keyterms: ["Syrinx"] }]);
  });

  it("keeps a live session open through a fatal provider error", async () => {
    const [primary, backup] = [ears(), ears()];
    const session = new VoiceAgentSession({ plugins: {} });
    session.registerPlugin("stt", new SttFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    const heard: string[] = [];
    session.on("user_input_final", ({ text }) => heard.push(text));
    await session.start();
    try {
      primary.fail("stt.error", "t1", ErrorCategory.Authentication);
      await settle();
      backup.result("t1", "still here", true);
      await settle();
      expect(heard).toEqual(["still here"]);
    } finally {
      await session.close();
    }
  });
});

describe("TtsFailoverPool", () => {
  const voice = (failOpen?: Error): FakeProvider => new FakeProvider(["tts.text", "tts.done"], failOpen);
  const openTts = pairOpener(TtsFailoverPool, voice);

  it("speaks the whole utterance on the backup when the primary fails before audio", async () => {
    const { primary, backup, call } = await openTts();
    call.say("t1", "Hello ");
    call.say("t1", "world.");
    await settle();
    primary.fail("tts.error", "t1");
    call.done("t1");
    await settle();
    expect(spoken(backup)).toEqual(["Hello ", "world.", "tts.done"]);
    backup.audio("t1");
    backup.end("t1");
    expect(call.of("tts.audio")).toHaveLength(1);
    expect(call.of("tts.end")).toHaveLength(1);
    expect(call.of("tts.error")).toEqual([]);
    expect(call.switches("tts")).toEqual(["a->b"]);
  });

  it("fails over when the first byte is late, and not when it is on time", async () => {
    const scheduler = new FakeScheduler();
    const { primary, backup, call } = await openTts({ firstByteTimeoutMs: 400, scheduler });
    call.say("t1", "On time.");
    await settle();
    scheduler.advance(399);
    primary.audio("t1");
    scheduler.advance(400);
    primary.end("t1");
    call.say("t2", "Late.");
    call.done("t2");
    await settle();
    expect(call.switches("tts")).toEqual([]);

    scheduler.advance(400);
    await settle();
    primary.audio("t2");
    expect(spoken(backup)).toEqual(["Late.", "tts.done"]);
    expect(contexts(call.of("tts.audio"))).toEqual(["t1"]);
    expect(call.of("tts.error")).toEqual([]);
  });

  it("gives a reply that ended without any audio to the backup", async () => {
    const { primary, backup, call } = await openTts();
    call.say("t1", "Hello.");
    call.done("t1");
    await settle();
    primary.end("t1");
    await settle();
    expect(spoken(backup)).toEqual(["Hello.", "tts.done"]);
    expect(call.of("tts.end")).toEqual([]);
    expect(call.of("tts.error")).toEqual([]);
  });

  it("does not wait for ever for a provider that takes the whole reply and says nothing", async () => {
    const scheduler = new FakeScheduler();
    const { backup, call } = await openTts({ scheduler });
    call.say("t1", "Hello.");
    await settle();
    scheduler.advance(10_000);
    await settle();
    expect(call.switches("tts")).toEqual([]);
    call.done("t1");
    await settle();
    scheduler.advance(3_000);
    await settle();
    expect(spoken(backup)).toEqual(["Hello.", "tts.done"]);
  });

  it("does not time out a turn the caller interrupted", async () => {
    const scheduler = new FakeScheduler();
    const { call } = await openTts({ firstByteTimeoutMs: 400, scheduler });
    call.say("t1", "Never mind.");
    await settle();
    call.interrupt("t1");
    await settle();
    scheduler.advance(1_000);
    await settle();
    expect(call.switches("tts")).toEqual([]);
  });

  it("never repeats a sentence already being heard, and gives the next turn to the backup", async () => {
    const { primary, backup, call } = await openTts();
    call.say("t1", "Partly heard.");
    await settle();
    primary.audio("t1");
    primary.fail("tts.error", "t1");
    call.say("t1", " Tail.");
    call.say("t2", "Next.");
    await settle();
    expect(spoken(backup)).toEqual(["Next."]);
    expect(call.of("tts.error")).toMatchObject([{ contextId: "t1", isRecoverable: true }]);
    expect(contexts(call.of("tts.end"))).toEqual(["t1"]);
  });

  it("asks the caller to repeat after a switch in mid-sentence, without restarting the healthy backup", async () => {
    const primary = new FakeProvider(["tts.text", "tts.done"]);
    const created: FakeProvider[] = [];
    const pool = new TtsFailoverPool({
      candidates: [
        candidate("a", primary),
        candidate("b", () => {
          const backup = new FakeProvider(["tts.text", "tts.done"], undefined, (packet, provider) => {
            if (packet.kind === "tts.text") provider.audio(packet.contextId);
            else provider.end(packet.contextId);
          });
          created.push(backup);
          return backup;
        }),
      ],
    });
    const session = new VoiceAgentSession({ plugins: { tts: {} }, errorFallbackText: "Please say that again." });
    session.registerPlugin("tts", pool);
    await session.start();
    running.push(() => session.close());
    pushPacket(session.bus, "llm.delta", "t1", { text: "Your parcel arrives on Friday." });
    await settle();
    primary.audio("t1");
    await settle();
    await primary.fail("tts.error", "t1");
    await vi.waitFor(() => expect(created.flatMap((backup) => texts(backup.received))).toContain("Please say that again."));
    expect(created.filter((backup) => backup.received.length > 0)).toHaveLength(1);
    expect(created.some((backup) => backup.closed)).toBe(false);
  });

  it("tries every candidate before the session gives the voice up", async () => {
    vi.useFakeTimers();
    try {
      const silent = () => new FakeProvider(["tts.text", "tts.done"]);
      const last = silent();
      const session = new VoiceAgentSession({ plugins: { tts: {} } });
      session.registerPlugin(
        "tts",
        new TtsFailoverPool({ candidates: [candidate("a", silent), candidate("b", silent), candidate("c", last)] }),
      );
      await session.start();
      pushPacket(session.bus, "llm.delta", "t1", { text: "It arrives on Friday." });
      pushPacket(session.bus, "llm.done", "t1", { text: "" });
      await vi.advanceTimersByTimeAsync(6_500);
      expect(spoken(last)).toEqual(["It arrives on Friday.", "tts.done"]);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces the error when no candidate is left", async () => {
    const { primary, backup, call } = await openTts();
    call.say("t1", "Hi.");
    await settle();
    await primary.fail("tts.error", "t1", ErrorCategory.Authentication);
    await backup.fail("tts.error", "t1", ErrorCategory.Authentication);
    expect(call.of("tts.error")).toMatchObject([{ contextId: "t1", category: "authentication", isRecoverable: false }]);
  });

  it("does not resume a reply the caller interrupted while the backup was catching up", async () => {
    let resume = (): void => undefined;
    const { primary, backup: slow, call } = await openTts();
    slow.pace = () => new Promise<void>((resolve) => (resume = resolve));
    call.say("t1", "One. ");
    call.say("t1", "Two.");
    await settle();
    await primary.fail("tts.error", "t1");
    call.interrupt("t1");
    await settle();
    resume();
    await settle();
    expect(spoken(slow)).toEqual(["One. "]);
  });

  it("moves on when the backup dies during the replay", async () => {
    const [primary, third] = [voice(), voice()];
    const flaky = new FakeProvider(["tts.text"], undefined, (_packet, provider) => provider.fail("tts.error", "t1"));
    const call = await open(
      new TtsFailoverPool({ candidates: [candidate("a", primary), candidate("b", flaky), candidate("c", third)] }),
    );
    call.say("t1", "One. ");
    call.say("t1", "Two.");
    await settle();
    await primary.fail("tts.error", "t1");
    expect(spoken(third)).toEqual(["One. ", "Two."]);
    expect(call.switches("tts")).toEqual(["a->b", "b->c"]);
  });
});

describe("DuplexFailoverPool", () => {
  const duplex = (failOpen?: Error): FakeProvider =>
    new FakeProvider(["user.audio_received", "user.text_received"], failOpen, (packet, provider) => {
      if (packet.kind !== "user.text_received") return;
      provider.audio(packet.contextId, 1_600);
      provider.end(packet.contextId);
    });
  const openDuplex = pairOpener(DuplexFailoverPool, duplex);
  const type = (bus: PipelineBus, contextId: string, text: string): void =>
    pushPacket(bus, "user.text_received", contextId, { text }, 0);

  it("opens on the backup when the primary cannot connect", async () => {
    const backup = duplex();
    const call = await open(
      new DuplexFailoverPool({ candidates: [candidate("a", duplex(new Error("503"))), candidate("b", backup)] }),
    );
    type(call.bus, "t1", "hi");
    await settle();
    expect(call.of("tts.audio")).toHaveLength(1);
  });

  it("answers the next turn on the backup after an idle failure, losing no input meanwhile", async () => {
    const { primary, backup, call } = await openDuplex();
    primary.fail("llm.error", "");
    pushPacket(call.bus, "user.audio_received", "t1", { audio: new Uint8Array([7, 0]) }, 0);
    await settle();
    type(call.bus, "t1", "hello?");
    await settle();
    expect(backup.received.map((packet) => packet.kind)).toEqual(["user.audio_received", "user.text_received"]);
    expect(call.of("tts.audio")).toHaveLength(1);
    expect(call.of("llm.error")).toEqual([]);
    expect(call.switches("duplex")).toEqual(["a->b"]);
  });

  it.each(["playout ends", "caller interrupts"])("lets audible speech finish before switching: %s", async (how) => {
    const scheduler = new FakeScheduler();
    const { primary, call } = await openDuplex({ scheduler });
    primary.audio("t1", 16_000);
    await primary.fail("llm.error", "t1");
    expect(call.switches("duplex")).toEqual([]);
    expect(call.of("llm.error")).toEqual([]);
    expect(contexts(call.of("tts.end"))).toEqual(["t1"]);

    if (how === "playout ends") scheduler.advance(1_000);
    else call.interrupt("t1");
    await settle();
    expect(call.switches("duplex")).toEqual(["a->b"]);
  });

  it("closes cleanly while waiting for playout", async () => {
    const { primary, pool, call } = await openDuplex({ scheduler: new FakeScheduler() });
    primary.audio("t1", 16_000);
    primary.fail("llm.error", "t1");
    await pool.close();
    expect(primary.closed).toBe(true);
    expect(call.switches("duplex")).toEqual([]);
  });
});

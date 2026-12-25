import { afterEach, describe, expect, it } from "vitest";
import { ProviderCircuitBreaker, type CircuitState } from "./circuit-breaker.js";
import type { FailoverCandidate } from "./failover-candidate.js";
import { DuplexFailoverPool, SttFailoverPool, TtsFailoverPool } from "./failover-pool.js";
import * as make from "./packet-factories.js";
import { ErrorCategory, type AudioFormat, type VoiceErrorPacket, type VoicePacket } from "./packets.js";
import { PipelineBusImpl, Route, type PipelineBus } from "./pipeline-bus.js";
import type { PluginConfig, SttReconfigurePartial, VoicePlugin } from "./plugin-contract.js";
import type { Scheduler } from "./scheduler.js";
import { VoiceAgentSession } from "./voice-agent-session.js";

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

  fail(kind: string, contextId: string, category = ErrorCategory.NetworkTimeout, isRecoverable = false): void {
    this.bus.push(Route.Critical, {
      kind,
      contextId,
      timestampMs: 0,
      component: kind.split(".")[0],
      category,
      cause: new Error(`${category} from provider`),
      isRecoverable,
    } as VoiceErrorPacket);
  }

  audio(contextId: string, samples = 160): void {
    this.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId,
      timestampMs: 0,
      audio: new Uint8Array(samples * 2),
      sampleRateHz: 16_000,
    });
  }

  end(contextId: string): void {
    this.bus.push(Route.Main, { kind: "tts.end", contextId, timestampMs: 0 });
  }

  result(contextId: string, text: string, isTurnFinal = false): void {
    this.bus.push(Route.Main, { kind: "stt.result", contextId, timestampMs: 0, text, confidence: 1, isTurnFinal });
  }
}

const candidate = (id: string, plugin: FakeProvider | (() => FakeProvider), config?: PluginConfig): FailoverCandidate => ({
  id,
  provider: id,
  model: "m",
  createPlugin: typeof plugin === "function" ? plugin : () => plugin,
  ...(config ? { config } : {}),
});

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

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
  };
}

const frameIds = (provider: FakeProvider): unknown[] =>
  provider.received.map((packet) => (packet.kind === "stt.audio" ? (packet["audio"] as Uint8Array)[0] : packet.kind));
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

  it("replays the turn to the backup in order and hides the failure", async () => {
    const [primary, backup] = [ears(), ears()];
    const call = await open(new SttFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    call.hear("t1", 1, 2, 3);
    call.bus.push(Route.Main, make.finalizeStt("t1", 0));
    primary.fail("stt.error", "t1");
    call.hear("t1", 4);
    await settled();
    call.hear("t1", 5);

    expect(frameIds(primary)).toEqual([1, 2, 3, "stt.finalize"]);
    expect(frameIds(backup)).toEqual([1, 2, 3, "stt.finalize", 4, 5]);
    expect(primary.closed).toBe(true);
    backup.result("t1", "hello there", true);
    expect(call.of("stt.result").map((packet) => packet["text"])).toEqual(["hello there"]);
    expect(call.of("stt.error")).toEqual([]);
    expect(call.switches("stt")).toEqual(["a->b"]);
  });

  it("keeps the replayed bytes intact when the caller reuses its buffer", async () => {
    const [primary, backup] = [ears(), ears()];
    const call = await open(new SttFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    const shared = new Uint8Array([1, 0]);
    call.bus.push(Route.Media, make.sttAudio("t1", 0, shared));
    shared[0] = 9;
    primary.fail("stt.error", "t1");
    await settled();
    expect(frameIds(backup)).toEqual([1]);
  });

  it("replays only the turn in progress", async () => {
    const [primary, backup] = [ears(), ears()];
    const call = await open(new SttFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    call.hear("t1", 1, 2);
    primary.result("t1", "done", true);
    call.hear("t2", 3);
    call.bus.push(Route.Main, { kind: "turn.change", contextId: "t2", previousContextId: "t1", reason: "x", timestampMs: 0 });
    await settled();
    primary.fail("stt.error", "t2");
    await settled();
    expect(frameIds(backup)).toEqual([3]);
  });

  it("bounds the replay and reports what it lost", async () => {
    const [primary, backup] = [ears(), ears()];
    const call = await open(
      new SttFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)], replayBufferFrames: 2 }),
    );
    call.hear("t1", 1, 2, 3, 4, 5);
    primary.fail("stt.error", "t1");
    await settled();
    expect(frameIds(backup)).toEqual([4, 5]);
    expect(call.of("metric.conversation").map(({ name, value }) => [name, value])).toContainEqual([
      "failover.stt.replay_truncated_frames",
      "3",
    ]);
  });

  it("does not repeat words the failed provider already delivered", async () => {
    const [primary, backup] = [ears(), ears()];
    const call = await open(new SttFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    call.hear("t1", 1, 2);
    primary.result("t1", "Book a table for two,");
    primary.fail("stt.error", "t1");
    await settled();
    backup.result("t1", "a table");
    backup.result("t1", "for two tomorrow night");
    backup.bus.push(Route.Main, make.eosTurnComplete("t1", 0, "a table for two tomorrow night", []));

    expect(call.of("stt.result").map((packet) => packet["text"])).toEqual(["Book a table for two,", "tomorrow night"]);
    expect(call.of("eos.turn_complete").map((packet) => packet["text"])).toEqual([
      "Book a table for two, tomorrow night",
    ]);
  });

  it("surfaces the error once every candidate is down, then recovers on the next turn", async () => {
    let now = 0;
    const revived = ears();
    const primaries = [ears(), revived];
    const breaker = new ProviderCircuitBreaker({ now: () => now, cooldownMs: 1_000, failureThreshold: 1 });
    const pool = new SttFailoverPool({
      candidates: [
        candidate("a", () => primaries.shift()!),
        candidate("b", () => ears(new Error("ECONNREFUSED"))),
      ],
      breaker,
    });
    const first = primaries[0]!;
    const call = await open(pool);
    call.hear("t1", 1);
    first.fail("stt.error", "t1");
    await settled();
    expect(call.of("stt.error")).toHaveLength(1);
    expect(call.of("stt.error")[0]).toMatchObject({ contextId: "t1", category: "network_timeout" });

    now = 1_000;
    call.hear("t2", 2);
    await settled();
    revived.result("t2", "back", true);
    expect(call.of("stt.result").map((packet) => packet["text"])).toEqual(["back"]);
  });

  it("forwards invalid input without changing provider", async () => {
    const [primary, backup] = [ears(), ears()];
    const call = await open(new SttFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    primary.fail("stt.error", "t1", ErrorCategory.InvalidInput);
    await settled();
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
    primary.fail("stt.error", "t1");
    await settled();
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
    providers[0]!.fail("stt.error", "t1");
    await settled();
    expect(call.switches("stt")).toEqual(["a->b"]);
    expect(providers[0]!.config).toMatchObject({ api_key: "ka", a_eos: false });
    expect(providers[1]!.config).toMatchObject({ api_key: "kb", b_eos: false });
    expect(tuned).toEqual([{ keyterms: ["Syrinx"] }, { keyterms: ["Syrinx"] }]);
  });

  it("keeps a live session open through a fatal provider error", async () => {
    const [primary, backup] = [ears(), ears()];
    const session = new VoiceAgentSession({ plugins: {} });
    session.registerPlugin(
      "stt",
      new SttFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }),
    );
    const heard: string[] = [];
    session.on("user_input_final", ({ text }) => heard.push(text));
    await session.start();
    try {
      primary.fail("stt.error", "t1", ErrorCategory.Authentication);
      await settled();
      backup.result("t1", "still here", true);
      await settled();
      expect(heard).toEqual(["still here"]);
    } finally {
      await session.close();
    }
  });
});

describe("TtsFailoverPool", () => {
  const voice = (failOpen?: Error): FakeProvider => new FakeProvider(["tts.text", "tts.done"], failOpen);

  it("speaks the whole utterance on the backup when the primary fails before audio", async () => {
    const [primary, backup] = [voice(), voice()];
    const call = await open(new TtsFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    call.say("t1", "Hello ");
    call.say("t1", "world.");
    await settled();
    primary.fail("tts.error", "t1");
    call.done("t1");
    await settled();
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
    const [primary, backup] = [voice(), voice()];
    const call = await open(
      new TtsFailoverPool({
        candidates: [candidate("a", primary), candidate("b", backup)],
        firstByteTimeoutMs: 400,
        scheduler,
      }),
    );
    call.say("t1", "On time.");
    await settled();
    scheduler.advance(399);
    primary.audio("t1");
    scheduler.advance(400);
    primary.end("t1");
    call.say("t2", "Late.");
    call.done("t2");
    await settled();
    expect(call.switches("tts")).toEqual([]);

    scheduler.advance(400);
    await settled();
    primary.audio("t2");
    expect(spoken(backup)).toEqual(["Late.", "tts.done"]);
    expect(call.of("tts.audio").map((packet) => packet.contextId)).toEqual(["t1"]);
    expect(call.of("tts.error")).toEqual([]);
  });

  it("does not time out a turn the caller interrupted", async () => {
    const scheduler = new FakeScheduler();
    const primary = voice();
    const call = await open(
      new TtsFailoverPool({
        candidates: [candidate("a", primary), candidate("b", voice())],
        firstByteTimeoutMs: 400,
        scheduler,
      }),
    );
    call.say("t1", "Never mind.");
    await settled();
    call.bus.push(Route.Critical, make.interruptTts("t1", 0));
    await settled();
    scheduler.advance(1_000);
    await settled();
    expect(call.switches("tts")).toEqual([]);
  });

  it("never repeats a sentence already being heard, and gives the next turn to the backup", async () => {
    const [primary, backup] = [voice(), voice()];
    const call = await open(new TtsFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    call.say("t1", "Partly heard.");
    await settled();
    primary.audio("t1");
    primary.fail("tts.error", "t1");
    call.say("t1", " Tail.");
    call.say("t2", "Next.");
    await settled();
    expect(spoken(backup)).toEqual(["Next."]);
    expect(call.of("tts.error")).toMatchObject([{ contextId: "t1", isRecoverable: true }]);
    expect(call.of("tts.end").map((packet) => packet.contextId)).toEqual(["t1"]);
  });

  it("surfaces the error when no candidate is left", async () => {
    const [primary, backup] = [voice(), voice()];
    const call = await open(new TtsFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    call.say("t1", "Hi.");
    await settled();
    primary.fail("tts.error", "t1", ErrorCategory.Authentication);
    await settled();
    backup.fail("tts.error", "t1", ErrorCategory.Authentication);
    await settled();
    expect(call.of("tts.error")).toMatchObject([{ contextId: "t1", category: "authentication", isRecoverable: false }]);
  });

  it("does not resume a reply the caller interrupted while the backup was catching up", async () => {
    let resume = (): void => undefined;
    const primary = voice();
    const slow = voice();
    slow.pace = () => new Promise<void>((resolve) => (resume = resolve));
    const call = await open(new TtsFailoverPool({ candidates: [candidate("a", primary), candidate("b", slow)] }));
    call.say("t1", "One. ");
    call.say("t1", "Two.");
    await settled();
    primary.fail("tts.error", "t1");
    await settled();
    call.bus.push(Route.Critical, make.interruptTts("t1", 0));
    await settled();
    resume();
    await settled();
    expect(spoken(slow)).toEqual(["One. "]);
  });

  it("moves on when the backup dies during the replay", async () => {
    const third = voice();
    const primary = voice();
    const flaky = new FakeProvider(["tts.text"], undefined, (_packet, provider) => provider.fail("tts.error", "t1"));
    const call = await open(
      new TtsFailoverPool({
        candidates: [candidate("a", primary), candidate("b", flaky), candidate("c", third)],
      }),
    );
    call.say("t1", "One. ");
    call.say("t1", "Two.");
    await settled();
    primary.fail("tts.error", "t1");
    await settled();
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
  const type = (bus: PipelineBus, contextId: string, text: string): void =>
    bus.push(Route.Main, { kind: "user.text_received", contextId, timestampMs: 0, text });

  it("opens on the backup when the primary cannot connect", async () => {
    const backup = duplex();
    const call = await open(
      new DuplexFailoverPool({ candidates: [candidate("a", duplex(new Error("503"))), candidate("b", backup)] }),
    );
    type(call.bus, "t1", "hi");
    await settled();
    expect(call.of("tts.audio")).toHaveLength(1);
  });

  it("answers the next turn on the backup after an idle failure, losing no input meanwhile", async () => {
    const [primary, backup] = [duplex(), duplex()];
    const call = await open(new DuplexFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)] }));
    primary.fail("llm.error", "");
    call.bus.push(Route.Media, {
      kind: "user.audio_received",
      contextId: "t1",
      timestampMs: 0,
      audio: new Uint8Array([7, 0]),
    });
    await settled();
    type(call.bus, "t1", "hello?");
    await settled();
    expect(backup.received.map((packet) => packet.kind)).toEqual(["user.audio_received", "user.text_received"]);
    expect(call.of("tts.audio")).toHaveLength(1);
    expect(call.of("llm.error")).toEqual([]);
    expect(call.switches("duplex")).toEqual(["a->b"]);
  });

  it.each(["playout ends", "caller interrupts"])("lets audible speech finish before switching: %s", async (how) => {
    const scheduler = new FakeScheduler();
    const [primary, backup] = [duplex(), duplex()];
    const call = await open(
      new DuplexFailoverPool({ candidates: [candidate("a", primary), candidate("b", backup)], scheduler }),
    );
    primary.audio("t1", 16_000);
    primary.fail("llm.error", "t1");
    await settled();
    expect(call.switches("duplex")).toEqual([]);
    expect(call.of("llm.error")).toEqual([]);
    expect(call.of("tts.end").map((packet) => packet.contextId)).toEqual(["t1"]);

    if (how === "playout ends") scheduler.advance(1_000);
    else call.bus.push(Route.Critical, make.interruptTts("t1", 0));
    await settled();
    expect(call.switches("duplex")).toEqual(["a->b"]);
  });

  it("closes cleanly while waiting for playout", async () => {
    const primary = duplex();
    const pool = new DuplexFailoverPool({
      candidates: [candidate("a", primary), candidate("b", duplex())],
      scheduler: new FakeScheduler(),
    });
    const call = await open(pool);
    primary.audio("t1", 16_000);
    primary.fail("llm.error", "t1");
    await pool.close();
    expect(primary.closed).toBe(true);
    expect(call.switches("duplex")).toEqual([]);
  });
});

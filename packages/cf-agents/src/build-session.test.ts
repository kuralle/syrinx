import { describe, it, expect, vi, afterEach } from "vitest";
import * as core from "@kuralle-syrinx/core";
import * as realtimeModule from "@kuralle-syrinx/realtime";
import type { RealtimeAdapter } from "@kuralle-syrinx/realtime";
import { buildVoiceSession, resolveVoiceShape, type VoicePipelineFields } from "./build-session.js";

type Fields = VoicePipelineFields<{ ai?: boolean }>;

const stubPlugin = (): core.VoicePlugin => ({ initialize: async () => {}, close: async () => {} });
const stubReasoner = (): core.Reasoner => ({ stream: async function* () {} });
const stage = () => ({ plugin: stubPlugin() });
const realtime = () => ({}) as unknown as RealtimeAdapter;
const cascade: Fields = {
  stt: () => ({ plugin: stubPlugin(), config: { model: "nova-3" } }),
  tts: () => ({ plugin: stubPlugin(), config: { voice_id: "v" } }),
};

const bareCascade: Fields = { stt: stage, tts: stage };

const callOf = (sessionId: string) => ({ sessionId, request: new Request("https://agent.example/call") });

const build = (fields: Fields, env: { ai?: boolean } = {}, reasoner: core.Reasoner | undefined = stubReasoner()) =>
  buildVoiceSession(fields, env, reasoner, callOf("s1"));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveVoiceShape", () => {
  it.each<[string, string, Fields]>([
    ["realtime", "only `realtime` is", { realtime }],
    ["half_cascade", "`realtime` + `tts` are", { realtime, tts: stage }],
    ["cascade", "`stt` + `tts` are", bareCascade],
  ])('resolves "%s" when %s populated', (shape, _populated, fields) => {
    expect(resolveVoiceShape(fields)).toBe(shape);
  });

  it.each<[string, Fields, string]>([
    [
      "naming `stt` when `realtime` and `stt` are both populated (realtime owns input)",
      { realtime, stt: stage },
      "withVoice: `realtime` owns input; remove `stt`",
    ],
    [
      "naming the missing field when only `stt` is populated",
      { stt: stage },
      "withVoice: a cascade needs both `stt` and `tts`; got stt only",
    ],
    [
      "naming the missing field when only `tts` is populated",
      { tts: stage },
      "withVoice: a cascade needs both `stt` and `tts`; got tts only",
    ],
    [
      "naming a cascade-only knob supplied to a realtime front",
      { realtime, vad: stage, speculative: true },
      "withVoice: `vad`, `speculative` only applies to a cascade (`stt` + `tts`); remove it from this realtime configuration",
    ],
    [
      "naming a realtime-only knob supplied to a cascade",
      { ...bareCascade, renderDirective: "translate_faithfully" },
      "withVoice: `renderDirective` only applies to a `realtime` front; remove it from this cascade configuration",
    ],
    ["when no shape field is populated", {}, "withVoice: provide `realtime`, or `stt` + `tts`"],
  ])("throws %s", (_name, fields, message) => {
    expect(() => resolveVoiceShape(fields)).toThrow(message);
  });
});

describe("buildVoiceSession", () => {
  it.each<[string, Fields]>([
    ["a realtime session from `realtime`", { realtime, delegateToolName: "consult_knowledge" }],
    ["a cascaded session from `stt` + `tts`", cascade],
    [
      "a cascaded session carrying sttForceFinalizeTimeoutMs",
      { ...cascade, endpointingOwner: "provider_stt", sttForceFinalizeTimeoutMs: 3500 },
    ],
    [
      "a cascade treating an eos factory that returns undefined as no eos stage",
      { ...bareCascade, eos: () => undefined, endpointingOwner: "provider_stt" },
    ],
  ])("builds %s", (_name, fields) => {
    expect(build(fields)).toBeInstanceOf(core.VoiceAgentSession);
  });

  it("allows a realtime session with no reasoner (front-only)", () => {
    expect(buildVoiceSession({ realtime }, {}, undefined, callOf("s1"))).toBeInstanceOf(core.VoiceAgentSession);
  });

  it("throws a clear error when a cascaded pipeline has no reasoner", () => {
    expect(() => buildVoiceSession(bareCascade, {}, undefined, callOf("s1"))).toThrow(
      /cascaded pipeline needs a reasoner/,
    );
  });

  it('throws when endpointingOwner is "smart_turn" but no eos stage is provided', () => {
    expect(() => build({ ...bareCascade, endpointingOwner: "smart_turn" })).toThrow(/smart_turn/);
  });

  it("resolves endpointingOwner when provided as an (env) => owner factory", () => {
    const endpointingOwner = vi.fn((env: { ai?: boolean }) => (env.ai ? "smart_turn" : "provider_stt"));
    const fields: Fields = { ...bareCascade, endpointingOwner };

    expect(build(fields, { ai: false })).toBeInstanceOf(core.VoiceAgentSession);
    expect(endpointingOwner).toHaveBeenLastCalledWith({ ai: false });

    expect(() => build(fields, { ai: true })).toThrow(/smart_turn/);
    expect(build({ ...fields, eos: () => ({ plugin: stubPlugin(), config: {} }) }, { ai: true })).toBeInstanceOf(
      core.VoiceAgentSession,
    );
  });

  it("half-cascade (`realtime` + `tts`): assembles `plugins: { realtime, tts }`, endpointingOwner \"timer\", and a textOnly bridge", () => {
    const RealSession = core.VoiceAgentSession;
    const RealBridge = realtimeModule.RealtimeBridge;
    const sessionSpy = vi
      .spyOn(core, "VoiceAgentSession")
      .mockImplementation((...args) => Reflect.construct(RealSession, args));
    const bridgeSpy = vi
      .spyOn(realtimeModule, "RealtimeBridge")
      .mockImplementation((...args) => Reflect.construct(RealBridge, args));
    const front = realtime();
    const reasoner = stubReasoner();
    const ttsConfig = { voice_id: "v" };

    const session = build(
      {
        realtime: () => front,
        tts: () => ({ plugin: stubPlugin(), config: ttsConfig }),
        delegateToolName: "consult_knowledge",
      },
      {},
      reasoner,
    );
    expect(session).toBeInstanceOf(RealSession);

    expect(sessionSpy).toHaveBeenCalledTimes(1);
    const sessionConfig = sessionSpy.mock.calls[0]![0];
    expect(sessionConfig.plugins).toEqual({ realtime: {}, tts: ttsConfig });
    expect(sessionConfig.endpointingOwner).toBe("timer");

    expect(bridgeSpy).toHaveBeenCalledTimes(1);
    const [bridgeFront, bridgeReasoner, bridgeToolName, bridgeOpts] = bridgeSpy.mock.calls[0]!;
    expect(bridgeFront).toBe(front);
    expect(bridgeReasoner).toBe(reasoner);
    expect(bridgeToolName).toBe("consult_knowledge");
    expect(bridgeOpts).toMatchObject({ textOnly: true });
  });

  it("lets the agent apologise in the caller's language", async () => {
    const session = build({ ...bareCascade, errorFallbackText: "Lo siento, ¿puede repetirlo?" });
    const spoken: string[] = [];
    session.bus.on("tts.text", ({ text }) => {
      spoken.push(text);
    });
    await session.start();
    session.bus.push(core.Route.Critical, {
      kind: "llm.error",
      contextId: "turn-1",
      timestampMs: Date.now(),
      component: "llm",
      category: core.ErrorCategory.NetworkTimeout,
      cause: new Error("model is away"),
      isRecoverable: true,
    } as core.VoiceErrorPacket);
    await vi.waitFor(() => expect(spoken.join(" ")).toBe("Lo siento, ¿puede repetirlo?"));
    await session.close();
  });

  it.each<[string, Fields]>([
    ["realtime", { realtime }],
    ["half-cascade", { realtime, tts: stage }],
    ["cascade", bareCascade],
  ])("sends the caller's audio through the call's own processors in a %s", (_shape, fields) => {
    const calls: string[] = [];
    const session = buildVoiceSession(
      {
        ...fields,
        inboundProcessors: (_env, { sessionId }) => [{ name: "spy", process: () => (calls.push(sessionId), null) }],
      },
      {},
      stubReasoner(),
      callOf("call-7"),
    );
    session.media.pushInbound(new Uint8Array(640), 16_000, "turn");
    expect(calls).toEqual(["call-7"]);
  });

  it("propagates resolveVoiceShape's error for an invalid field combination", () => {
    expect(() => build({ stt: stage })).toThrow("withVoice: a cascade needs both `stt` and `tts`; got stt only");
  });
});

describe("speculative cascades", () => {
  it.each([
    ["warns when the STT cannot signal an early end of turn", undefined, 1],
    ["stays quiet when it can", true, 0],
  ])("%s", async (_case, supportsSpeculative, warnings) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const endpointingCapability = { owner: "provider_stt" as const, ...(supportsSpeculative ? { supportsSpeculative } : {}) };
    const session = build({ ...bareCascade, speculative: true, stt: () => ({ plugin: { ...stubPlugin(), endpointingCapability } }) });
    await session.start();
    await session.close();
    expect(warn).toHaveBeenCalledTimes(warnings);
  });
});

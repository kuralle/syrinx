import {
  VoiceAgentSession,
  type AudioProcessor,
  type VoiceAgentSessionConfig,
  type Reasoner,
  type ReasonerMessage,
  type ReasonerSessionStore,
  type VoicePlugin,
  type PluginConfig,
} from "@kuralle-syrinx/core";
import { RealtimeBridge, type RealtimeAdapter } from "@kuralle-syrinx/realtime";
import { ReasoningBridge } from "@kuralle-syrinx/aisdk";

export interface VoicePipelineContext {
  readonly sessionId: string;
  readonly request: Request;
  readonly resume?: {
    readonly history: () => readonly { readonly role: "user" | "assistant"; readonly content: string }[];
    readonly providerHandle?: string;
  };
}

export interface VoiceSessionWiring {
  readonly reasonerSessionStore?: ReasonerSessionStore;
  readonly contextProvider?: () => readonly ReasonerMessage[];
}

const CALL_OPTION_NAMES = [
  "delayCueAfterMs", "idleTimeout", "waitingLines", "echoSuppression", "errorFallbackText", "repeatRequestText", "errorGoodbyeText", "transferFailedText",
] as const;

export type VoiceCallOptions = Readonly<Pick<VoiceAgentSessionConfig, (typeof CALL_OPTION_NAMES)[number]>>;

function pickCallOptions(options: VoiceCallOptions): VoiceCallOptions {
  return Object.fromEntries(
    CALL_OPTION_NAMES.filter((name) => options[name] !== undefined).map((name) => [name, options[name]]),
  );
}

export interface CascadedStage {
  readonly plugin: VoicePlugin;
  readonly config?: PluginConfig;
}

export type CascadedEndpointingOwner = "provider_stt" | "smart_turn";

export interface VoicePipelineFields<Env> extends VoiceCallOptions {
  readonly realtime?: (env: Env, ctx: VoicePipelineContext) => RealtimeAdapter;
  readonly stt?: (env: Env, ctx: VoicePipelineContext) => CascadedStage;
  readonly tts?: (env: Env, ctx: VoicePipelineContext) => CascadedStage;
  readonly vad?: (env: Env, ctx: VoicePipelineContext) => CascadedStage;
  readonly eos?: (env: Env, ctx: VoicePipelineContext) => CascadedStage | undefined;
  readonly inboundProcessors?: (env: Env, ctx: VoicePipelineContext) => readonly AudioProcessor[];
  readonly delegateToolName?: string;
  readonly toolResultFormat?: "envelope" | "string";
  readonly renderDirective?: string;
  readonly endpointingOwner?: CascadedEndpointingOwner | ((env: Env) => CascadedEndpointingOwner);
  readonly sttForceFinalizeTimeoutMs?: number;
  readonly speculative?: boolean;
}

export type VoiceShape = "realtime" | "half_cascade" | "cascade";

const CASCADE_ONLY_FIELDS = ["vad", "eos", "endpointingOwner", "sttForceFinalizeTimeoutMs", "speculative"] as const;
const REALTIME_ONLY_FIELDS = ["delegateToolName", "toolResultFormat", "renderDirective"] as const;

function rejectFieldsForeignToShape<Env>(
  fields: VoicePipelineFields<Env>,
  shape: VoiceShape,
): void {
  const foreign = shape === "cascade" ? REALTIME_ONLY_FIELDS : CASCADE_ONLY_FIELDS;
  const present = foreign.filter((name) => fields[name] !== undefined);
  if (present.length === 0) return;
  const owner = shape === "cascade" ? "a `realtime` front" : "a cascade (`stt` + `tts`)";
  throw new Error(
    `withVoice: \`${present.join("`, `")}\` only applies to ${owner}; remove it from this ${shape.replace("_", "-")} configuration`,
  );
}

export function resolveVoiceShape<Env>(fields: VoicePipelineFields<Env>): VoiceShape {
  const hasRealtime = fields.realtime !== undefined;
  const hasStt = fields.stt !== undefined;
  const hasTts = fields.tts !== undefined;

  let shape: VoiceShape;
  if (hasRealtime) {
    if (hasStt) throw new Error("withVoice: `realtime` owns input; remove `stt`");
    shape = hasTts ? "half_cascade" : "realtime";
  } else if (hasStt && hasTts) {
    shape = "cascade";
  } else if (hasStt || hasTts) {
    throw new Error(`withVoice: a cascade needs both \`stt\` and \`tts\`; got ${hasStt ? "stt" : "tts"} only`);
  } else {
    throw new Error("withVoice: provide `realtime`, or `stt` + `tts`");
  }
  rejectFieldsForeignToShape(fields, shape);
  return shape;
}

export function buildVoiceSession<Env>(
  fields: VoicePipelineFields<Env>,
  env: Env,
  reasoner: Reasoner | undefined,
  ctx: VoicePipelineContext,
  wiring: VoiceSessionWiring = {},
): VoiceAgentSession {
  const shape = resolveVoiceShape(fields);
  const sessionOptions = () => ({
    ...pickCallOptions(fields),
    ...(fields.inboundProcessors ? { inboundProcessors: fields.inboundProcessors(env, ctx) } : {}),
  });

  if (shape === "realtime") {
    const front = fields.realtime!(env, ctx);
    const bridge = new RealtimeBridge(front, reasoner, fields.delegateToolName, {
      ...(fields.toolResultFormat !== undefined ? { toolResultFormat: fields.toolResultFormat } : {}),
      ...(fields.renderDirective !== undefined ? { renderDirective: fields.renderDirective } : {}),
      ...(wiring.contextProvider ? { contextProvider: wiring.contextProvider } : {}),
    });
    const session = new VoiceAgentSession({
      plugins: { realtime: {} },
      endpointingOwner: "timer",
      ...sessionOptions(),
    });
    session.registerPlugin("realtime", bridge);
    return session;
  }

  if (shape === "half_cascade") {
    const front = fields.realtime!(env, ctx);
    const tts = fields.tts!(env, ctx);
    const bridge = new RealtimeBridge(front, reasoner, fields.delegateToolName, {
      textOnly: true,
      ...(fields.toolResultFormat !== undefined ? { toolResultFormat: fields.toolResultFormat } : {}),
      ...(fields.renderDirective !== undefined ? { renderDirective: fields.renderDirective } : {}),
      ...(wiring.contextProvider ? { contextProvider: wiring.contextProvider } : {}),
    });
    const session = new VoiceAgentSession({
      plugins: { realtime: {}, tts: tts.config ?? {} },
      endpointingOwner: "timer",
      ...sessionOptions(),
    });
    session.registerPlugin("realtime", bridge);
    session.registerPlugin("tts", tts.plugin);
    return session;
  }

  if (!reasoner) {
    throw new Error("withVoice: a cascaded pipeline needs a reasoner. Set `reasoner` in the options.");
  }

  const stt = fields.stt!(env, ctx);
  const tts = fields.tts!(env, ctx);
  const vad = fields.vad?.(env, ctx);
  const eos = fields.eos?.(env, ctx);
  const endpointingOwner =
    typeof fields.endpointingOwner === "function"
      ? fields.endpointingOwner(env)
      : fields.endpointingOwner;

  if (endpointingOwner === "smart_turn" && !eos) {
    throw new Error(
      'withVoice: a cascaded pipeline with endpointingOwner "smart_turn" must provide an `eos` stage ' +
        "(e.g. a TurnDetectorPlugin); otherwise no component owns end-of-speech and turns never complete.",
    );
  }

  const plugins: Record<string, PluginConfig> = {
    stt: stt.config ?? {},
    bridge: {},
    tts: tts.config ?? {},
  };
  if (vad) plugins["vad"] = vad.config ?? {};
  if (eos) plugins["eos"] = eos.config ?? {};

  const session = new VoiceAgentSession({
    plugins,
    endpointingOwner: endpointingOwner ?? "provider_stt",
    ...(fields.sttForceFinalizeTimeoutMs !== undefined
      ? { sttForceFinalizeTimeoutMs: fields.sttForceFinalizeTimeoutMs }
      : {}),
    ...sessionOptions(),
  });
  session.registerPlugin("stt", stt.plugin);
  session.registerPlugin(
    "bridge",
    new ReasoningBridge(reasoner, {
      ...(wiring.reasonerSessionStore
        ? { sessionStore: wiring.reasonerSessionStore, sessionId: ctx.sessionId }
        : {}),
      ...(fields.speculative ? { speculative: true } : {}),
    }),
  );
  session.registerPlugin("tts", tts.plugin);
  if (vad) session.registerPlugin("vad", vad.plugin);
  if (eos) session.registerPlugin("eos", eos.plugin);
  return session;
}

import type { Agent, Connection, ConnectionContext, WSMessage } from "agents";
import {
  runVoiceEdgeWebSocketConnection,
  type BackgroundAudioConfig,
  type EdgeRecorder,
} from "@kuralle-syrinx/server-websocket/edge";
import { runTwilioEdgeWebSocketConnection, type TwilioControlOptions } from "@kuralle-syrinx/server-websocket/edge-twilio";
import { runTelnyxEdgeWebSocketConnection, type TelnyxControlOptions } from "@kuralle-syrinx/server-websocket/edge-telnyx";
import { InMemorySessionStore } from "@kuralle-syrinx/server-websocket/session-store";
import { traceCall, type CallTracingOptions } from "@kuralle-syrinx/core";
import type {
  AssistantResponseCompletedPacket,
  AssistantResponseInterruptedPacket,
  AudioProcessor,
  PipelineBus,
  Reasoner,
  ReasonerMessage,
  UserTurnCommittedPacket,
  VoiceAgentSession,
} from "@kuralle-syrinx/core";
import type { RealtimeAdapter } from "@kuralle-syrinx/realtime";
import {
  connectionManagedSocket,
  type ConnectionSocketController,
  type VoiceConnection,
} from "./connection-socket.js";
import {
  buildVoiceSession,
  resolveVoiceShape,
  type CascadedEndpointingOwner,
  type CascadedStage,
  type VoicePipelineContext,
  type VoiceCallOptions,
  type VoiceSessionWiring,
} from "./build-session.js";
import { withinCallLimit, type CallLimit } from "./call-limit.js";
import { SqliteReasonerSessionStore, type SqlTag } from "./durable-history.js";

type Constructor<T = object> = new (...args: any[]) => T;

const MAX_DURABLE_HISTORY_MESSAGES = 24;

interface ProtocolMessagePolicy {
  shouldSendProtocolMessages(connection: Connection, ctx: ConnectionContext): boolean;
}

type AgentLike = Constructor<
  Pick<Agent<Record<string, unknown>>, "sql" | "getConnections" | "keepAlive"> & ProtocolMessagePolicy
>;

export interface ToolCallStartContext {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly sessionId: string;
  readonly connection: VoiceConnection;
}

export interface DelegateQueryContext<Env = unknown> {
  readonly query: string;
  readonly toolId?: string;
  readonly toolName?: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly connection: VoiceConnection;
  readonly env: Env;
}

export interface DelegateResultContext<Env = unknown> {
  readonly query: string;
  readonly answer: string;
  readonly durationMs: number;
  readonly grounded: boolean;
  readonly toolId?: string;
  readonly toolName?: string;
  readonly control?: { name: string; payload: unknown };
  readonly blocked?: { userFacingMessage: string; payload?: unknown };
  readonly turnId: string;
  readonly sessionId: string;
  readonly connection: VoiceConnection;
  readonly env: Env;
}

export interface WithVoiceOptions<Env, TAgent = unknown> extends VoiceCallOptions {
  readonly transport?: "edge" | "twilio" | "telnyx";
  readonly twilio?: (env: Env, ctx: VoicePipelineContext) => TwilioControlOptions;
  readonly telnyx?: (env: Env, ctx: VoicePipelineContext) => TelnyxControlOptions;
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
  readonly reasoner?: (env: Env, ctx: VoicePipelineContext, agent: TAgent) => Reasoner | Promise<Reasoner>;
  readonly recorder?: (env: Env, ctx: VoicePipelineContext) => EdgeRecorder | undefined;
  readonly backgroundAudio?: BackgroundAudioConfig;
  readonly callLimit?: (env: Env, ctx: VoicePipelineContext) => CallLimit | undefined;
  readonly tracing?: (env: Env, ctx: VoicePipelineContext) => Omit<CallTracingOptions, "sessionId"> | undefined;
  readonly onSession?: (session: VoiceAgentSession, ctx: VoicePipelineContext, agent: TAgent) => void;
  readonly onToolCallStart?: (ctx: ToolCallStartContext) => void | Promise<void>;
  readonly onDelegateQuery?: (ctx: DelegateQueryContext<Env>) => void | Promise<void>;
  readonly onDelegateResult?: (ctx: DelegateResultContext<Env>) => void | Promise<void>;
  readonly onTurn?: (ctx: TurnContext) => void | Promise<void>;
  readonly durableHistory?: boolean;
  readonly inputSampleRateHz?: number;
  readonly outputSampleRateHz?: number;
  readonly resumeWindowMs?: number;
  readonly sessionId?: (request: Request, agentName: string) => string;
  readonly isVoiceConnection?: (request: Request) => boolean;
}

export interface WithVoiceMembers {
  forceEndVoice(connection: VoiceConnection): void;
}

interface VoiceHostSurface {
  readonly env: unknown;
  readonly name: string;
  keepAlive(): Promise<() => void>;
  onConnect?(connection: Connection, ctx: ConnectionContext): unknown;
  onMessage?(connection: Connection, message: WSMessage): unknown;
  onClose?(connection: Connection, code: number, reason: string, wasClean: boolean): unknown;
}

function isCarrierTransport(transport: WithVoiceOptions<unknown>["transport"]): boolean {
  return transport === "twilio" || transport === "telnyx";
}

const MAX_PENDING_USER_TURNS = 64;

const MAX_CONSULTED_TURNS = 64;

export interface RealtimeTurn {
  readonly turnId: string;
  readonly userText?: string;
  readonly assistantText?: string;
}

export interface TurnContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly userText?: string;
  readonly assistantText?: string;
  readonly consulted: boolean;
  readonly ts: number;
}

export function observeRealtimeTurns(
  bus: PipelineBus,
  onTurnEnd: (turn: RealtimeTurn) => void,
  heardText: (contextId: string) => string | undefined = () => undefined,
): void {
  const pendingUser = new Map<string, string>();
  let lastCompletedResponseId = "";

  const report = (
    pkt: AssistantResponseCompletedPacket | AssistantResponseInterruptedPacket,
    assistantText: string | undefined,
  ): void => {
    const userText = pendingUser.get(pkt.exchangeId);
    pendingUser.delete(pkt.exchangeId);
    onTurnEnd({
      turnId: pkt.contextId,
      ...(userText ? { userText } : {}),
      ...(assistantText?.trim() ? { assistantText } : {}),
    });
  };

  bus.on<UserTurnCommittedPacket>("user.turn_committed", (pkt) => {
    if (!pkt.text.trim()) return;
    if (!pendingUser.has(pkt.exchangeId) && pendingUser.size >= MAX_PENDING_USER_TURNS) {
      const oldest = pendingUser.keys().next().value;
      if (oldest !== undefined) pendingUser.delete(oldest);
    }
    pendingUser.set(pkt.exchangeId, pkt.text);
  });
  bus.on<AssistantResponseCompletedPacket>("assistant.response_completed", (pkt) => {
    lastCompletedResponseId = pkt.responseId;
    report(pkt, pkt.text);
  });
  bus.on<AssistantResponseInterruptedPacket>("assistant.response_interrupted", (pkt) => {
    if (pkt.responseId === lastCompletedResponseId) return;
    report(pkt, heardText(pkt.contextId));
  });
}

function heardAssistantText(session: VoiceAgentSession): (contextId: string) => string | undefined {
  return (contextId) =>
    session.committedTranscript(contextId).find((message) => message.role === "assistant")?.text;
}

export function createConsultedTurnTracker(cap: number = MAX_CONSULTED_TURNS): {
  record(turnId: string): void;
  consume(turnId: string): boolean;
} {
  const consultedTurns = new Set<string>();
  return {
    record(turnId: string): void {
      if (!consultedTurns.has(turnId) && consultedTurns.size >= cap) {
        const oldest = consultedTurns.values().next().value;
        if (oldest !== undefined) consultedTurns.delete(oldest);
      }
      consultedTurns.add(turnId);
    },
    consume(turnId: string): boolean {
      return consultedTurns.delete(turnId);
    },
  };
}

export function withVoice<Env, TBase extends AgentLike>(
  Base: TBase,
  options: WithVoiceOptions<Env, InstanceType<TBase>>,
): TBase & Constructor<WithVoiceMembers> {
  const isVoiceConnection = options.isVoiceConnection ?? (() => true);

  class VoiceAgentMixin extends Base implements WithVoiceMembers {
    readonly #store = new InMemorySessionStore();
    readonly #controllers = new Map<string, ConnectionSocketController>();
    readonly #keepAliveDispose = new Map<string, () => void>();

    constructor(...args: any[]) {
      super(...args);
      const host = this as unknown as VoiceHostSurface;
      const onConnect = host.onConnect?.bind(this);
      const onMessage = host.onMessage?.bind(this);
      const onClose = host.onClose?.bind(this);

      host.onConnect = (connection: Connection, ctx: ConnectionContext) => {
        if (isVoiceConnection(ctx.request)) this.#startVoice(connection, ctx);
        return onConnect?.(connection, ctx);
      };

      host.onMessage = (connection: Connection, message: WSMessage) => {
        const controller = this.#controllers.get(connection.id);
        if (controller) {
          controller.message(message as string | ArrayBuffer);
          return undefined;
        }
        return onMessage?.(connection, message);
      };

      host.onClose = (connection: Connection, code: number, reason: string, wasClean: boolean) => {
        this.#endVoice(connection, code, reason);
        return onClose?.(connection, code, reason, wasClean);
      };
    }

    override shouldSendProtocolMessages(connection: Connection, ctx: ConnectionContext): boolean {
      const isCarrierCall = isCarrierTransport(options.transport) && isVoiceConnection(ctx.request);
      return !isCarrierCall && super.shouldSendProtocolMessages(connection, ctx);
    }

    forceEndVoice(connection: VoiceConnection): void {
      this.#controllers.get(connection.id)?.close(1000, "force_end");
      try {
        connection.close(1000, "force_end");
      } catch {
      }
    }

    #startVoice(connection: Connection, ctx: ConnectionContext): void {
      const host = this as unknown as VoiceHostSurface;
      const env = host.env as Env;
      const request = ctx.request;
      const sessionId = this.#resolveSessionId(request);
      const voiceConnection = connection as unknown as VoiceConnection;
      const { socket, controller } = connectionManagedSocket(voiceConnection);
      this.#controllers.set(connection.id, controller);

      socket.onClose(() => this.#releaseConnection(connection.id));

      void this.keepAlive()
        .then((dispose) => {
          if (this.#controllers.has(connection.id)) {
            this.#keepAliveDispose.set(connection.id, dispose);
          } else {
            dispose();
          }
        })
        .catch(() => {
        });

      const createSession = async () =>
        await withinCallLimit(options.callLimit?.(env, { sessionId, request }), buildSession);
      const buildSession = async () => {
        const durable = options.durableHistory !== false ? this.#durableStore() : undefined;
        const liveHistory: ReasonerMessage[] = durable ? durable.load(sessionId).slice(-MAX_DURABLE_HISTORY_MESSAGES) : [];
        const providerHandle = durable?.loadResumeHandle(sessionId);
        const ctx: VoicePipelineContext = {
          sessionId,
          request,
          ...(durable
            ? {
                resume: {
                  history: () =>
                    liveHistory
                      .filter((m): m is ReasonerMessage & { role: "user" | "assistant" } =>
                        m.toolCallId === undefined && (m.role === "user" || m.role === "assistant"))
                      .map((m) => ({ role: m.role, content: m.content })),
                  ...(providerHandle ? { providerHandle } : {}),
                },
              }
            : {}),
        };
        const usesRealtimeBridge = resolveVoiceShape(options) !== "cascade";
        const wiring: VoiceSessionWiring = {
          ...(durable
            ? usesRealtimeBridge
              ? { contextProvider: () => liveHistory }
              : { reasonerSessionStore: durable }
            : {}),
        };
        const reasoner = await options.reasoner?.(env, ctx, this as InstanceType<TBase>);
        const session = buildVoiceSession(
          { echoSuppression: !isCarrierTransport(options.transport), ...options },
          env,
          reasoner,
          ctx,
          wiring,
        );
        const tracing = options.tracing?.(env, ctx);
        if (tracing) traceCall(session, { ...tracing, sessionId });
        if (usesRealtimeBridge) {
          const persist = (): void => {
            if (!durable) return;
            if (liveHistory.length > MAX_DURABLE_HISTORY_MESSAGES) {
              liveHistory.splice(0, liveHistory.length - MAX_DURABLE_HISTORY_MESSAGES);
            }
            try {
              durable.save(sessionId, liveHistory);
            } catch {
            }
          };
          observeRealtimeTurns(session.bus, (turn) => {
            if (!durable) return;
            if (turn.userText) liveHistory.push({ role: "user", content: turn.userText });
            if (turn.assistantText) liveHistory.push({ role: "assistant", content: turn.assistantText });
            if (turn.userText || turn.assistantText) persist();
          }, heardAssistantText(session));
          if (durable) {
            session.bus.on("realtime.resumption_handle", (pkt) => {
              const handle = (pkt as { handle?: string }).handle;
              if (!handle) return;
              try {
                durable.saveResumeHandle(sessionId, handle);
              } catch {
              }
            });
          }
          if (options.onTurn) {
            const consultedTurns = createConsultedTurnTracker();
            session.on("agent_tool_call", (e) => consultedTurns.record(e.turnId));
            observeRealtimeTurns(session.bus, (turn) => {
              const consulted = consultedTurns.consume(turn.turnId);
              try {
                void Promise.resolve(
                  options.onTurn!({ ...turn, sessionId, consulted, ts: Date.now() }),
                ).catch(() => undefined);
              } catch {
              }
            }, heardAssistantText(session));
          }
        }
        if (options.onToolCallStart) {
          session.on("agent_tool_call", (e) => {
            try {
              void Promise.resolve(
                options.onToolCallStart!({ toolName: e.name, args: e.args, sessionId, connection: voiceConnection }),
              ).catch(() => undefined);
            } catch {
            }
          });
        }
        if (options.onDelegateQuery) {
          session.on("delegate_query", (e) => {
            try {
              void Promise.resolve(
                options.onDelegateQuery!({
                  query: e.query,
                  toolId: e.toolId,
                  toolName: e.toolName,
                  turnId: e.turnId,
                  sessionId,
                  connection: voiceConnection,
                  env,
                }),
              ).catch(() => undefined);
            } catch {
            }
          });
        }
        if (options.onDelegateResult) {
          session.on("delegate_result", (e) => {
            try {
              void Promise.resolve(
                options.onDelegateResult!({
                  query: e.query,
                  answer: e.answer,
                  durationMs: e.durationMs,
                  grounded: e.grounded,
                  toolId: e.toolId,
                  toolName: e.toolName,
                  control: e.control,
                  blocked: e.blocked,
                  turnId: e.turnId,
                  sessionId,
                  connection: voiceConnection,
                  env,
                }),
              ).catch(() => undefined);
            } catch {
            }
          });
        }
        options.onSession?.(session, ctx, this as InstanceType<TBase>);
        return session;
      };
      const onRunnerSettled = () => undefined;

      if (options.transport === "twilio") {
        let control: TwilioControlOptions | undefined;
        try {
          control = options.twilio?.(env, { sessionId, request });
        } catch {
          socket.dispose();
          return;
        }
        void runTwilioEdgeWebSocketConnection(socket, request, {
          ...control,
          sessionStore: this.#store,
          createSession,
          ...(options.inputSampleRateHz !== undefined
            ? { engineSampleRateHz: options.inputSampleRateHz }
            : {}),
          ...(options.resumeWindowMs !== undefined ? { resumeWindowMs: options.resumeWindowMs } : {}),
          ...(options.backgroundAudio ? { backgroundAudio: options.backgroundAudio } : {}),
        }).catch(onRunnerSettled);
        return;
      }

      if (options.transport === "telnyx") {
        let control: TelnyxControlOptions | undefined;
        try {
          control = options.telnyx?.(env, { sessionId, request });
        } catch {
          socket.dispose();
          return;
        }
        void runTelnyxEdgeWebSocketConnection(socket, request, {
          ...control,
          sessionStore: this.#store,
          createSession,
          ...(options.inputSampleRateHz !== undefined
            ? { engineSampleRateHz: options.inputSampleRateHz }
            : {}),
          ...(options.resumeWindowMs !== undefined ? { resumeWindowMs: options.resumeWindowMs } : {}),
          ...(options.backgroundAudio ? { backgroundAudio: options.backgroundAudio } : {}),
        }).catch(onRunnerSettled);
        return;
      }

      let recorder: EdgeRecorder | undefined;
      try {
        recorder = options.recorder?.(env, { sessionId, request });
      } catch {
        socket.dispose();
        return;
      }

      void runVoiceEdgeWebSocketConnection(socket, request, {
        sessionStore: this.#store,
        sessionId: () => sessionId,
        recorder,
        ...(options.inputSampleRateHz !== undefined
          ? { inputSampleRateHz: options.inputSampleRateHz }
          : {}),
        ...(options.outputSampleRateHz !== undefined
          ? { outputSampleRateHz: options.outputSampleRateHz }
          : {}),
        ...(options.resumeWindowMs !== undefined ? { resumeWindowMs: options.resumeWindowMs } : {}),
        ...(options.backgroundAudio ? { backgroundAudio: options.backgroundAudio } : {}),
        createSession,
      }).catch(onRunnerSettled);
    }

    #endVoice(connection: { readonly id: string }, code: number, reason: string): void {
      this.#controllers.get(connection.id)?.close(code, reason);
    }

    #releaseConnection(id: string): void {
      this.#controllers.delete(id);
      const dispose = this.#keepAliveDispose.get(id);
      if (dispose) {
        this.#keepAliveDispose.delete(id);
        try {
          dispose();
        } catch {
        }
      }
    }

    #durable: SqliteReasonerSessionStore | null = null;
    #durableStore(): SqliteReasonerSessionStore {
      if (!this.#durable) {
        const host = this as unknown as { sql: SqlTag };
        this.#durable = new SqliteReasonerSessionStore(
          (strings, ...values) => host.sql(strings, ...values),
        );
      }
      return this.#durable;
    }

    #resolveSessionId(request: Request): string {
      const name = (this as unknown as VoiceHostSurface).name;
      if (options.sessionId) return options.sessionId(request, name);
      try {
        const fromQuery = new URL(request.url).searchParams.get("sessionId");
        if (fromQuery) return fromQuery;
      } catch {
      }
      return crypto.randomUUID();
    }
  }

  return VoiceAgentMixin as unknown as TBase & Constructor<WithVoiceMembers>;
}

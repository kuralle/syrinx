import type { AudioEncoding } from "./media-plane.js";
import type { ExchangeId, ResponseId, TurnId } from "./ids.js";
import type { WordTiming } from "./interaction-policy.js";
import type { EndpointingOwner, SttReconfigurePartial } from "./plugin-contract.js";

export interface VoicePacket {
  readonly kind: string;
  readonly contextId: string;
  readonly timestampMs: number;
}

export interface AsyncPacket extends VoicePacket {
  readonly isAsync: true;
}

export enum ErrorCategory {
  RateLimit = "rate_limit",
  NetworkTimeout = "network_timeout",
  Authentication = "authentication",
  InvalidInput = "invalid_input",
  InternalFault = "internal_fault",
  ResourceExhausted = "resource_exhausted",
}

export interface VoiceErrorPacket extends VoicePacket {
  readonly component: "stt" | "tts" | "vad" | "eos" | "denoiser" | "llm" | "bridge" | "pipeline" | "iu_ledger";
  readonly category: ErrorCategory;
  readonly cause: Error;
  readonly isRecoverable: boolean;
  readonly isRecovered?: boolean;
}

export enum SessionState {
  Uninitialized = "uninitialized",
  Initializing = "initializing",
  Ready = "ready",
  Finalizing = "finalizing",
  Closed = "closed",
  Failed = "failed",
}

export enum InitStage {
  Assistant = "assistant",
  Conversation = "conversation",
  Recorder = "recorder",
  Normalizer = "normalizer",
  Auth = "auth",
  STT = "stt",
  TTS = "tts",
  VAD = "vad",
  EOS = "eos",
  Denoiser = "denoiser",
  Behavior = "behavior",
  Telemetry = "telemetry",
}

export interface InitStepCompletedPacket extends VoicePacket {
  readonly kind: "init.step_completed";
  readonly stage: InitStage;
  readonly component: string;
  readonly initMs: number;
}

export interface InitializationFailedPacket extends VoicePacket {
  readonly kind: "init.failed";
  readonly stage: InitStage;
  readonly component: string;
  readonly category: ErrorCategory;
  readonly cause: Error;
  readonly isRecoverable: false;
}

export interface InitializationCompletedPacket extends VoicePacket {
  readonly kind: "init.completed";
}

export interface AudioFormat {
  readonly encoding: AudioEncoding;
  readonly sampleRateHz: number;
  readonly channels: 1;
  readonly frameDurationMs?: number;
}

export interface UserAudioReceivedPacket extends VoicePacket {
  readonly kind: "user.audio_received";
  readonly audio: Uint8Array;
  readonly encoding?: AudioEncoding;
  readonly sampleRateHz?: number;
}

export interface UserTextReceivedPacket extends VoicePacket {
  readonly kind: "user.text_received";
  readonly text: string;
}

export interface DenoiseAudioPacket extends VoicePacket {
  readonly kind: "denoise.audio";
  readonly audio: Uint8Array;
}

export interface DenoisedAudioPacket extends VoicePacket {
  readonly kind: "denoise.result";
  readonly audio: Uint8Array;
  readonly noiseReduced: boolean;
  readonly confidence: number;
}

export interface VadAudioPacket extends VoicePacket {
  readonly kind: "vad.audio";
  readonly audio: Uint8Array;
}

export interface VadSpeechStartedPacket extends VoicePacket {
  readonly kind: "vad.speech_started";
  readonly confidence: number;
}

export interface VadSpeechEndedPacket extends VoicePacket {
  readonly kind: "vad.speech_ended";
}

export interface VadSpeechActivityPacket extends VoicePacket, AsyncPacket {
  readonly kind: "vad.speech_activity";
  readonly isAsync: true;
}

export interface SpeechToTextAudioPacket extends VoicePacket {
  readonly kind: "stt.audio";
  readonly audio: Uint8Array;
  readonly encoding?: AudioEncoding;
}

export interface SttInterimPacket extends VoicePacket {
  readonly kind: "stt.interim";
  readonly text: string;
}

export interface SttPartialPacket extends VoicePacket {
  readonly kind: "stt.partial";
  readonly text: string;
  readonly wordTimings?: readonly WordTiming[];
}

export interface SttResultPacket extends VoicePacket {
  readonly kind: "stt.result";
  readonly text: string;
  readonly confidence: number;
  readonly language?: string;
  readonly provider?: Record<string, unknown>;
  readonly isTurnFinal?: boolean;
}

export interface FinalizeSttPacket extends VoicePacket {
  readonly kind: "stt.finalize";
}

export interface SttFinalizeStatusPacket extends VoicePacket {
  readonly kind: "stt.finalize_status";
  readonly status: "pending" | "settled";
}

export interface SttReconfigurePacket extends VoicePacket {
  readonly kind: "stt.reconfigure";
  readonly partial: SttReconfigurePartial;
}

export interface SttErrorPacket extends VoicePacket, VoiceErrorPacket {
  readonly kind: "stt.error";
  readonly component: "stt";
}

export interface EndOfSpeechAudioPacket extends VoicePacket {
  readonly kind: "eos.audio";
  readonly audio: Uint8Array;
}

export type TurnEndOwner = EndpointingOwner | "timer" | "text";

export type TurnEndReason = "end_of_speech" | "force_finalized" | "typed";

export interface EndOfSpeechPacket extends VoicePacket {
  readonly kind: "eos.turn_complete";
  readonly text: string;
  readonly transcripts: readonly SttResultPacket[];
  readonly endpointingOwner?: TurnEndOwner;
  readonly endpointingReason?: TurnEndReason;
}

export interface InterimEndOfSpeechPacket extends VoicePacket {
  readonly kind: "eos.interim";
  readonly text: string;
}

export interface EndOfSpeechRetractedPacket extends VoicePacket {
  readonly kind: "eos.retracted";
}

export interface UserInputPacket extends VoicePacket {
  readonly kind: "user.input";
  readonly text: string;
  readonly language: string;
}

export type InterruptionSource = "vad" | "word" | "client" | "thinker";

export interface InterruptionDetectedPacket extends VoicePacket {
  readonly kind: "interrupt.detected";
  readonly source: InterruptionSource;
}

export interface InterruptTtsPacket extends VoicePacket {
  readonly kind: "interrupt.tts";
}

export interface InterruptLlmPacket extends VoicePacket {
  readonly kind: "interrupt.llm";
}

export interface InterruptSttPacket extends VoicePacket {
  readonly kind: "interrupt.stt";
}

export interface TurnChangePacket extends VoicePacket {
  readonly kind: "turn.change";
  readonly previousContextId: string;
  readonly reason: string;
}

export interface UserTurnCommittedPacket extends VoicePacket {
  readonly kind: "user.turn_committed";
  readonly turnId: TurnId;
  readonly exchangeId: ExchangeId;
  readonly text: string;
}

export interface AssistantResponseStartedPacket extends VoicePacket {
  readonly kind: "assistant.response_started";
  readonly responseId: ResponseId;
  readonly exchangeId: ExchangeId;
}

export interface AssistantResponseCompletedPacket extends VoicePacket {
  readonly kind: "assistant.response_completed";
  readonly responseId: ResponseId;
  readonly exchangeId: ExchangeId;
  readonly text: string;
}

export interface AssistantResponseInterruptedPacket extends VoicePacket {
  readonly kind: "assistant.response_interrupted";
  readonly responseId: ResponseId;
  readonly exchangeId: ExchangeId;
  readonly playedOutMs: number;
}

export type DtmfDigit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "*" | "#";

export interface DtmfReceivedPacket extends VoicePacket {
  readonly kind: "dtmf.received";
  readonly digit: DtmfDigit;
  readonly provider: "twilio" | "telnyx" | "smartpbx";
  readonly rawDigit: string;
}

export interface DtmfSendPacket extends VoicePacket {
  readonly kind: "dtmf.send";
  readonly digits: string;
}

export type CallTransferMode = "warm" | "cold" | "sip_refer";

export interface CallTransferPacket extends VoicePacket {
  readonly kind: "call.transfer";
  readonly mode: CallTransferMode;
  readonly target: string;
  readonly summary?: string;
  readonly announcement?: string;
}

export interface LlmDeltaPacket extends VoicePacket {
  readonly kind: "llm.delta";
  readonly text: string;
}

export interface LlmResponseDonePacket extends VoicePacket {
  readonly kind: "llm.done";
  readonly text: string;
}

export interface LlmErrorPacket extends VoicePacket, VoiceErrorPacket {
  readonly kind: "llm.error";
  readonly component: "llm" | "bridge" | "iu_ledger";
}

export interface LlmToolCallPacket extends VoicePacket {
  readonly kind: "llm.tool_call";
  readonly toolId: string;
  readonly toolName: string;
  readonly toolArgs: Record<string, unknown>;
}

export interface LlmToolResultPacket extends VoicePacket {
  readonly kind: "llm.tool_result";
  readonly toolId: string;
  readonly toolName: string;
  readonly result: string;
}

export interface LlmClientMessagePacket extends VoicePacket {
  readonly kind: "llm.client_message";
  readonly payload: unknown;
}

export interface ReasoningSuspendedPacket extends VoicePacket {
  readonly kind: "reasoning.suspended";
  readonly runId: string;
  readonly prompt?: string;
  readonly payload: unknown;
}

export interface DelegateQueryPacket extends VoicePacket {
  readonly kind: "delegate.query";
  readonly query: string;
  readonly toolId?: string;
  readonly toolName?: string;
}

export interface DelegateResultPacket extends VoicePacket {
  readonly kind: "delegate.result";
  readonly query: string;
  readonly answer: string;
  readonly durationMs: number;
  readonly grounded: boolean;
  readonly toolId?: string;
  readonly toolName?: string;
  readonly control?: {
    readonly name: string;
    readonly payload: unknown;
  };
  readonly blocked?: {
    readonly userFacingMessage: string;
    readonly payload?: unknown;
  };
}

export interface ReasoningResumePacket extends VoicePacket {
  readonly kind: "reasoning.resume";
  readonly runId: string;
  readonly data: unknown;
}

export interface RealtimeResumptionHandlePacket extends VoicePacket {
  readonly kind: "realtime.resumption_handle";
  readonly handle: string;
}

export interface TextToSpeechTextPacket extends VoicePacket {
  readonly kind: "tts.text";
  readonly text: string;
}

export interface TextToSpeechDonePacket extends VoicePacket {
  readonly kind: "tts.done";
  readonly text: string;
}

export interface TextToSpeechAudioPacket extends VoicePacket {
  readonly kind: "tts.audio";
  readonly audio: Uint8Array;
  readonly encoding?: AudioEncoding;
  readonly sampleRateHz: number;
  readonly provider?: Record<string, unknown>;
}

export interface TextToSpeechEndPacket extends VoicePacket {
  readonly kind: "tts.end";
}

export interface TtsWordTimestamp {
  readonly word: string;
  readonly startMs: number;
  readonly endMs: number;
}

export interface TextToSpeechWordTimestampsPacket extends VoicePacket {
  readonly kind: "tts.word_timestamps";
  readonly words: readonly TtsWordTimestamp[];
}

export interface TtsErrorPacket extends VoicePacket, VoiceErrorPacket {
  readonly kind: "tts.error";
  readonly component: "tts";
}

export interface TextToSpeechPlayoutStartedPacket extends VoicePacket {
  readonly kind: "tts.playout_started";
}

export interface TextToSpeechPlayoutProgressPacket extends VoicePacket {
  readonly kind: "tts.playout_progress";
  readonly playedOutMs: number;
  readonly complete: boolean;
}

export interface RecordUserAudioPacket extends VoicePacket {
  readonly kind: "record.user_audio";
  readonly audio: Uint8Array;
}

export interface RecordAssistantAudioDataPacket extends VoicePacket {
  readonly kind: "record.assistant_audio";
  readonly audio: Uint8Array;
  readonly sampleRateHz: number;
  readonly truncate: false;
}

export interface RecordAssistantAudioTruncatePacket extends VoicePacket {
  readonly kind: "record.assistant_audio";
  readonly audio: Uint8Array;
  readonly truncate: true;
}

export type RecordAssistantAudioPacket = RecordAssistantAudioDataPacket | RecordAssistantAudioTruncatePacket;

export interface InteractionBackchannelPacket extends VoicePacket {
  readonly kind: "interaction.backchannel";
  readonly cue: string;
}

export interface InteractionDuckPacket extends VoicePacket {
  readonly kind: "interaction.duck";
}

export interface InteractionResumePacket extends VoicePacket {
  readonly kind: "interaction.resume";
}

export interface StartIdleTimeoutPacket extends VoicePacket {
  readonly kind: "behavior.idle_timeout_start";
}

export interface StopIdleTimeoutPacket extends VoicePacket {
  readonly kind: "behavior.idle_timeout_stop";
  readonly resetCount: boolean;
}

export interface InjectMessagePacket extends VoicePacket {
  readonly kind: "inject.message";
  readonly text: string;
  readonly mode?: "speak" | "context";
}

export interface DisconnectRequestedPacket extends VoicePacket {
  readonly kind: "session.disconnect";
  readonly reason: string;
  readonly announcement?: string;
}

export interface SessionAnnouncementPacket extends VoicePacket {
  readonly kind: "session.announcement";
  readonly purpose: "sorry" | "repeat" | "goodbye" | "transfer_failed";
  readonly text: string;
}

export interface ModeSwitchRequestedPacket extends VoicePacket {
  readonly kind: "mode.switch_requested";
  readonly mode: "text" | "audio";
}

export interface ModeSwitchCompletedPacket extends VoicePacket {
  readonly kind: "mode.switch_completed";
  readonly mode: "text" | "audio";
}

export interface MessageCreatePacket extends VoicePacket {
  readonly kind: "message.create";
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
}

export interface ConversationMetricPacket extends VoicePacket {
  readonly kind: "metric.conversation";
  readonly name: string;
  readonly value: string;
}

export type AcousticSignal =
  | "prosody"
  | "backchannel"
  | "interruption"
  | "primary_speaker"
  | "echo_rejected"
  | "cadence";

export interface AcousticSignalPacket extends VoicePacket {
  readonly kind: "acoustic.signal";
  readonly signal: AcousticSignal;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export type TurnLocalizationVerdict = "infrastructure" | "conversation" | "none";

export interface TurnLocalizationPacket extends VoicePacket {
  readonly kind: "turn.localization";
  readonly value: TurnLocalizationVerdict;
  readonly infrastructureBreached: boolean;
  readonly conversationFlagged: boolean;
}

export type UsageStage = "llm" | "stt" | "tts";

export interface UsageRecordedPacket extends VoicePacket {
  readonly kind: "usage.recorded";
  readonly stage: UsageStage;
  readonly provider?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly audioSeconds?: number;
  readonly characters?: number;
}

export interface HistoryCompactionPacket extends VoicePacket {
  readonly kind: "history_compaction";
  readonly phase: "started" | "committed";
  readonly beforeMessages: number;
  readonly afterMessages?: number;
}

export type TurnBoundaryKind =
  | "user_started_speaking"
  | "user_stopped_speaking"
  | "agent_thinking"
  | "agent_started_speaking"
  | "agent_audio_done"
  | "interruption";

export interface TurnBoundaryEventPacket extends VoicePacket {
  readonly kind: "obs.turn_boundary";
  readonly boundary: TurnBoundaryKind;
  readonly sessionId: string;
  readonly speechId: string;
  readonly requestId?: string;
  readonly monotonicMs: number;
  readonly provider?: string;
  readonly model?: string;
  readonly region?: string;
  readonly cancelled?: boolean;
}

export interface PipelineErrorPacket extends VoicePacket, VoiceErrorPacket {
  readonly kind: "pipeline.error";
  readonly component: "pipeline";
}

export type InputPacket =
  | UserAudioReceivedPacket
  | UserTextReceivedPacket
  | DenoiseAudioPacket
  | DenoisedAudioPacket
  | VadAudioPacket
  | VadSpeechStartedPacket
  | VadSpeechEndedPacket
  | VadSpeechActivityPacket
  | SpeechToTextAudioPacket
  | SttInterimPacket
  | SttPartialPacket
  | SttResultPacket
  | FinalizeSttPacket
  | SttFinalizeStatusPacket
  | SttReconfigurePacket
  | SttErrorPacket
  | EndOfSpeechAudioPacket
  | EndOfSpeechPacket
  | InterimEndOfSpeechPacket
  | EndOfSpeechRetractedPacket
  | UserInputPacket;

export type InterruptPacket =
  | InterruptionDetectedPacket
  | InterruptTtsPacket
  | InterruptLlmPacket
  | InterruptSttPacket
  | TurnChangePacket;

export type DuplexTimelinePacket =
  | UserTurnCommittedPacket
  | AssistantResponseStartedPacket
  | AssistantResponseCompletedPacket
  | AssistantResponseInterruptedPacket;

export type LlmPacket =
  | LlmDeltaPacket
  | LlmResponseDonePacket
  | LlmErrorPacket
  | LlmToolCallPacket
  | LlmToolResultPacket
  | LlmClientMessagePacket
  | ReasoningSuspendedPacket
  | ReasoningResumePacket;

export type TtsPacket =
  | TextToSpeechTextPacket
  | TextToSpeechDonePacket
  | TextToSpeechAudioPacket
  | TextToSpeechEndPacket
  | TextToSpeechPlayoutStartedPacket
  | TextToSpeechPlayoutProgressPacket
  | TextToSpeechWordTimestampsPacket
  | TtsErrorPacket;

export type AnyErrorPacket =
  | SttErrorPacket
  | TtsErrorPacket
  | LlmErrorPacket
  | PipelineErrorPacket
  | InitializationFailedPacket;

export type ObservabilityPacket =
  | ConversationMetricPacket
  | TurnBoundaryEventPacket
  | UsageRecordedPacket
  | AcousticSignalPacket
  | TurnLocalizationPacket
  | HistoryCompactionPacket;

export type DelegatePacket = DelegateQueryPacket | DelegateResultPacket;

export interface PacketKindMap {
  "init.step_completed": InitStepCompletedPacket;
  "init.failed": InitializationFailedPacket;
  "init.completed": InitializationCompletedPacket;
  "user.audio_received": UserAudioReceivedPacket;
  "user.text_received": UserTextReceivedPacket;
  "denoise.audio": DenoiseAudioPacket;
  "denoise.result": DenoisedAudioPacket;
  "vad.audio": VadAudioPacket;
  "vad.speech_started": VadSpeechStartedPacket;
  "vad.speech_ended": VadSpeechEndedPacket;
  "vad.speech_activity": VadSpeechActivityPacket;
  "stt.audio": SpeechToTextAudioPacket;
  "stt.interim": SttInterimPacket;
  "stt.partial": SttPartialPacket;
  "stt.result": SttResultPacket;
  "stt.finalize": FinalizeSttPacket;
  "stt.finalize_status": SttFinalizeStatusPacket;
  "stt.reconfigure": SttReconfigurePacket;
  "stt.error": SttErrorPacket;
  "eos.audio": EndOfSpeechAudioPacket;
  "eos.turn_complete": EndOfSpeechPacket;
  "eos.interim": InterimEndOfSpeechPacket;
  "eos.retracted": EndOfSpeechRetractedPacket;
  "user.input": UserInputPacket;
  "interrupt.detected": InterruptionDetectedPacket;
  "interrupt.tts": InterruptTtsPacket;
  "interrupt.llm": InterruptLlmPacket;
  "interrupt.stt": InterruptSttPacket;
  "turn.change": TurnChangePacket;
  "user.turn_committed": UserTurnCommittedPacket;
  "assistant.response_started": AssistantResponseStartedPacket;
  "assistant.response_completed": AssistantResponseCompletedPacket;
  "assistant.response_interrupted": AssistantResponseInterruptedPacket;
  "dtmf.received": DtmfReceivedPacket;
  "dtmf.send": DtmfSendPacket;
  "call.transfer": CallTransferPacket;
  "llm.delta": LlmDeltaPacket;
  "llm.done": LlmResponseDonePacket;
  "llm.error": LlmErrorPacket;
  "llm.tool_call": LlmToolCallPacket;
  "llm.tool_result": LlmToolResultPacket;
  "llm.client_message": LlmClientMessagePacket;
  "reasoning.suspended": ReasoningSuspendedPacket;
  "delegate.query": DelegateQueryPacket;
  "delegate.result": DelegateResultPacket;
  "reasoning.resume": ReasoningResumePacket;
  "realtime.resumption_handle": RealtimeResumptionHandlePacket;
  "tts.text": TextToSpeechTextPacket;
  "tts.done": TextToSpeechDonePacket;
  "tts.audio": TextToSpeechAudioPacket;
  "tts.end": TextToSpeechEndPacket;
  "tts.word_timestamps": TextToSpeechWordTimestampsPacket;
  "tts.error": TtsErrorPacket;
  "tts.playout_started": TextToSpeechPlayoutStartedPacket;
  "tts.playout_progress": TextToSpeechPlayoutProgressPacket;
  "record.user_audio": RecordUserAudioPacket;
  "record.assistant_audio": RecordAssistantAudioPacket;
  "interaction.backchannel": InteractionBackchannelPacket;
  "interaction.duck": InteractionDuckPacket;
  "interaction.resume": InteractionResumePacket;
  "behavior.idle_timeout_start": StartIdleTimeoutPacket;
  "behavior.idle_timeout_stop": StopIdleTimeoutPacket;
  "inject.message": InjectMessagePacket;
  "session.disconnect": DisconnectRequestedPacket;
  "session.announcement": SessionAnnouncementPacket;
  "mode.switch_requested": ModeSwitchRequestedPacket;
  "mode.switch_completed": ModeSwitchCompletedPacket;
  "message.create": MessageCreatePacket;
  "metric.conversation": ConversationMetricPacket;
  "acoustic.signal": AcousticSignalPacket;
  "turn.localization": TurnLocalizationPacket;
  "usage.recorded": UsageRecordedPacket;
  "history_compaction": HistoryCompactionPacket;
  "obs.turn_boundary": TurnBoundaryEventPacket;
  "pipeline.error": PipelineErrorPacket;
  "vad.error": VoiceErrorPacket;
}

export type PacketByKind<K extends string> = K extends keyof PacketKindMap ? PacketKindMap[K] : VoicePacket;

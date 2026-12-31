import type { IncrementalUnit, IncrementalUnitId } from "./incremental-unit.js";
import {
  InMemoryIuLedger,
  type IuLedger,
  type IuLedgerAnomaly,
} from "./iu-ledger.js";
import {
  buildTranscriptView,
  type TranscriptMessage,
  type TranscriptViews,
  iuStorageKey,
} from "./transcript-views.js";
import { appendVoiceText } from "./voice-text.js";

export type { TranscriptMessage, TranscriptViews } from "./transcript-views.js";

export const IU_LEDGER_CONFIG_KEY = "iu_ledger";

export class TurnSegmentation {
  readonly ledger: InMemoryIuLedger;
  private readonly epochByContext = new Map<string, number>();
  private turnEpochCounter = 0;
  private readonly transcriptTextByKey = new Map<string, string>();
  private readonly userCommittedByKey = new Map<string, string>();
  private readonly userLiveByKey = new Map<string, string>();
  private readonly userPendingFinalByKey = new Map<string, boolean>();
  private readonly openUserTurns = new Set<string>();
  private readonly transcriptSequence: IncrementalUnitId[] = [];

  constructor(onAnomaly: (a: IuLedgerAnomaly) => void) {
    this.ledger = new InMemoryIuLedger(onAnomaly);
  }

  beginTurn(contextId: string): void {
    if (this.openUserTurns.has(contextId)) return;
    this.turnEpochCounter += 1;
    this.epochByContext.set(contextId, this.turnEpochCounter);
    this.clearUserTranscriptAccumulation(contextId);
  }

  userIuId(contextId: string): IncrementalUnitId {
    return { contextId, iuId: contextId, epoch: this.epochFor(contextId) };
  }

  assistantIuId(contextId: string): IncrementalUnitId {
    return { contextId, iuId: `${contextId}#assistant`, epoch: this.epochFor(contextId) };
  }

  onSttPartial(contextId: string): IncrementalUnitId {
    const id = this.userIuId(contextId);
    this.ledger.add({ id, kind: "user_turn", state: "hypothesized" });
    this.ensureTranscriptSequence(id);
    return id;
  }

  onSttResult(contextId: string): void {
    this.userPendingFinalByKey.set(iuStorageKey(this.userIuId(contextId)), true);
    this.ledger.commit(this.userIuId(contextId));
  }

  onAssistantResponseStart(contextId: string): IncrementalUnitId {
    const id = this.assistantIuId(contextId);
    if (!this.ledger.get(id)) this.ledger.add({ id, kind: "assistant_response", state: "hypothesized" });
    this.ensureTranscriptSequence(id);
    return id;
  }

  onPlayoutComplete(contextId: string): void {
    const id = this.assistantIuId(contextId);
    if (this.ledger.get(id)?.state === "hypothesized") {
      this.ledger.commit(id);
    }
  }

  onAssistantBargeIn(contextId: string, playedMs: number): void {
    const id = this.assistantIuId(contextId);
    const iu = this.ledger.get(id);
    if (!iu) return;
    const prefix = { ms: playedMs };
    if (iu.state === "hypothesized") {
      this.ledger.commit(id, prefix);
    } else if (iu.state === "committed") {
      iu.committedPrefix = prefix;
    }
  }

  userTranscript(contextId: string): string {
    return this.transcriptTextByKey.get(iuStorageKey(this.userIuId(contextId))) ?? "";
  }

  recordUserTranscript(contextId: string, text: string): void {
    const id = this.userIuId(contextId);
    const key = iuStorageKey(id);
    if (this.userPendingFinalByKey.get(key)) {
      this.appendUserCommitted(key, text);
      if (this.userCommittedByKey.get(key)) this.openUserTurns.add(contextId);
      this.userPendingFinalByKey.set(key, false);
      this.userLiveByKey.set(key, "");
    } else if (!this.isDuplicateUserFinal(key, text)) {
      this.userLiveByKey.set(key, text);
    }
    this.syncUserTranscriptDisplay(key);
    this.ensureTranscriptSequence(id);
  }

  completeUserTurn(contextId: string, turnText: string): void {
    const id = this.userIuId(contextId);
    const key = iuStorageKey(id);
    const committed = this.userCommittedByKey.get(key) ?? "";
    const complete = normalizeSpaces(turnText);
    if (complete && !normalizeSpaces(committed).includes(complete)) this.userCommittedByKey.set(key, complete);
    this.userPendingFinalByKey.set(key, false);
    this.userLiveByKey.set(key, "");
    this.syncUserTranscriptDisplay(key);
    this.ensureTranscriptSequence(id);
    this.endUserTurn(contextId);
  }

  withdrawUserTurn(contextId: string): void {
    const id = this.onSttPartial(contextId);
    const key = iuStorageKey(id);
    this.ledger.revoke(id);
    this.transcriptSequence.splice(this.transcriptSequence.findIndex((entry) => iuStorageKey(entry) === key), 1);
    this.endUserTurn(contextId);
  }

  endUserTurn(contextId: string): void {
    this.openUserTurns.delete(contextId);
  }

  appendAssistantTranscript(contextId: string, delta: string): void {
    const id = this.assistantIuId(contextId);
    const key = iuStorageKey(id);
    this.transcriptTextByKey.set(key, (this.transcriptTextByKey.get(key) ?? "") + delta);
    this.ensureTranscriptSequence(id);
  }

  setAssistantTranscript(contextId: string, text: string): void {
    this.onAssistantResponseStart(contextId);
    const id = this.assistantIuId(contextId);
    this.transcriptTextByKey.set(iuStorageKey(id), text);
    this.ensureTranscriptSequence(id);
  }

  setAssistantHeardPrefix(contextId: string, heardText: string, playedMs: number, cutShort: boolean): void {
    const id = this.assistantIuId(contextId);
    this.transcriptTextByKey.set(iuStorageKey(id), heardText);
    this.ensureTranscriptSequence(id);
    const iu = this.ledger.get(id);
    if (!iu) return;
    iu.committedPrefix = { ms: playedMs, chars: heardText.length, cutShort };
  }

  speculativeTranscript(contextId?: string): readonly TranscriptMessage[] {
    return buildTranscriptView(
      this.ledger,
      this.transcriptSequence,
      this.transcriptTextByKey,
      contextId,
      (state) => state === "hypothesized" || state === "committed",
    );
  }

  committedTranscript(contextId?: string): readonly TranscriptMessage[] {
    return buildTranscriptView(
      this.ledger,
      this.transcriptSequence,
      this.transcriptTextByKey,
      contextId,
      (state) => state === "committed",
    );
  }

  asTranscriptViews(): TranscriptViews {
    return {
      speculativeTranscript: (contextId) => this.speculativeTranscript(contextId),
      committedTranscript: (contextId) => this.committedTranscript(contextId),
    };
  }

  private epochFor(contextId: string): number {
    let epoch = this.epochByContext.get(contextId);
    if (epoch === undefined) {
      epoch = ++this.turnEpochCounter;
      this.epochByContext.set(contextId, epoch);
    }
    return epoch;
  }

  private ensureTranscriptSequence(id: IncrementalUnitId): void {
    const key = iuStorageKey(id);
    if (this.transcriptSequence.some((entry) => iuStorageKey(entry) === key)) return;
    this.transcriptSequence.push({ ...id });
  }

  private clearUserTranscriptAccumulation(contextId: string): void {
    const prefix = `${contextId}\0`;
    for (const key of [...this.userCommittedByKey.keys()]) {
      if (key.startsWith(prefix)) this.userCommittedByKey.delete(key);
    }
    for (const key of [...this.userLiveByKey.keys()]) {
      if (key.startsWith(prefix)) this.userLiveByKey.delete(key);
    }
    for (const key of [...this.userPendingFinalByKey.keys()]) {
      if (key.startsWith(prefix)) this.userPendingFinalByKey.delete(key);
    }
  }

  private appendUserCommitted(key: string, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const committed = this.userCommittedByKey.get(key) ?? "";
    if (committed === trimmed || committed.endsWith(` ${trimmed}`) || committed.endsWith(trimmed)) return;
    this.userCommittedByKey.set(key, restates(trimmed, committed) ? trimmed : appendVoiceText(committed, trimmed));
  }

  private isDuplicateUserFinal(key: string, text: string): boolean {
    const live = this.userLiveByKey.get(key) ?? "";
    if (live === text) return true;
    const committed = this.userCommittedByKey.get(key) ?? "";
    const trimmed = text.trim();
    if (!live && trimmed && (committed === trimmed || committed.endsWith(` ${trimmed}`))) return true;
    return false;
  }

  private syncUserTranscriptDisplay(key: string): void {
    const committed = this.userCommittedByKey.get(key) ?? "";
    const live = this.userLiveByKey.get(key) ?? "";
    this.transcriptTextByKey.set(key, live ? appendVoiceText(committed, live) : committed);
  }
}

function normalizeSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function restates(text: string, committed: string): boolean {
  return committed !== "" && text.startsWith(committed) && !/^[\p{L}\p{N}]/u.test(text.slice(committed.length));
}

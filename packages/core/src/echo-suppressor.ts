import { BandLevels, HOP_MS, likeness, louderBy, type Levels } from "./audio/band-levels.js";
import { g711ToPcm16Bytes } from "./audio/g711.js";
import { pcm16BytesToSamples } from "./audio/pcm.js";
import type { AudioFrameView, AudioProcessor } from "./media-plane.js";

const LONGEST_DELAY_MS = 600;
const EARLIEST_ECHO_MS = 100;
const DELAY_DRIFT_MS = 60;
const LONGEST_STALL_MS = 1_000;
const FIRST_LOOK_HOPS = 50;
const SECOND_LOOK_HOPS = 80;
const SHORTEST_WORD_HOPS = 8;
const PAUSE_HOPS = 20;
const LEAD_IN_HOPS = 10;
const LOUDER_THAN_ROOM_DB = 8;
const ROOM_RISE_DB_PER_HOP = 0.02;
const LIKE_AT_KNOWN_DELAY = 0.5;
const LIKE_AT_ANY_DELAY = 0.68;
const CERTAINLY_LIKE = 0.8;
const MAYBE_LIKE = 0.55;
const LOUDER_THAN_ECHO_DB = 6;
const CONFIRM_AFTER_MS = 300;
const LOUD_SPEECH_DB = 55;
const USUAL_DELAY_MS = 150;
const NO_ECHO_HOPS = 200;
const REPLIES_REMEMBERED = 3;
const REPORTS_COMPARED = 5;

interface Reply {
  readonly contextId: string;
  readonly meter: BandLevels;
  readonly levels: Levels[];
  readonly reportedStartsMs: number[];
  startedAtMs: number;
  stoppedAtMs: number;
}

interface Hop {
  readonly atMs: number;
  readonly levels: Levels;
  readonly isLoud: boolean;
}

interface Match {
  readonly like: number;
  readonly gainDb: number;
  readonly delayMs: number;
  readonly atMs: number;
}

interface Lag {
  readonly streamMs: number;
  readonly lagMs: number;
}

type Verdict = "echo" | "caller" | "unsure";

export class EchoSuppressor implements AudioProcessor {
  readonly name = "echo-suppressor";
  private readonly replies: Reply[] = [];
  private meter: BandLevels | null = null;
  private hops: Hop[] = [];
  private held: Int16Array = new Int16Array(0);
  private streamMs = 0;
  private lags: Lag[] = [];
  private clockMs = 0;
  private roomDb = Infinity;
  private path: Match | null = null;
  private candidate: Match | null = null;
  private isCallerSpeaking = false;
  private hopsWithoutEcho = 0;

  noteAgentAudio({ contextId, bytes, encoding, sampleRateHz }: Readonly<AudioFrameView>, nowMs: number): void {
    let reply = this.replies.find((known) => known.contextId === contextId);
    if (!reply) {
      reply = { contextId, meter: new BandLevels(sampleRateHz), levels: [], reportedStartsMs: [], startedAtMs: nowMs, stoppedAtMs: Infinity };
      this.replies.push(reply);
      if (this.replies.length > REPLIES_REMEMBERED) this.replies.shift();
    }
    reply.startedAtMs += Math.max(0, nowMs - endOf(reply));
    const { levels } = reply;
    reply.meter.push(pcm16BytesToSamples(g711ToPcm16Bytes(bytes, encoding)), (hop) => levels.push(hop));
  }

  notePlayed(contextId: string, playedOutMs: number, nowMs: number): void {
    const reply = this.replies.find((known) => known.contextId === contextId);
    if (!reply || playedOutMs >= reply.levels.length * HOP_MS) return;
    reply.reportedStartsMs.push((this.streamMs > 0 ? this.clockMs : nowMs) - playedOutMs);
    reply.startedAtMs = median(reply.reportedStartsMs.slice(-REPORTS_COMPARED));
  }

  noteStopped(contextId: string, nowMs: number): void {
    const reply = this.replies.find((known) => known.contextId === contextId);
    if (reply) reply.stoppedAtMs = Math.min(reply.stoppedAtMs, nowMs);
  }

  process(frame: AudioFrameView): AudioFrameView {
    if (frame.encoding !== "pcm_s16le") return frame;
    const samples = pcm16BytesToSamples(frame.bytes);
    this.listen(samples, frame.sampleRateHz, frame.timestampMs);

    const mayEcho = this.mayEcho(this.clockMs);
    if (!mayEcho && this.held.length === 0) return frame;
    if (this.hearsNoEcho()) {
      this.held = new Int16Array(0);
      return frame;
    }
    if (this.isCallerSpeaking) {
      this.isCallerSpeaking = !this.hasPaused();
      return frame;
    }

    this.held = joined(this.held, samples);
    const verdict = mayEcho ? this.judge() : this.judgeWord(0);
    const kept = verdict === "echo" ? FIRST_LOOK_HOPS : SECOND_LOOK_HOPS + LEAD_IN_HOPS;
    this.held = this.held.slice(-Math.round((kept * HOP_MS * frame.sampleRateHz) / 1_000));
    if (verdict !== "caller") {
      if (!mayEcho) this.held = new Int16Array(0);
      frame.bytes = new Uint8Array(frame.bytes.byteLength);
      return frame;
    }
    this.isCallerSpeaking = true;
    const sound = this.sinceCallerBegan(frame.sampleRateHz, samples.length);
    this.held = new Int16Array(0);
    frame.bytes = new Uint8Array(sound.buffer, sound.byteOffset, sound.byteLength);
    return frame;
  }

  private listen(samples: Int16Array, sampleRateHz: number, arrivedAtMs: number): void {
    if (this.meter?.sampleRateHz !== sampleRateHz) this.meter = new BandLevels(sampleRateHz);
    const durationMs = (samples.length * 1_000) / sampleRateHz;
    this.streamMs += durationMs;
    this.lags = this.lags.filter(({ streamMs }) => streamMs > this.streamMs - LONGEST_STALL_MS);
    this.lags.push({ streamMs: this.streamMs, lagMs: arrivedAtMs - this.streamMs });
    this.clockMs = this.streamMs + Math.min(...this.lags.map(({ lagMs }) => lagMs));
    let atMs = this.clockMs - durationMs;
    this.meter.push(samples, (levels, loudnessDb) => {
      atMs += HOP_MS;
      this.roomDb = Math.min(this.roomDb + ROOM_RISE_DB_PER_HOP, loudnessDb);
      const isLoud = loudnessDb > this.roomDb + LOUDER_THAN_ROOM_DB;
      if (!isLoud && Math.max(...this.agentLevelsAt(atMs - USUAL_DELAY_MS)) > LOUD_SPEECH_DB) this.hopsWithoutEcho += 1;
      this.hops.push({ atMs, levels, isLoud });
    });
    this.hops = this.hops.slice(-(SECOND_LOOK_HOPS + LEAD_IN_HOPS));
  }

  private hearsNoEcho(): boolean {
    if (this.hopsWithoutEcho < NO_ECHO_HOPS) return false;
    const burst = this.burst();
    if (this.held.length > 0) return burst.length === 0;
    return burst.length < SECOND_LOOK_HOPS || this.compare(burst, CERTAINLY_LIKE) !== "echo";
  }

  private judge(): Verdict {
    if (this.hasPaused()) return this.judgeWord(PAUSE_HOPS);
    const burst = this.burst();
    if (burst.length < FIRST_LOOK_HOPS) return "unsure";
    const verdict = this.compare(burst.slice(-FIRST_LOOK_HOPS));
    if (verdict === "echo" || (this.path && this.compare(burst) === "echo")) return "echo";
    return burst.length < SECOND_LOOK_HOPS ? verdict : "caller";
  }

  private compare(hops: readonly Hop[], atLeast = 0): Verdict {
    const isLong = hops.length >= FIRST_LOOK_HOPS;
    if (this.path) {
      const near = this.bestMatch(hops, this.path.delayMs - DELAY_DRIFT_MS, this.path.delayMs + DELAY_DRIFT_MS);
      if (near.like >= Math.max(LIKE_AT_KNOWN_DELAY, atLeast)) return this.accept(near, isLong);
      if (!isLong) return "caller";
    }
    const match = this.bestMatch(hops, -EARLIEST_ECHO_MS, LONGEST_DELAY_MS);
    if (match.like >= Math.max(isLong ? LIKE_AT_ANY_DELAY : CERTAINLY_LIKE, atLeast)) return this.accept(match, isLong);
    return match.like >= MAYBE_LIKE ? "unsure" : "caller";
  }

  private accept(match: Match, isLong: boolean): Verdict {
    const isLouder = this.path !== null && match.gainDb >= this.path.gainDb + LOUDER_THAN_ECHO_DB;
    if (isLouder && match.like < CERTAINLY_LIKE) return "caller";
    if (isLong && (isLouder || !this.path) && this.isRepeated(match)) this.path = match;
    else if (isLouder) return "caller";
    this.hopsWithoutEcho = 0;
    return "echo";
  }

  private isRepeated(match: Match): boolean {
    const { candidate } = this;
    const isSameDelay = candidate !== null && Math.abs(candidate.delayMs - match.delayMs) <= DELAY_DRIFT_MS;
    const isRepeated = isSameDelay && match.atMs - candidate.atMs >= CONFIRM_AFTER_MS;
    if (isRepeated) this.candidate = null;
    else if (!isSameDelay) this.candidate = match;
    return isRepeated;
  }

  private bestMatch(hops: readonly Hop[], fromMs: number, toMs: number): Match {
    const heard = hops.map(({ levels }) => levels);
    const startMs = hops[0]!.atMs - LONGEST_DELAY_MS;
    const agent = Array.from({ length: hops.length + (LONGEST_DELAY_MS + EARLIEST_ECHO_MS) / HOP_MS }, (_, index) =>
      this.agentLevelsAt(startMs + index * HOP_MS),
    );
    const offset = (delayMs: number): number => Math.round((LONGEST_DELAY_MS - delayMs) / HOP_MS);
    let found = { like: -1, delayMs: 0 };
    for (let delayMs = Math.max(fromMs, -EARLIEST_ECHO_MS); delayMs <= Math.min(toMs, LONGEST_DELAY_MS); delayMs += HOP_MS) {
      const like = likeness(heard, agent, offset(delayMs));
      if (like > found.like) found = { like, delayMs };
    }
    return { ...found, gainDb: louderBy(heard, agent, offset(found.delayMs)), atMs: hops.at(-1)!.atMs };
  }

  private agentLevelsAt(atMs: number): Levels {
    for (const reply of this.replies) {
      if (atMs < reply.startedAtMs || atMs >= endOf(reply)) continue;
      return reply.levels[Math.floor((atMs - reply.startedAtMs) / HOP_MS)] ?? BandLevels.silence;
    }
    return BandLevels.silence;
  }

  private mayEcho(atMs: number): boolean {
    return this.replies.some((reply) => atMs >= reply.startedAtMs - EARLIEST_ECHO_MS && atMs < endOf(reply) + LONGEST_DELAY_MS);
  }

  private hasPaused(): boolean {
    return this.hops.length >= PAUSE_HOPS && this.hops.slice(-PAUSE_HOPS).every(({ isLoud }) => !isLoud);
  }

  private judgeWord(pauseHops: number): Verdict {
    const burst = this.burst();
    const word = burst.slice(0, burst.length - pauseHops);
    if (word.filter(({ isLoud }) => isLoud).length < SHORTEST_WORD_HOPS) return "unsure";
    if (this.compare(word) !== "echo") return "caller";
    this.hops = [];
    return "echo";
  }

  private burst(): readonly Hop[] {
    const first = this.hops.findIndex(({ isLoud }) => isLoud);
    return first < 0 ? [] : this.hops.slice(first);
  }

  private sinceCallerBegan(sampleRateHz: number, newest: number): Int16Array {
    const hops = this.burst().length + LEAD_IN_HOPS;
    return this.held.slice(-Math.max(newest, Math.round((hops * HOP_MS * sampleRateHz) / 1_000)));
  }
}

function endOf({ startedAtMs, levels, stoppedAtMs }: Reply): number {
  return Math.min(startedAtMs + levels.length * HOP_MS, stoppedAtMs);
}

function median(values: readonly number[]): number {
  return [...values].sort((a, b) => a - b)[(values.length - 1) >> 1]!;
}

function joined(a: Int16Array, b: Int16Array): Int16Array {
  const both = new Int16Array(a.length + b.length);
  both.set(a);
  both.set(b, a.length);
  return both;
}

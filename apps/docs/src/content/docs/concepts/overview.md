---
title: How Syrinx works
description: The design behind Syrinx — sessions, the media plane, the packet bus, turn detection, interruption and Node/Workers parity.
---

This page explains how Syrinx is built and why. For step-by-step work, see [Build a voice agent](/guides/building-a-voice-agent/).

## One session per conversation

`VoiceAgentSession`, from `@kuralle-syrinx/core`, runs one conversation. You give it plugins for each stage and it connects them.

A plugin implements the `VoicePlugin` interface. It subscribes to the packets it needs and emits the packets the next stage expects. This is why you can replace Deepgram with ElevenLabs without touching the rest of the session.

The session itself opens no network connection to the caller. A transport, such as `createVoiceWebSocketServer`, feeds it audio and plays its output.

## Two lanes: media and control

A voice engine moves two very different things. Audio frames arrive every 20 ms and must never wait. Control events are rare and may need slow work, such as a database call. Syrinx keeps them apart.

**`MediaPlane`** is the audio lane, available as `session.media`. It is synchronous. Each frame passes through your processors and then to each sink, in order, in one call. Nothing is awaited, so a slow handler cannot delay audio.

**`PipelineBus`** is the control lane, available as `session.bus`. It carries typed packets such as `stt.result`, `llm.delta` and `interrupt.tts`. It has four routes:

| Route | Carries |
|---|---|
| `Route.Critical` | Interruptions and errors. Always delivered first |
| `Route.Media` | Audio packets for plugins and observers |
| `Route.Main` | Transcripts, replies and turn events |
| `Route.Background` | Metrics, usage and other work that can wait |

The trade-off is strictness. A `MediaPlane` processor cannot be async, and it must not keep a reference to a frame after it returns, because the buffer is reused.

## A cascade turn, step by step

```text
caller audio → user.audio_received → stt.audio → STT plugin
  → stt.result → eos.turn_complete → ReasoningBridge
  → llm.delta → tts.text → TTS plugin
  → tts.audio → transport → caller
```

The stages overlap. The reasoner streams words while the TTS plugin is already speaking the first ones.

## Three layers decide when a turn ends

Ending a turn too early cuts the caller off. Ending it too late feels slow. No single signal is right every time, so Syrinx combines up to three.

1. **Voice activity.** `SileroVADPlugin` from `@kuralle-syrinx/silero-vad` detects speech and silence. It runs Silero VAD v5 in pure WebAssembly on Node and Workers.
2. **A turn decision.** One component owns the end of the turn. You choose it with `endpointingOwner`:
   - `'provider_stt'`: the STT provider decides. Deepgram Flux does this from meaning, not only silence.
   - `'smart_turn'`: a turn model decides, such as `TurnDetectorPlugin` from `@kuralle-syrinx/turn-detector`.
   - `'timer'`: another component, such as a realtime model, owns turns.
3. **A marker from the reasoner.** With turn-completion tagging on, the model starts its reply with a marker. It says whether the caller finished, paused briefly or asked for time. Syrinx removes the marker and holds the reply when the caller is not done.

Layers 1 and 3 are optional. Enable layer 3 with the `turnCompletionTagging` option of `ReasoningBridge`. It costs no extra model call, but it depends on the model following an instruction.

You can also replace the rules with an `InteractionPolicy`. `VapInteractionPolicy` from `@kuralle-syrinx/vap` predicts turn changes continuously from both speakers' audio.

## Interruption keeps what the caller heard

Synthesis runs faster than speech. When the caller interrupts, the agent may have generated ten seconds of audio and played two. If the history kept all ten, the model would believe it had said things the caller never heard.

`PlayoutLedger` solves this. It records the text sent to TTS, the audio produced, word timestamps when the provider sends them, and the playback position reported by the transport. On interruption it returns the part that was heard, with a precision label:

| Precision | Meaning |
|---|---|
| `exact` | Word timestamps cover everything that played |
| `bounded` | Word timestamps exist but do not cover all played audio |
| `estimated` | No timestamps. Worked out from the share of the reply that played, or from a normal speaking rate while the reply is still being made. Cut at a word |
| `unavailable` | Not enough information |

ElevenLabs and Cartesia send word timestamps, so they can give `exact` results.

## Native duplex: two timelines

In a cascade, one turn follows another. A realtime speech-to-speech model does not work that way. The caller can finish a sentence, and start the next, while the model is still answering the first.

Forcing that into one turn number loses information. `RealtimeBridge` from `@kuralle-syrinx/realtime` therefore tracks two timelines:

- **User timeline:** `user.turn_committed`, identified by a `TurnId`.
- **Assistant timeline:** `assistant.response_started`, `assistant.response_completed` and `assistant.response_interrupted`, identified by a `ResponseId`.

An `ExchangeId` links a response to the user turn it answers.

## Phone audio without transcoding

Phone networks use μ-law or A-law at 8 kHz. Converting to 16 kHz PCM and back costs CPU time and adds nothing.

At the start of a call, the transport calls `session.negotiateMediaRoute`. If the carrier's format matches what the provider accepts, frames pass through unchanged. Each direction is decided separately.

Syrinx falls back to PCM16 when something needs to read or change the samples. Examples are Silero VAD, a user-audio recorder, background audio and loudness processing. In those sessions, configure STT for PCM16, because Syrinx decodes the caller's audio before STT sees it. TTS output is decoded for you. Set `mediaPassthrough: false` on the session to turn it off.

## The same engine on Node and Workers

Node servers and Cloudflare Workers differ in sockets, timers and storage. Syrinx isolates those three differences and shares everything else.

| Concern | Node.js | Cloudflare Workers |
|---|---|---|
| Provider sockets | `createNodeWsSocket` from `@kuralle-syrinx/ws/node` | `createWorkersSocket` from `@kuralle-syrinx/ws/workers` |
| Caller transport | `createVoiceWebSocketServer` and the carrier servers | `withVoice(Agent, options)` from `@kuralle-syrinx/cf-agents` |
| Conversation host | A process with many sessions | One Durable Object per conversation |

Resampling, G.711, G.722, Opus and Silero VAD run from the same `.wasm` files on both. The browser and telephony protocol code is also shared, so a call behaves the same on either host. SmartPBX is the exception: its transport is Node only.

## Where the time goes

The number that matters is the time from the caller's last word to the agent's first sound. Each cascade turn emits a `turn_latency` event that splits this time into endpointing, model, text aggregation, TTS and queueing. See [Observability](/reference/observability/).

Two features trade extra cost for less waiting:

- **Speculative generation.** With `speculative: true` on `ReasoningBridge`, the model starts on an early end-of-turn signal. Syrinx discards the draft if the caller continues.
- **Hedging.** `HedgedReasoner` starts a second model when the first is slow, and keeps the first one to answer.

## Related pages

- [Architecture reference](/reference/architecture/)
- [Packet reference](/reference/packets/)
- [Failover and resilience](/guides/failover-and-resilience/)

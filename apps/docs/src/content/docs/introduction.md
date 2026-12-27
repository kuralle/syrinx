---
title: Introduction
description: What Syrinx 7.0.0 is, the three pipeline shapes it supports, and which page to read next.
---

Syrinx is an open-source TypeScript voice engine. You use it to build agents that people talk to from a browser or a phone.

Syrinx handles the parts that are hard to get right: audio transport, telephony, provider sockets, turn detection and interruption. You bring the providers and the agent that decides what to say.

The same agent code runs on a Node.js server and on Cloudflare Workers. All packages are on npm under `@kuralle-syrinx/*`, released together at version `7.0.0`.

## What Syrinx does

- **Transport.** Resumable WebSocket audio for browsers, media streams for Twilio, Telnyx and SmartPBX, and a WebRTC path.
- **Media.** A WebAssembly kernel resamples and converts audio. When a carrier and a provider share a codec, frames pass through without transcoding.
- **Turn-taking.** Voice activity, a turn model or your STT provider, and an optional marker from the reasoner decide when the caller has finished.
- **Interruption.** When the caller talks over the agent, Syrinx stops the audio and keeps only what the caller heard in the history.
- **Failover.** A pool moves a live call to the next provider when one fails.
- **Metering.** Every STT, LLM and TTS call reports usage that you can price and cap.

## Choose a pipeline

Every pipeline runs inside a `VoiceAgentSession` from `@kuralle-syrinx/core`.

| Pipeline | How it works | Choose it when |
|---|---|---|
| **Cascade** | Speech-to-text, then your reasoner, then text-to-speech | You want to pick the best provider for each stage |
| **Realtime** | One speech-to-speech model hears and speaks | You want the lowest latency and the least wiring |
| **Half-cascade** | A realtime model writes text and a separate TTS provider speaks it | You want a realtime model with a specific voice or language |

## Terms used in these docs

| Term | Meaning |
|---|---|
| **Session** | One conversation: a `VoiceAgentSession` |
| **Plugin** | A pipeline stage, such as STT or TTS, that implements `VoicePlugin` |
| **Reasoner** | The LLM or agent that decides what to say. It implements `Reasoner` |
| **Transport** | The host that moves audio between the caller and the session |
| **Packet** | A typed message on the session's `PipelineBus` |

## Where to go next

- **Learn:** build your first agent with the [Quickstart](/getting-started/quickstart/).
- **Understand:** read [How Syrinx works](/concepts/overview/).
- **Do:** [build a voice agent](/guides/building-a-voice-agent/) or [deploy on Cloudflare](/guides/deploy-on-cloudflare/).
- **Look up:** see [Providers](/providers/overview/) and the [packet reference](/reference/packets/).

Coding agents can start from [`llms.txt`](https://syrinx.asyncdot.com/llms.txt), an index of every page and package.

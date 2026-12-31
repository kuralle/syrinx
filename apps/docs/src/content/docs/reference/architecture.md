---
title: Architecture
description: The packages, layers, routes and media plane of the Syrinx voice engine, and the rules that hold everywhere.
---

This page describes how Syrinx is put together. For the ideas behind it, read [How Syrinx works](/concepts/overview/).

## Layers

```text
Caller
  |
Transport    browser-client, server-websocket, cf-agents
  |
Session      core: VoiceAgentSession, PipelineBus, MediaPlane, PlayoutLedger
  |
Plugins      stt | vad | eos | bridge | tts | realtime
  |
Engines      stt-core, tts-core, realtime, ws
  |
Provider     Deepgram, Cartesia, ElevenLabs, OpenAI, Gemini, Grok, Google
```

Each layer talks only to the ones next to it. A provider plugin knows nothing about the transport, and a transport knows nothing about the provider.

## Packages

All packages share one version number. Install the same version of each. The scope is `@kuralle-syrinx`, except for `create-syrinx-agent`.

| Group | Packages |
|---|---|
| Engine | `core`, `media-wasm`, `ws` |
| Provider engines | `stt-core`, `tts-core`, `realtime` |
| Providers | `deepgram`, `cartesia`, `elevenlabs`, `google`, `gemini`, `grok`, `openai-tts` |
| Turn taking | `silero-vad`, `turn-detector`, `vap` |
| Caller audio | `voice-isolation` |
| Reasoners | `aisdk`, `kuralle`, `mastra` |
| Transports and hosts | `server-websocket`, `cf-agents`, `browser-client` |
| Reference Workers | `server-workers`, `server-workers-mastra` |
| Recording | `recorder` |
| Checks | `guardrails` |
| Tools | `cli`, `create-syrinx-agent`, `test` |

## The packet bus

`PipelineBus` carries every event as a typed packet. Each packet has a `kind`, a `contextId` and a `timestampMs`.

| Route | Carries | Queue limit |
|---|---|---|
| `Critical` | Interruptions and errors | None |
| `Media` | Audio frames, also those for recording | 8192 |
| `Main` | Transcripts, text and turn events | 4096 |
| `Background` | Metrics and usage | 2048 |

Lower routes never delay higher ones. An interruption overtakes queued audio.

A handler that returns a promise must say how it runs: `{ serial: true }` or `{ concurrent: true }`. The bus never waits for that promise, so slow work, such as saving to a database, cannot delay the call. See [Subscribe](/reference/packets/#subscribe).

Code that blocks JavaScript itself does stop everything. In development, a handler that blocks for more than 100 ms is logged as slow.

## The media plane

`session.media` moves audio in synchronous steps, with no promise per frame. Add an `AudioProcessor` to change audio on the way in or out:

```ts
import { VoiceAgentSession, type AudioProcessor } from '@kuralle-syrinx/core';

const mute: AudioProcessor = {
  name: 'mute',
  process: (frame) => null,
};

export const session = new VoiceAgentSession({ plugins: {}, inboundProcessors: [mute] });
```

Return the frame to pass it on, or `null` to drop it. A processor must not keep a reference to `frame.bytes` after it returns, because the buffer is reused.

[Voice isolation](/guides/voice-isolation/) is such a processor.

## The audio envelope

Browsers send and receive binary WebSocket messages in the `syrinx.audio.v2` format. Each message is a 16-byte little-endian header and one audio frame.

| Bytes | Field |
|---|---|
| 0–3 | Magic, `SXA2` |
| 4 | Flags: stereo, encoding, music mode |
| 5 | Sample-rate code |
| 6–7 | Duration in ms |
| 8–11 | Sequence number |
| 12–15 | Turn epoch |

The turn epoch lets the client drop audio from a reply that was interrupted.

## Session states

`uninitialized` → `initializing` → `ready` → `finalizing` → `closed`. A session that cannot start moves to `failed`.

`start()` runs once. Register every plugin before you call it.

## Rules that hold everywhere

- One component decides when a turn ends. Set it with `endpointingOwner`.
- History stores what the caller heard, not what the model wrote.
- An interruption cancels the model, the voice and queued audio together.
- Audio inside the session is mono.
- A plugin emits an error packet. It does not throw into the bus.
- The same engine code runs on Node.js and Workers. Only sockets, timers and storage differ.

## Related pages

- [Packets](/reference/packets/)
- [Providers](/providers/overview/)
- [Codecs, DTMF and transfer](/telephony/codecs-dtmf-transfer/)

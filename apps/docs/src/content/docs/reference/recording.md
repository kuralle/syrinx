---
title: Recording a call
description: Record caller and agent audio to disk on Node.js, or to R2 on Cloudflare Workers.
---

Syrinx records each speaker separately and also writes a stereo mix. The caller is on the left channel and the agent is on the right.

Tell callers that you record them. Many countries require it.

## Record on Node.js

```bash
npm install @kuralle-syrinx/recorder
```

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { attachRecorder } from '@kuralle-syrinx/recorder';

export function record(session: VoiceAgentSession, sessionId: string) {
  return attachRecorder(session, { outputDir: './recordings', sessionId });
}
```

Call it before `session.start()`. After `session.close()`, read the paths from `files` on the result.

| File | Contents |
|---|---|
| `conversation.wav` | Stereo mix, aligned to what the caller heard |
| `user_audio.pcm` | Caller audio, mono PCM16 |
| `assistant_audio.pcm` | Agent audio, mono PCM16 |
| `events.jsonl` | One line for each packet |
| `manifest.json` | Sample rates, sizes and durations |

The agent channel follows the playback clock. If the caller interrupted, the recording stops where the caller stopped hearing.

### Keep private data out of `events.jsonl`

Keys that the caller presses can be a card number or a PIN, so `events.jsonl` shows them as `[hidden]`. Set `recordKeypadDigits: true` if you need them.

The file still holds what was said, tool arguments and tool results. To remove more, pass `redact`. It receives each packet and returns the packet to write, or `null` to leave it out:

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { attachRecorder } from '@kuralle-syrinx/recorder';

export function recordWithoutText(session: VoiceAgentSession, sessionId: string) {
  return attachRecorder(session, {
    outputDir: './recordings',
    sessionId,
    redact: (packet) => {
      if (packet.kind === 'llm.tool_call' || packet.kind === 'llm.tool_result') return null;
      return 'text' in packet ? { ...packet, text: '[hidden]' } : packet;
    },
  });
}
```

If `redact` throws, the packet is not written and `close()` reports the error. `redact` does not change the audio files: they contain everything that was said.

### Check a recording

`validateVoiceSessionRecorderManifest(manifest)` returns a list of problems. An empty list means that the recording is complete.

## Record on Cloudflare Workers

Return an `R2EdgeRecorder` from the `recorder` option of `withVoice`:

```ts
import { R2EdgeRecorder } from '@kuralle-syrinx/cf-agents/r2-recorder';

interface Env {
  RECORDINGS: R2Bucket;
}

export const recorder = (env: Env, { sessionId }: { sessionId: string }) =>
  new R2EdgeRecorder({
    bucket: env.RECORDINGS,
    sessionId,
    startedAtMs: Date.now(),
  });
```

| Option | Default | Meaning |
|---|---|---|
| `bucket` | Required | R2 binding |
| `sessionId` | Required | Used in the object key |
| `startedAtMs` | Required | Used in the object key |
| `keyPrefix` | `recordings` | First part of the key |
| `storageClass` | Bucket default | R2 storage class |
| `maxBytesPerStream` | No limit | Limit for each speaker |

Files are saved under `recordings/<sessionId>/<startedAtMs>/` as `user.wav`, `assistant.wav`, `conversation.wav` and `manifest.json`.

### Write to S3-compatible storage

```ts
import { S3ObjectStore } from '@kuralle-syrinx/cf-agents/s3-store';

interface Env {
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
}

export const store = (env: Env) =>
  new S3ObjectStore({
    bucket: 'calls',
    endpoint: 'https://s3.us-east-1.amazonaws.com',
    region: 'us-east-1',
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  });
```

`S3ObjectStore` implements the `ObjectStore` interface: `put`, `createMultipart`, `uploadPart`, `completeMultipart` and `abortMultipart`. `R2EdgeRecorder` accepts only an R2 binding. To record to S3, write an `EdgeRecorder` that saves through this store.

The class is unit-tested. It has not been verified against a live S3 service.

## Effect on phone audio

A recorder needs PCM16, so it turns off [audio passthrough](/telephony/codecs-dtmf-transfer/#audio-passthrough). Keep STT on PCM16 in sessions that you record.

## Record in the browser

`TurnAudioRecorder` from `@kuralle-syrinx/browser-client/turn-recorder` keeps the caller's last turns in memory. Use it to save a turn as a test fixture. See [Browser client](/reference/browser-client/).

## Related pages

- [Testing an agent](/reference/testing/)
- [Deploy on Cloudflare Workers](/guides/deploy-on-cloudflare/)

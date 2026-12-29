# @kuralle-syrinx/recorder

Records [Syrinx](https://github.com/kuralle/syrinx) calls to disk on Node.js 22: a stereo mix, one file for each speaker, every packet and a manifest.

On Cloudflare Workers, use `R2EdgeRecorder` from `@kuralle-syrinx/cf-agents/r2-recorder`.

Tell callers that you record them. Many countries require it.

## Install

```bash
npm install @kuralle-syrinx/recorder @kuralle-syrinx/core
```

## Use

Attach the recorder before the session starts:

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { attachRecorder } from '@kuralle-syrinx/recorder';

export function record(session: VoiceAgentSession, sessionId: string) {
  return attachRecorder(session, { outputDir: './recordings', sessionId });
}
```

After `session.close()`, read the paths from `files` on the result.

## Output

| File | Contents |
|---|---|
| `conversation.wav` | Stereo mix. Caller on the left, agent on the right |
| `user_audio.pcm` | Caller audio, mono PCM16 |
| `assistant_audio.pcm` | Agent audio, mono PCM16 |
| `events.jsonl` | One line for each packet |
| `manifest.json` | Sample rates, sizes and durations |

The agent channel follows playback. If the caller interrupted, the recording stops where the caller stopped hearing.

## Options

| Option | Default | Meaning |
|---|---|---|
| `outputDir` | Required | Folder for the files |
| `sessionId` | None | Written to the manifest |
| `eventsFile`, `userAudioFile`, `assistantAudioFile`, `manifestFile`, `conversationFile` | As above | File names |
| `userSampleRateHz`, `assistantSampleRateHz` | Detected | Force a sample rate |

## Check a recording

`validateVoiceSessionRecorderManifest(manifest)` returns a list of problems. An empty list means that the recording is complete.

## Things to know

- The recorder needs PCM16, so it turns off μ-law and A-law passthrough. Keep STT on PCM16 in sessions that you record.
- `events.jsonl` contains transcripts, tool arguments and tool results. Protect it as you protect the audio, or remove them with `redact`. Keys pressed on the phone are hidden unless you set `recordKeypadDigits: true`.

`@kuralle-syrinx/recorder/wav` exports `interleaveStereoPcm16` and `pcm16ToWav`.

## Documentation

- [Recording a call](https://syrinx.asyncdot.com/reference/recording/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/recorder)

## License

MIT

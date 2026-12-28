# Syrinx

Syrinx is an open-source TypeScript engine for real-time voice agents. It connects a caller to your LLM or agent framework over a browser, a phone line or WebRTC. It runs on Node.js and Cloudflare Workers.

[Documentation](https://syrinx.asyncdot.com/introduction/) · [Quickstart](https://syrinx.asyncdot.com/getting-started/quickstart/) · [Live demo](https://syrinx-studio.mithushancj.workers.dev) · [Changelog](./CHANGELOG.md)

## Start a new project

You need Node.js 22 and API keys for your providers.

```bash
npx create-syrinx-agent my-agent --stt deepgram --reasoner aisdk --tts cartesia
```

The flags choose the speech, agent and voice providers. The command writes a project with only those packages. See [all flags](./packages/create-syrinx-agent).

## Add Syrinx to an existing project

```bash
npm install @kuralle-syrinx/core @kuralle-syrinx/server-websocket \
  @kuralle-syrinx/deepgram @kuralle-syrinx/cartesia \
  @kuralle-syrinx/aisdk ai @ai-sdk/openai
```

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { createVoiceWebSocketServer } from '@kuralle-syrinx/server-websocket';
import { DeepgramSTTPlugin } from '@kuralle-syrinx/deepgram';
import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';
import { ReasoningBridge, fromStreamText } from '@kuralle-syrinx/aisdk';
import { createOpenAI } from '@ai-sdk/openai';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

function createAgent(): VoiceAgentSession {
  const session = new VoiceAgentSession({
    plugins: {
      stt: { api_key: process.env.DEEPGRAM_API_KEY, model: 'nova-3', sample_rate: 16000 },
      bridge: {},
      tts: { api_key: process.env.CARTESIA_API_KEY, sample_rate: 16000 },
    },
    endpointingOwner: 'provider_stt',
  });
  session.registerPlugin('stt', new DeepgramSTTPlugin());
  session.registerPlugin('bridge', new ReasoningBridge(fromStreamText({
    model: openai('gpt-4.1-mini'),
    system: 'You are a helpful voice assistant. Keep replies short.',
  })));
  session.registerPlugin('tts', new CartesiaTTSPlugin());
  return session;
}

await createVoiceWebSocketServer({
  host: '127.0.0.1',
  port: 4173,
  path: '/ws',
  createSession: createAgent,
});
```

To talk to it, open the [live demo](https://syrinx-studio.mithushancj.workers.dev/?ws=ws://127.0.0.1:4173/ws) or build a page with [`@kuralle-syrinx/browser-client`](./packages/browser-client).

The server accepts any connection. Pass an `authorize` function before you expose it.

## Choose a pipeline

| Pipeline | How it works | Choose it when |
|---|---|---|
| Cascade | Speech-to-text, then your LLM, then text-to-speech | You want control over each stage |
| Realtime | One speech-to-speech model | You want the fastest replies |
| Half-cascade | A realtime model listens, your TTS speaks | You need a specific voice |

A realtime model can also pass hard questions to your own agent while it keeps talking.

## What Syrinx handles

- **Interruptions.** The agent stops when the caller speaks. History keeps only the words the caller heard.
- **Turn taking.** Voice activity, a turn model or the provider decides when the caller has finished.
- **Provider failure.** Failover pools move a live call to another provider and replay unfinished work.
- **Phone calls.** Twilio, Telnyx and SmartPBX, with μ-law and A-law passthrough where the provider supports it.
- **Dropped connections.** The browser client reconnects and resumes the same session.
- **Audio processing.** Resampling, codecs, Opus and Silero VAD run in WebAssembly on Node.js and Workers.
- **Measurement.** Latency for each stage, usage, cost estimates and stereo call recordings.

Telnyx, DTMF sending and call transfer are unit-tested but not yet certified on live calls.

## Packages

All packages share one version number. Install the same version of each. The scope is `@kuralle-syrinx`, except for `create-syrinx-agent`.

| Area | Packages |
|---|---|
| Engine | [`core`](./packages/core) · [`media-wasm`](./packages/media-wasm) · [`ws`](./packages/ws) |
| Speech and voice | [`deepgram`](./packages/deepgram) · [`cartesia`](./packages/cartesia) · [`elevenlabs`](./packages/elevenlabs) · [`google`](./packages/google) · [`gemini`](./packages/gemini) · [`grok`](./packages/grok) · [`openai-tts`](./packages/openai-tts) |
| Realtime models | [`realtime`](./packages/realtime) |
| Provider engines | [`stt-core`](./packages/stt-core) · [`tts-core`](./packages/tts-core) |
| Agent frameworks | [`aisdk`](./packages/aisdk) · [`kuralle`](./packages/kuralle) · [`mastra`](./packages/mastra) |
| Safety | [`guardrails`](./packages/guardrails) |
| Turn taking | [`silero-vad`](./packages/silero-vad) · [`turn-detector`](./packages/turn-detector) · [`vap`](./packages/vap) |
| Caller audio | [`voice-isolation`](./packages/voice-isolation) |
| Hosts and clients | [`server-websocket`](./packages/server-websocket) · [`cf-agents`](./packages/cf-agents) · [`browser-client`](./packages/browser-client) |
| Reference Workers | [`server-workers`](./packages/server-workers) · [`server-workers-mastra`](./packages/server-workers-mastra) |
| Recording and tools | [`recorder`](./packages/recorder) · [`cli`](./packages/cli) · [`create-syrinx-agent`](./packages/create-syrinx-agent) · [`test`](./packages/test) |

## Learn more

- [Build a voice agent](https://syrinx.asyncdot.com/guides/building-a-voice-agent/)
- [Deploy on Cloudflare Workers](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/)
- [Connect a phone number](https://syrinx.asyncdot.com/telephony/overview/)
- [Test providers](./PROVIDER-TESTING.md)
- [Contribute](./CONTRIBUTING.md)

AI assistants can start from [`llms.txt`](./llms.txt).

## License

[MIT](./LICENSE)

# @kuralle-syrinx/cf-agents

Adds a [Syrinx](https://github.com/kuralle/syrinx) voice pipeline to a Cloudflare [`agents`](https://github.com/cloudflare/agents) `Agent`. Each conversation runs in its own Durable Object, with history stored in SQLite.

Runs on Cloudflare Workers with the `nodejs_compat` compatibility flag.

## Install

```bash
npm install @kuralle-syrinx/cf-agents agents @kuralle-syrinx/deepgram \
  @kuralle-syrinx/aisdk @kuralle-syrinx/ws @ai-sdk/openai
```

`agents` is a peer dependency. Use version `0.14.0` or later, below `1.0.0`.

## Use

```ts
import { Agent, routeAgentRequest } from 'agents';
import { withVoice } from '@kuralle-syrinx/cf-agents';
import { fromStreamText } from '@kuralle-syrinx/aisdk';
import { DeepgramSTTPlugin, DeepgramTTSPlugin } from '@kuralle-syrinx/deepgram';
import { createWorkersSocket } from '@kuralle-syrinx/ws/workers';
import { createOpenAI } from '@ai-sdk/openai';

interface Env extends Record<string, unknown> {
  DEEPGRAM_API_KEY: string;
  OPENAI_API_KEY: string;
}

export class VoiceAgent extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  stt: (env) => ({
    plugin: new DeepgramSTTPlugin(createWorkersSocket),
    config: { api_key: env.DEEPGRAM_API_KEY, model: 'nova-3', sample_rate: 16000 },
  }),
  tts: (env) => ({
    plugin: new DeepgramTTSPlugin(createWorkersSocket),
    config: { api_key: env.DEEPGRAM_API_KEY },
  }),
  reasoner: (env) => fromStreamText({
    model: createOpenAI({ apiKey: env.OPENAI_API_KEY })('gpt-4.1-mini'),
    system: 'You are a helpful voice assistant. Keep replies short.',
  }),
}) {}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await routeAgentRequest(request, env, { locationHint: 'enam' });
    return response ?? new Response('Not found', { status: 404 });
  },
};
```

Bind the class as a Durable Object and list it under `new_sqlite_classes` in `migrations`. If you bind it as `VoiceAgent`, it answers at `/agents/voice-agent/<name>`.

The endpoint accepts any connection. Check the request before you call `routeAgentRequest`.

## Choose a pipeline

The fields that you set decide the pipeline:

| Set | Pipeline |
|---|---|
| `stt` and `tts` | Cascade |
| `realtime` | Realtime model |
| `realtime` and `tts` | Half-cascade |

## Options

| Option | Default | Meaning |
|---|---|---|
| `transport` | `edge` | `edge` for browsers, `twilio` or `telnyx` for calls |
| `twilio` | None | Returns `restCredentials`, `transferRedirectUrl` and `warmTransferSummarizer` for DTMF and transfer |
| `telnyx` | None | Returns `callControlCredentials`, `callControlWebhookUrl` and `warmTransferSummarizer` for DTMF and transfer |
| `stt`, `tts`, `vad`, `eos`, `realtime` | None | Functions that create each part |
| `reasoner` | None | Your LLM or agent. Gets `(env, ctx, agent)`. A cascade needs it |
| `isVoiceConnection` | Every connection | Returns `true` for requests that start a call. Other connections go to your Agent |
| `endpointingOwner` | From the pipeline | `smart_turn` needs `eos` |
| `speculative` | Off | Start replies early. Cascade only |
| `delegateToolName` | `consult_knowledge` | Tool that a realtime model calls to reach the reasoner |
| `durableHistory` | `true` | Keep the conversation in SQLite |
| `recorder` | None | Returns an `EdgeRecorder` |
| `onSession` | None | Runs for each call before it starts. Gets `(session, ctx, agent)`. Use it to greet the caller or to end the call |
| `callLimit` | None | The most calls at the same time. See [Limit the number of calls](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/#limit-the-number-of-calls) |
| `tracing` | None | Sends each call to an OpenTelemetry tool. See [Trace each call](https://syrinx.asyncdot.com/reference/observability/#trace-each-call) |
| `inboundProcessors` | None | Processors for the caller's audio, created for each call. See [Voice isolation](https://syrinx.asyncdot.com/guides/voice-isolation/) |
| `echoSuppression` | On for browsers, off for phone lines | Removes the agent's own voice when it comes back from the caller's speakers |
| `backgroundAudio` | None | Room sound, and typing while the caller waits. See [Background sound](https://syrinx.asyncdot.com/guides/background-sound/) |
| `resumeWindowMs` | Set by the transport | Time to resume after a drop |
| `onTurn` | None | Runs after each turn. Realtime only |
| `onToolCallStart`, `onDelegateQuery`, `onDelegateResult` | None | Run around each delegated question |

`ctx.request` is the request that opened the call, so an option can depend on its address.

Call `forceEndVoice(connection)` on the Agent to end a call.

## Add voice to an Agent that already chats

Use `isVoiceConnection` to tell calls from chats. `reasoner` receives your Agent, so a call can use what the chat uses. With a Kuralle agent:

```ts
export class ClinicDesk extends withVoice<Env, typeof TextDesk>(TextDesk, {
  isVoiceConnection: (request) => new URL(request.url).searchParams.has('voice'),
  reasoner: (_env, _ctx, agent) =>
    fromKuralleRuntime(() => agent.getRuntime(), { sessionId: agent.getDurableObjectId() }),
  stt,
  tts,
}) {}
```

[One Kuralle agent for text and voice](https://syrinx.asyncdot.com/guides/kuralle/) has the full code.

## Send DTMF and transfer calls

Both use the carrier's REST API. Return the credentials from your secrets:

```ts
transport: 'twilio',
twilio: (env) => ({
  restCredentials: { accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN },
}),
```

For Telnyx, use `telnyx: (env) => ({ callControlCredentials: { apiKey: env.TELNYX_API_KEY } })`.

Carrier sockets receive only carrier messages. The Agents SDK sends its own `cf_agent_*` messages to browser connections only.

## Subpaths

| Path | Contents |
|---|---|
| `./r2-recorder` | `R2EdgeRecorder`: saves calls to an R2 bucket |
| `./s3-store` | `S3ObjectStore`: writes to S3-compatible storage. Not verified on a live S3 service |
| `./object-store` | The `ObjectStore` interface |

## Documentation

- [Deploy on Cloudflare Workers](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/)
- [Talk and think at the same time](https://syrinx.asyncdot.com/guides/talking-thinking/)
- [Recording a call](https://syrinx.asyncdot.com/reference/recording/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/cf-agents)

## License

MIT

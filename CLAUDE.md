# Syrinx

Syrinx is a TypeScript engine for real-time voice agents. This file is for AI assistants that work in this repository. People should start with [CONTRIBUTING.md](./CONTRIBUTING.md).

## Workspace

A pnpm 11 monorepo on Node.js 22. TypeScript, ESM and vitest. The root has no npm scripts, so always use `--filter` or `-r`.

| Path | Contents |
|---|---|
| `packages/core` | Session, packet bus, media plane, playout ledger, failover, `Reasoner` |
| `packages/media-wasm`, `packages/silero-vad`, `packages/voice-isolation` | Rust crates and the compiled `.wasm` files, which are committed |
| `packages/ws`, `packages/stt-core`, `packages/tts-core`, `packages/realtime` | Shared connection and streaming engines |
| `packages/{deepgram,cartesia,elevenlabs,google,gemini,grok,openai-tts}` | Provider plugins |
| `packages/{aisdk,kuralle,mastra}` | Reasoner adapters |
| `packages/guardrails` | Yes/no checks with a small decision model |
| `packages/server-websocket` | Browser, Twilio, Telnyx, SmartPBX and WebRTC hosts |
| `packages/cf-agents`, `packages/server-workers` | `withVoice(Agent)` and the reference Worker |
| `packages/browser-client`, `apps/studio` | Browser SDK and the test UI |
| `apps/docs` | The documentation site |
| `examples/02-hello-voice-headless` | The smallest full agent |
| `examples/05-kitchen-sink` | A Kuralle agent on Workers AI that shows every feature |
| `examples/06-order-taking` | A template that takes orders by phone and chat. It uses the published packages, not the workspace |

## Commands

```bash
pnpm install
pnpm -r typecheck
pnpm -r test
pnpm --filter @kuralle-syrinx/core test
pnpm -r build
pnpm --filter @kuralle-syrinx/server-workers run verify:edge-bundle
pnpm dlx tsx scripts/bench-media-plane.ts
pnpm --filter @kuralle-syrinx/docs build
```

Rebuild WebAssembly only after a Rust change:

```bash
pnpm --filter @kuralle-syrinx/media-wasm build:wasm
pnpm --filter @kuralle-syrinx/media-wasm build:opus
pnpm --filter @kuralle-syrinx/silero-vad build:wasm
```

`pnpm -r test` uses no provider keys. `test:live`, `hosted-test` and the example's `turn` script call paid services.

## Code rules

- Write no comments in `.ts` and `.tsx` files. Put intent in names, types and tests.
- Test what a caller can observe. Do not test private helpers.
- Keep provider quirks inside the provider package.
- Never commit `.env`, `.dev.vars` or keys.

## Architecture invariants

- **One turn owner.** `endpointingOwner` names the only component that may end a turn.
- **Heard, not generated.** After an interruption, history keeps only what `PlayoutLedger` says the caller heard.
- **Frames are borrowed.** An `AudioProcessor` must not keep `frame.bytes` after it returns.
- **The media path is synchronous.** Do not add a promise for each audio frame.
- **Interruptions go first.** `Route.Critical` is never queued behind audio or text.
- **The bus never waits for a handler.** An async handler passes `{ serial: true }` (its own queue) or `{ concurrent: true }` to `bus.on`.
- **The caller's words are never judged by a word list.** Length of sound decides whether the agent stops. Words that do not stop it are kept for the next turn.
- **Workers stay clean.** No Node-only module and no WebAssembly compiled at run time may reach the edge bundle. `verify:edge-bundle` checks this.
- **One protocol, two hosts.** Carrier and browser logic lives in `*-protocol.ts` and is shared by Node.js and Workers.
- **Unknown packets pass through.** Do not reject a packet kind that core does not know.
- **Releases are lockstep.** All 30 packages share one version.

## Where to look

- Packet types: `packages/core/src/packets.ts`
- Wire format: `packages/core/src/audio-envelope.ts`
- Plugin contract: `packages/core/src/plugin-contract.ts`
- User documentation: `apps/docs/src/content/docs`
- Machine-readable index: `llms.txt`. Copy any change to `apps/docs/public/llms.txt`

<!-- plandesk:start -->
@.plandesk/skill.md
<!-- plandesk:end -->

<!-- plandesk-factory:start -->
## Plan Desk Factory — default operating mode

This repository runs on the Factory workflow. On any work request:
1. **Follow the factory cycle** — the always-on [factory.md](.agents/factory/factory.md) contract governs each work item: pull → read → red gate → delegate → prove → observe → gate → ship. Bracket the session with `start_agent_run` / `complete_agent_run`; call `record_agent_progress` every cycle.
2. **Delegate implementation by default — when a worker is available.** The supervisor orchestrates; IC workers execute. Probe the dispatchers in [.agents/factory/workers/](.agents/factory/workers/) per [protocol.md](.agents/factory/protocol.md) and hand each work item to a probed worker. **If no worker is installed on this machine, do the work yourself under the same contract** — never skip the cycle just because you are the one typing, and never assume a delegation skill or worker CLI exists that this repo did not ship. Write inline without dispatch only for trivial edits, integration/conflict resolution, and review fixes under ~5 lines.
3. **Execute without pausing** — decompose the goal into verifiable moves on a harness task list (`TaskCreate` / `TaskList` / `TaskUpdate`), drive them to zero, and ship finished work without pausing for permission. The IC spine is [execution.md](.agents/factory/execution.md).
4. **Prove before done** — re-run the claimed checks per [protocol.md](.agents/factory/protocol.md); exit codes are authoritative.

New to this repo? Run `plandesk onboard` for the full Plan Desk + Factory model and the operating loop.

@.agents/factory/factory.md
<!-- plandesk-factory:end -->


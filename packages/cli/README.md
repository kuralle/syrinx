# @kuralle-syrinx/cli

The `syrinx` command tests a [Syrinx](https://github.com/kuralle/syrinx) voice agent from a terminal or CI. It sends a recording or a text message through your agent and reports the transcript, the reply and the timings.

Needs Node.js 22.

## Install

```bash
npm install -g @kuralle-syrinx/cli
```

## Point it at your agent

`--agent` takes a file and an export: `./agent.ts#createAgent`. The export must be a function with no arguments that returns a `VoiceAgentSession`. If you leave out the export, the command uses the default export or `createSession`.

## Commands

Send a WAV file. It must be mono, 16 kHz and 16-bit:

```bash
syrinx turn --in ./question.wav --agent ./agent.ts#createAgent --json
```

Send a typed message, without STT:

```bash
syrinx text "When is the deadline?" --agent ./agent.ts#createAgent --json
```

Check your setup:

```bash
syrinx doctor --agent ./agent.ts#createAgent
```

`doctor` shows which provider keys are set, but never their values. `turn` and `text` call live providers and cost money.

## Test a saved fixture

Syrinx Studio can save a turn as a WAV file with a JSON file in the `syrinx.fixture.v1` format. Pass the JSON file to `--in`. If it holds an expected transcript, the command fails when the new transcript differs.

## Output

With `--json`, the command prints one JSON object. On success it has `ok: true`. On failure it has `ok: false` and an `error` with a `code` and a `message`. Warnings go to standard error.

| Exit code | Name | Meaning |
|---|---|---|
| `0` | `SUCCESS` | The command finished |
| `1` | `INTERNAL` | A fault in the command itself |
| `2` | `USAGE` | A wrong argument, agent path or fixture |
| `3` | `CONFIG` | Your agent function threw an error, often because a key is missing |
| `4` | `BACKEND` | A provider failed or timed out |
| `5` | `ASSERTION` | The transcript did not match |

## Use it from code

`@kuralle-syrinx/cli/turn-runner` exports `driveTurn`, which runs one turn through a session that you created.

## Documentation

- [Testing an agent](https://syrinx.asyncdot.com/reference/testing/)
- [Run it locally](https://syrinx.asyncdot.com/getting-started/run-it-locally/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/cli)

## License

MIT

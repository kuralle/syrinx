# Contributing to Syrinx

## Purpose and scope

This guide has four procedures: set up the repository, change code, rebuild WebAssembly and release to npm. For using Syrinx in your own project, read the [documentation](https://syrinx.asyncdot.com/introduction/).

Everyone who takes part follows the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Prerequisites

- Node.js 22.
- pnpm 11. The repository pins `pnpm@11.4.0`, and `corepack enable` selects it.
- Git.
- Provider keys, for live checks only. See [Provider testing](./PROVIDER-TESTING.md).
- Rust, for WebAssembly changes only. See [Rebuild WebAssembly](#rebuild-webassembly).

## Set up the repository

1. Clone it.

   ```bash
   git clone https://github.com/kuralle/syrinx.git
   ```

2. Enter it.

   ```bash
   cd syrinx
   ```

3. Install dependencies.

   ```bash
   pnpm install
   ```

4. Check types.

   ```bash
   pnpm -r typecheck
   ```

5. Run the tests. They need no keys.

   ```bash
   pnpm -r test
   ```

**Expected result:** both commands exit with code 0.

## Find your way around

| Path | Contents |
|---|---|
| `packages/core` | Session, packet bus, media plane and `Reasoner` |
| `packages/media-wasm`, `packages/silero-vad` | Rust sources and compiled WebAssembly |
| `packages/stt-core`, `packages/tts-core`, `packages/realtime` | Engines that provider plugins share |
| `packages/server-websocket`, `packages/cf-agents` | Hosts for Node.js and Cloudflare Workers |
| `apps/docs` | Documentation site |
| `apps/studio` | Browser test UI |
| `examples` | Runnable agents |

Read the [architecture reference](https://syrinx.asyncdot.com/reference/architecture/) for the layers and rules.

## Change code

1. Create a branch.

   ```bash
   git switch -c fix/short-description
   ```

2. Write a test that fails for the reason you expect.
3. Make the smallest change that passes it.
4. Test the package you changed. Replace `core` with its name.

   ```bash
   pnpm --filter @kuralle-syrinx/core test
   ```

5. Check types across the workspace.

   ```bash
   pnpm -r typecheck
   ```

6. Run every test.

   ```bash
   pnpm -r test
   ```

7. If the change can run on Workers, check the edge bundle.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers run verify:edge-bundle
   ```

8. If the change touches the audio path, measure it. Run this before and after your change.

   ```bash
   pnpm dlx tsx scripts/bench-media-plane.ts
   ```

9. If the change touches a provider or live audio, run a live turn. See [Provider testing](./PROVIDER-TESTING.md).
10. If users will notice the change, update the page in `apps/docs/src/content/docs` and add a [CHANGELOG](./CHANGELOG.md) entry.
11. Open a pull request against `main`.

### Verification checks

- `verify:edge-bundle` prints a line that starts with `edge bundle clean:`.
- The benchmark reports microseconds per frame. Compare the two runs on the same machine.
- CI repeats the package type checks, builds and tests on Node.js 22.

### Code conventions

- Write no comments in `.ts` and `.tsx` files. Use clear names, types and tests.
- Test what a caller can observe, not private functions.
- Keep each provider's quirks in its own package.
- Do not add options or abstractions that nothing uses yet.
- Name commits by type, such as `fix:`, `feat:` or `docs:`. Keep one change in each commit.
- Stage files by name. Never commit `.env`, `.dev.vars` or keys.

## Change the documentation

1. Edit pages in `apps/docs/src/content/docs`.
2. If you add a page, add it to `sidebar` in `apps/docs/astro.config.mjs` and to `llms.txt`.
3. Copy `llms.txt` to the site.

   ```bash
   cp llms.txt apps/docs/public/llms.txt
   ```

4. Build the site.

   ```bash
   pnpm --filter @kuralle-syrinx/docs build
   ```

**Expected result:** the build ends with `[build] Complete!`.

## Rebuild WebAssembly

The compiled `.wasm` files are committed, so you need this only after you change Rust code.

1. Install [Rust](https://rustup.rs) and [Binaryen](https://github.com/WebAssembly/binaryen), which provides `wasm-opt`.
2. Add the WebAssembly target.

   ```bash
   rustup target add wasm32-unknown-unknown
   ```

3. Rebuild the audio kernel, after a change to resampling, G.711, G.722 or mixing.

   ```bash
   pnpm --filter @kuralle-syrinx/media-wasm build:wasm
   ```

4. Rebuild Opus, after a change to the Opus codec.

   ```bash
   pnpm --filter @kuralle-syrinx/media-wasm build:opus
   ```

5. Rebuild the voice activity detector, after a change to Silero VAD.

   ```bash
   pnpm --filter @kuralle-syrinx/silero-vad build:wasm
   ```

6. Test both packages.

   ```bash
   pnpm --filter @kuralle-syrinx/media-wasm --filter @kuralle-syrinx/silero-vad test
   ```

7. Commit the new `.wasm` files with the Rust change.

## Release to npm

Maintainers only. All 28 packages share one version and are published together. CI does not publish.

### Before you start

- `npm whoami` shows an account that can publish to the `@kuralle-syrinx` scope.
- The `main` branch is clean and CI is green.
- You ran a live turn for each provider that changed.

### Steps

1. Set the new version in every `packages/*/package.json`.
2. Set the same version in `packages/server-workers/src/placement.ts`. The `/health` route reports it.
3. Update the version ranges that `packages/create-syrinx-agent` writes into new projects.
4. Add the version to [CHANGELOG.md](./CHANGELOG.md).
5. Build every package.

   ```bash
   pnpm -r build
   ```

6. Check types.

   ```bash
   pnpm -r typecheck
   ```

7. Run the tests.

   ```bash
   pnpm -r test
   ```

8. Pack the packages into an empty folder.

   ```bash
   pnpm -r --filter "./packages/*" pack --pack-destination /tmp/syrinx-pack
   ```

9. Inspect the archives. Each needs `dist`, a `README.md` and no `workspace:` version ranges.
10. Publish.

    ```bash
    pnpm -r --filter "./packages/*" publish --access public --no-git-checks --config.embed-readme=true
    ```

    Keep `--config.embed-readme=true`. Without it, the npm page for each package has no README.

11. Commit the version change, then tag it.

    ```bash
    git tag v6.0.1
    ```

12. Push the branch and the tag, then create a GitHub release from the changelog entry.

### Verification checks

1. Check the version of a package. Repeat for all 28.

   ```bash
   npm view @kuralle-syrinx/core version
   ```

2. Check that its README was published.

   ```bash
   npm view @kuralle-syrinx/core readme
   ```

3. Create a project from the published scaffolder in an empty folder.

   ```bash
   npx create-syrinx-agent@latest smoke-test --preset phone
   ```

**Expected result:** the new version, the README text, and a project that installs without errors.

### Troubleshooting and recovery

| Symptom | Cause | Action |
|---|---|---|
| `E409 Cannot publish over previously staged version` | npm accepted the package but reported a conflict | Run `npm view <package>@<version> version`. If it prints the version, the package is live |
| Only some packages were published | The command stopped part way | Publish again with one `--filter` for each missing package |
| The npm page has no README | `--config.embed-readme=true` was missing | Release a patch version. A published version cannot be changed |
| `EOTP` or `E401` | The npm login expired | Run `npm login` and publish again |
| A broken version is live | — | Run `npm deprecate` with a message, then release a fixed patch version |

## Get help

Open an [issue](https://github.com/kuralle/syrinx/issues). Include the package version, the runtime, and the error or packet log. Remove keys and personal data first.

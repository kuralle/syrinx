# Studio browser verification

## Purpose and scope

Use this procedure to prove that Syrinx Studio works in a real browser, without a person speaking. Chromium plays a recording in place of the microphone. The test then checks the transcript and the reply.

It covers Studio against a local agent, and the hosted Studio against a deployed Worker. It does not judge voice quality, echo or how natural interruptions feel. A person must check those.

Every run calls live providers and costs money.

## Prerequisites

- The repository is set up. See [Contributing](../../CONTRIBUTING.md#set-up-the-repository).
- For the local test, the four keys that [Studio](./README.md#prerequisites) lists.
- For the local test, the Playwright browser. Install it once:

  ```bash
  pnpm --filter @kuralle-syrinx/studio exec playwright install chromium
  ```

- For the hosted test, the `agent-browser` command:

  ```bash
  npm install -g agent-browser
  ```

## Verify a local agent

Run the commands from the repository root.

1. Build Studio. The development server serves this build.

   ```bash
   pnpm --filter @kuralle-syrinx/studio build
   ```

2. Start the example agent and leave it running.

   ```bash
   pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless dev:server
   ```

3. In a second terminal, run the browser test.

   ```bash
   pnpm --filter @kuralle-syrinx/studio test:e2e
   ```

### Verification checks

- Playwright reports `1 passed`, and the command exits with code 0.
- The test saw "application deadline" in the user transcript and saved the turn as a fixture.

## Verify a deployed Worker

1. Check the Worker.

   ```bash
   curl -i https://syrinx-voice-server-workers.mithushancj.workers.dev/health
   ```

2. Send a recorded question without a browser.

   ```bash
   pnpm --filter @kuralle-syrinx/studio hosted-test
   ```

3. Open the hosted Studio with the recording as the microphone.

   ```bash
   agent-browser open "https://syrinx-studio.mithushancj.workers.dev/?ws=wss://syrinx-voice-server-workers.mithushancj.workers.dev/ws" --headed --args "--use-fake-device-for-media-stream,--use-file-for-fake-audio-capture=$PWD/examples/02-hello-voice-headless/test/fixtures/university-support-add-drop.wav,--use-fake-ui-for-media-stream,--autoplay-policy=no-user-gesture-required"
   ```

4. Click **Connect**.

   ```bash
   agent-browser click "text=Connect"
   ```

5. Wait for the transcript. The recording takes about 15 seconds.

   ```bash
   agent-browser wait --text "Maya"
   ```

6. Save a screenshot.

   ```bash
   agent-browser screenshot /tmp/studio-transcript.png
   ```

7. Close the browser.

   ```bash
   agent-browser close
   ```

To test your own Worker, replace the `wss://` address in step 3 and the health address in step 1.

### Verification checks

| Step | Pass |
|---|---|
| 1 | Status `200`, the body `ok` and `x-syrinx-version: 6.0.0` |
| 2 | Lines that start with `hosted-test transcript:` and `hosted-test assistant:`, and exit code 0 |
| 5 | The command ends before its timeout |
| 6 | The screenshot shows the user's words, including "Maya" and "Biology", and a reply |

### What the browser flags do

| Flag | Effect |
|---|---|
| `--use-fake-device-for-media-stream` | Replaces the microphone with a virtual one |
| `--use-file-for-fake-audio-capture` | Plays the WAV file into it. The path must be absolute |
| `--use-fake-ui-for-media-stream` | Accepts the permission request |
| `--autoplay-policy=no-user-gesture-required` | Lets the reply play without a click |

## Check by hand before a release

1. Speak a question with headphones on. The reply must match it.
2. Pause in the middle of a sentence. The agent must wait.
3. Interrupt a long reply. The sound must stop at once.
4. Turn the network off for a few seconds, then on. The session must resume.

## Troubleshooting and recovery

| Symptom | Cause | Action |
|---|---|---|
| `ERR_CONNECTION_REFUSED` on port 4173 | The example agent is not running | Repeat step 2 of the local test |
| An old version of the page appears | The Studio build is out of date | Build Studio again and restart the agent |
| No transcript | The WAV path is wrong. Chromium sends silence and shows no error | Use an absolute path |
| The same question appears again | Chromium repeats the recording | Check only the first turn, or add `%noloop` after the file name |
| The page asks for the microphone | The browser was already open without the flags | Run `agent-browser close --all`, then open it again |
| `/health` works but no session starts | A provider key is missing | Set the secret with `wrangler secret put` |
| A failed Playwright run | See the trace | Open the trace that Playwright names in its output |

To roll back a broken Worker, follow [Deploy on Cloudflare Workers](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/#troubleshooting-and-recovery).

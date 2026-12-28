# Kitchen sink: a dental front desk

Rosie answers the phone and the chat of a small dental clinic. She is one Kuralle agent in one Durable Object, so she remembers a person across both. Every model runs on Cloudflare Workers AI, and you need no provider keys.

## Run it

You need a Cloudflare account. Create `.dev.vars` in this folder with a key of your choice:

```bash
ACCESS_KEY=choose-a-long-random-key
```

Then start it from the repository root:

```bash
pnpm install
pnpm --filter @kuralle-syrinx-example/05-kitchen-sink dev
```

Open `http://localhost:8787/?key=<ACCESS_KEY>`. Calls use Workers AI on your account, also in local development.

To deploy:

```bash
cd examples/05-kitchen-sink
pnpm wrangler secret put ACCESS_KEY
pnpm run deploy
```

## What it shows

| Try this | What happens | Where |
|---|---|---|
| "Where can I park?" | The answer is looked up while you still speak | `src/knowledge.ts` |
| "What's free on Tuesday?" | The calendar is slow on purpose, so she fills the silence | `waitingLines` in `src/front-desk.ts` |
| Book a time | She reads it back. The tool is blocked until you agree | `procedures` in `src/receptionist.ts` |
| Talk over her | She stops, and remembers only what you heard | Built in |
| "Which painkiller should I take?" | A second model stops the answer | `GUARDS` in `src/front-desk.ts` |
| Use your speakers, without headphones | She does not hear herself | `echoSuppression`, on by default for browser calls |
| Turn on the TV | She hears you, not the TV | `inboundProcessors` in `src/front-desk.ts` |
| Say goodbye | A second model checks that you are done. Then she hangs up | `#hangUp` in `src/front-desk.ts` |
| Write to her after the call | She knows what you said on the phone | `KuralleAgent` |

## Models

| Job | Model | Why |
|---|---|---|
| Hears the caller, and knows when they are done | Deepgram Flux | Answers started about 1 second sooner on two of four test sentences than with Nova-3 and our turn detector |
| Thinks | Gemma 4 26B | 10 of 10 test bookings and cancellations were real. A smaller phone model booked only 4 of 10, and sometimes said "booked" without booking |
| Speaks | Deepgram Aura-1 | Always faster than speech. Aura-2 was not |
| Checks advice, attacks, agreement and goodbyes | Clef Flash | 50 to 250 ms for each check |
| Finds facts | BGE small | Quick, and enough for 18 facts |

In our test calls she started to speak 1.1 to 3.2 seconds after the caller's last sound. When she had to use a tool first, it took 1.8 to 5.2 seconds, because the model is asked twice.

One in 13 requests to Gemma took more than 1.2 seconds to begin, and the slowest 14 seconds. So `hedgeModel` asks again after one second. The second request usually began to answer in 0.3 to 0.6 seconds.

## Limits

- A pause of almost a second in mid-sentence can end your turn. If you carry on, she stops and answers the whole question.
- The clinic, its times and its prices are invented.

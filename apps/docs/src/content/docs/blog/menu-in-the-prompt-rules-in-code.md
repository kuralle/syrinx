---
title: Keep the menu in the prompt and the rules in code
description: How we built a voice agent that takes orders for 50 products with sizes, weights and limits, what we measured against a prompt-only version, and what went wrong on the way.
---

Somebody asked us how to build a voice agent that takes orders at scale: about 50 products with kinds, sizes and units, many product rules, 10,000 orders a day, natural to talk to, and an answer in about 1.2 seconds.

Our short answer: **keep the menu in the prompt and the rules in code.** The model must know the menu to understand people. It should not decide what is allowed, or add up the price.

We built it to see if that holds. It is now a [template you can copy](/getting-started/take-orders/). It runs on Cloudflare Workers, with every model on Workers AI. We measured it on 2026-12-29.

## The model could take the order, but not add it up

We made two agents with the same model, Gemma 4 26B, the same menu and the same way of speaking:

- **Rules in the prompt:** the model reads all the rules, remembers the order, adds up the price, and places the order at the end.
- **Rules in code:** the model only says what the caller wants to change. Code does the rest.

Then we wrote 16 new callers and ran each three times against both. The callers type instead of speak, so this tests understanding and not hearing. A call counts only when the placed order is exactly right, or when nothing is placed because the caller did not order.

| | Rules in the prompt | Rules in code |
|---|---|---|
| Calls that ended right | 42 of 48 | 45 of 48 |
| Wrong orders placed | 0 | 3 |
| Orders placed with the wrong price | **25 of 33** | 0 |

The price is the real difference. The model was often wrong by a few dollars, and once placed an order at 31.60 instead of 17.80. In an earlier run with 44 other callers, it got 58 of 93 prices wrong. Nobody should let a language model add up a bill.

The first two rows are closer than we expected, and we do not claim a difference there. The three wrong orders were one bug in our code. A caller tried to add brown sugar, was refused, and said "leave the brown one". Our code took off the white sugar, because that was the only sugar in the order. We fixed it after this run.

After the fixes, the template passes 180 of 180 calls with all 60 callers. That number flatters it, because we used those callers to improve it. Expect less with your own.

## How it works

### The model proposes and code decides

The model has one tool to change the order. It cannot write to the order in any other way:

```json
{ "changes": [{ "product": "basmati-rice", "options": ["5 kilo bag"], "quantity": 3, "otherSizes": "keep" }] }
```

Two choices prevent many mistakes:

- **The quantity is how many there should be in the end,** not how many to add. If the model sends the same change twice, the order is still right.
- **The model copies only the options that the caller said.** Code finds what is missing and asks for it: "Which eggs would you like, free range or barn?"

Rules are plain functions that return a sentence:

```ts
(lines) => (kilosOfSugar(lines) > 4 ? "We can only sell 4 kilos of sugar in one order." : undefined)
```

You can test them without a model. A new rule does not make the prompt longer, and [models follow less of a prompt as its instructions grow](https://arxiv.org/abs/2507.11538).

### Code says what changed

In most agents, the model is asked twice in each turn: once to call the tool, and once to say what happened. That is slow. It also lets the model say "I added it" when it did not.

Here, the tool returns the sentence, and it is spoken as it is. The model is asked once. Code writes "3 basmati rice, 5 kilo bag. Anything else?" from the order itself, so the caller always hears what is really in it.

### "Okay" comes first

Our first version took about 4 seconds to answer when the order changed. We had expected the model to be slow to start. In fact it started after about 0.6 seconds, and then needed 1 to 1.7 seconds to write the tool call.

Two changes brought this to about 2 seconds:

- **The model writes less.** It no longer writes the reply.
- **The agent says "Okay" or "Sure" as soon as the model starts to change the order.** People at a counter do the same. It promises nothing, because the check comes after it.

### The caller must have heard the order

Before an order is placed, the agent reads it back. If the caller interrupts, Syrinx knows which words were played. So we can ask a better question than "did the agent say it?". We ask "did the caller hear it?"

This is from a test call:

> **Agent:** Let me read that back. 1 coffee, beans, 1 kilo. 1 honey, …
> **Caller:** Yes, yes.
> **Agent:** 1 honey, large jar. 1 olive oil, 1 litre. That is 38 dollars 70 for Ben. Shall I place the order?

The agent read only what was missed, and did not take "yes, yes" as agreement to a price that nobody had heard. Then a second, small model checks that the caller's reply really means yes. If that check fails, nothing is placed.

This is also the safety net for the model's mistakes. In an earlier run, both wrong orders had been read out before the caller agreed to them. Our test callers agree to everything. Yours may not.

### A pause does not count twice

People stop in the middle of a sentence: "a five kilo bag of rice and… a jar of honey". The agent may start to answer after "and". When the caller goes on, Syrinx takes the first half back and answers the whole sentence. The order must go back too, so each version of it is stored with its turn.

### A placed order is not lost

The order is saved before anything is sent. Then it goes to your system with an `Idempotency-Key`, again and again until your system accepts it. In every test call, our test server refused the first attempt. The second one arrived with the same key.

## What went wrong

**We made the tool more forgiving, and the agent got worse.** Sometimes the model left out a field, and the turn failed. So we allowed `null` for the list of changes. Right calls fell from 127 to 62 of 132, because the model wrote the tool call wrongly much more often. Keep the schema plain.

**We asked a small model a yes-or-no question.** A caller orders a one kilo bag of rice, "and a five kilo bag of it as well". Our tool had an optional field, `replaces`, for a new size that takes the place of the old one. The model set it far too often, and the small bag was gone: this caller got the right order 1 time in 10. Better instructions, and the order as data and not as a sentence, brought it to 4 in 10. Then we made it a choice that the model must always make, `"otherSizes": "keep"` or `"remove"`, and it was right 10 times in 10. Callers who swap a size still got the right order, also 10 in 10.

**Some replies were empty.** Hearing, thinking and speaking all go through Cloudflare's `env.AI`. In runtimes from before 25 December 2026, two calls at the same time could [mix up their options](https://github.com/cloudflare/workerd/issues/8203). When we made calls overlap on purpose, 21 of 36 pairs lost a reply, a connection or an answer. The template now makes each call in a way that is safe on every version: 36 of 36 pairs worked.

**We hid an error.** Before that, we had replaced a list that could not be read with an empty one. A caller asked for tomatoes and coffee, and heard "Right. Anything else?" Nothing was in the order. Now a change that cannot be read is an error. The model is told and tries again, and nothing is confirmed until code has written it down.

**We trusted callers that we had already used.** Our score was 131 of 132 just before we wrote the 16 new callers. They found the sugar bug at once.

## Is it fast enough?

Not yet for the 1.2 seconds we were asked for. We made nine full calls with a computer voice, six in the browser and three over a simulated phone line. All nine orders were exactly right. This is the time from the caller's last sound to the agent's first sound:

| | Turns | Median | Slowest 5% |
|---|---|---|---|
| Browser | 34 | 1.96 s | 2.90 s |
| Simulated phone line | 17 | 2.07 s | 2.54 s |

We made these calls before the last changes. After them, we made 11 more calls with 33 turns. The median was 1.89 s. One turn took 8.7 s, because the model needed 6.8 s to start. That happens now and then on Workers AI. Nine of these calls were in the browser: eight orders were placed exactly right, and one was still open when the test ended.

Then we put the shop on Cloudflare and made 30 more calls. Five orders were not placed, all for the same reason. The model sometimes filled in a unit that is not on our list, like `"5 kilo bag"` for a bag of rice, and the tool refused the whole order. The second try took two to three seconds, and our test caller talked on in the silence. Now an unknown unit counts as no unit: the rules ignore it for a bag, and ask for the weight of loose goods. In the next 10 calls all orders were placed, with a median of 1.47 s and 2.27 s at most.

The agent ran on a laptop with `wrangler dev` and called the models over the internet. We have not measured it deployed.

About 1 second is spent to be sure that the caller has finished, 0.7 seconds until the model starts, and 0.3 seconds until the voice starts. Simple questions were faster, at 1.1 to 1.4 seconds.

To get lower, use a faster model first. In [an earlier test](/blog/sub-second-cascaded-voice-on-cloudflare-workers/), another model and a deployed Worker brought the server's part under 500 ms. You can also end turns sooner with `END_OF_TURN_CONFIDENCE`, but then the agent interrupts more people who only pause.

## What about 10,000 orders a day?

We have not tested that load. This is the arithmetic:

- At 3 minutes a call and a fifth of the orders in the busiest hour, about 100 calls run at once. Each call has its own Durable Object, so calls do not wait for each other.
- At about 8 model requests a call, the busiest hour needs about 270 requests a minute. Workers AI allows [300 a minute](https://developers.cloudflare.com/workers-ai/platform/limits/) by default. Ask for more before you start.

## What we do not know yet

- How it does on real phone calls, with accents, noise and bad lines.
- How it does with a menu of 500 products. Then the prompt gets long, and you may have to look products up first.
- If the comparison holds for larger models. We tested one, on 48 calls, with callers that we wrote ourselves.

## Try it

```bash
npx giget@latest gh:kuralle/syrinx/examples/06-order-taking my-shop
```

The [tutorial](/getting-started/take-orders/) takes you from there to your own menu and a phone number. The callers are in `eval/cases.ts`. If you find an order that it gets wrong, [tell us](https://github.com/kuralle/syrinx/issues).

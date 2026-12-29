---
title: Take orders by phone and chat
description: Set up a production-ready order-taking voice agent on Cloudflare Workers, add your own menu and rules, connect your till and a Twilio number.
---

In this tutorial you start from a template that takes orders by voice and in a chat. You then put in your own products and rules, send orders to your own system, test it with 60 callers, and connect a phone number.

The template sells groceries: 50 products with kinds, sizes and weights. You need no provider keys, because every model runs on Cloudflare Workers AI. To read why it is built this way, see [Keep the menu in the prompt and the rules in code](/blog/menu-in-the-prompt-rules-in-code/).

## Before you start

- Node.js 22
- A [Cloudflare account](https://dash.cloudflare.com/sign-up). Calls use Workers AI on this account, also in local development.
- A microphone
- For phone calls: a [Twilio](https://www.twilio.com/) account with a number

## 1. Create your project

```bash
npx giget@latest gh:kuralle/syrinx/examples/06-order-taking my-shop
```

This copies the template from GitHub. Install its packages, choose a key that opens your page, and start the agent:

```bash
cd my-shop
npm install
echo "ACCESS_KEY=choose-a-long-random-key" > .dev.vars
npm run dev
```

The first time, Wrangler opens a browser to log in to Cloudflare.

## 2. Place an order

Open `http://localhost:8787/?key=<ACCESS_KEY>` and select **Call**. Try these:

| Say | What happens |
|---|---|
| "Two big bags of basmati rice and some eggs" | The rice is added. Mia asks which eggs |
| "Make that three bags" | The number changes. Nothing is added twice |
| "Three packs of sugar, two kilos each" | The shop sells 4 kilos at most, so she refuses |
| "That's all, I'm Ann" | She reads the order and the price back |
| Interrupt the read-back with "yes, yes" | She reads the lines you did not hear, then asks again |

Your order is on the right of the page while you talk. You can also write.

## 3. Put in your own products

Everything you sell is in `src/menu.ts`. `each` is for things you count, and `byWeight` is for things you weigh. Prices are in cents:

```ts
each("eggs", "eggs", { "free range, box of 6": 240, "free range, box of 12": 450 }, { most: 5 }),
byWeight("minced-beef", "minced beef", 1350, { alsoCalled: "ground beef" }),
```

- Put a comma between the kind and the size. The agent asks for one part at a time: first "free range or barn?", then "6 or 12?".
- `alsoCalled` lists other names that your customers use. In our tests, "ground beef" became ground coffee until we added this.
- `most` is the most you sell in one order.
- `soldOut` holds the sentence that the caller hears, for example `"It is back on Thursday."`

Change the shop's name, address and hours in `SHOP`, in the same file.

## 4. Put in your own rules

A rule is a function. It gets the whole order, and returns a sentence when something is wrong:

```ts
export const ORDER_RULES: readonly Rule[] = [
  (lines) =>
    lines.length > 30 ? "We can pack at most 30 different things in one order." : undefined,
];
```

- `ORDER_RULES` are checked after each change. A change that breaks a rule is refused, and the caller hears your sentence.
- `CHECKOUT_RULES` are checked when the caller wants to finish, for example for a minimum order.

Do not add the rules to the prompt. The caller hears the sentence from your code, so the model does not need to know them.

Offers such as "3 for 2" are in `OFFERS`. The prompt mentions them, and code takes them off the price.

Add a test for each rule in `test/order.test.ts`, and run `npm test`.

## 5. Receive the orders

Add the address of your till, kitchen screen or shop system to `.dev.vars`:

```bash
ORDER_WEBHOOK_URL=https://shop.example.com/orders
ORDER_WEBHOOK_TOKEN=a-secret-your-system-checks
```

Each placed order arrives as a `POST` request:

```json
{
  "id": "7572d08b-7b18-4304-a4af-91c0f0e98d0a",
  "number": "8332",
  "name": "Ben",
  "phone": "+15550001111",
  "lines": [{ "product": "coffee", "choice": "beans, 1 kilo", "quantity": 1 }],
  "cents": 1890,
  "placedAt": "2026-12-29T04:56:36.914Z"
}
```

Answer with a `2xx` status when you have saved the order. If you answer with anything else, or not within 10 seconds, the agent sends it again after 5 seconds, then 10, and later every 10 minutes. It stops after 50 attempts, about 7 hours.

**Check the `Idempotency-Key` header.** It is the order's `id`. When your answer gets lost, the same order comes twice, and this key tells you that you already have it.

## 6. Test with 60 callers

A voice agent can sound right and still write down the wrong order. So the template has 60 written callers that change their minds, leave things out, and ask for too much. Each passes only when the placed order is exactly right.

Leave `npm run dev` running, and in a second terminal run:

```bash
SHOP_URL=http://localhost:8787 ACCESS_KEY=<your key> npm run callers
```

You see the full conversation of each call that went wrong. When you change the menu, also change the callers in `eval/cases.ts`:

```ts
places("swaps a size", ["A one kilo bag of rice.", "Sorry, the five kilo bag.", DONE], "1 basmati-rice (5 kilo bag)"),
```

Set `REPEAT=3` to run each caller three times, because a model does not always do the same. Set `ONLY="sugar"` to run only the callers with that word in their name.

## 7. Deploy

```bash
npx wrangler secret put ACCESS_KEY
npx wrangler secret put ORDER_WEBHOOK_URL
npx wrangler secret put ORDER_WEBHOOK_TOKEN
npm run deploy
```

Open the address that Wrangler prints, with `?key=<ACCESS_KEY>` at the end.

## 8. Connect a phone number

1. Add your Twilio auth token. The agent uses it to refuse calls that do not come from Twilio.

   ```bash
   npx wrangler secret put TWILIO_AUTH_TOKEN
   ```

2. In the Twilio console, open your number. Under **A call comes in**, choose **Webhook**, enter `https://<your worker>/incoming-call`, and select **HTTP POST**.

3. Call the number.

To pass callers to a person, also set `TWILIO_ACCOUNT_SID` and `SHOP_PHONE`. The caller is then connected to that number. To let the person hear a summary first, add a [transfer desk](/telephony/codecs-dtmf-transfer/#brief-the-person-who-answers-twilio).

:::caution
We tested the phone line with a program that speaks Twilio's protocol, not with a real call. Make your own test calls before you give the number to customers.
:::

## Before you go live

- **Ask Cloudflare for a higher limit.** Workers AI allows [300 text generation requests a minute](https://developers.cloudflare.com/workers-ai/platform/limits/) by default. A call needs about 8. At 10,000 orders a day with a fifth of them in the busiest hour, that is about 270 a minute on average, so a busy minute goes over.
- **Set how many calls you take at once.** The template takes 100, which is about what the default limit allows. After that, a caller hears that all lines are busy. Change `MOST_CALLS_AT_ONCE` in `src/order-desk.ts`.
- **Replace the access key.** One key in the address is fine for a test. For customers, put your own login in front of the page, in `src/index.ts`.
- **Tell callers that they talk to an AI,** and follow the rules where you are. The greeting is in `answer`, in `src/order-desk.ts`.
- **Watch the logs.** Each change writes `order changed`, each answer writes `reply started`, and each failed delivery writes `order not delivered`. Set an alert on the last one. To see how long each step of a call takes, set `TRACES_URL` to an [OpenTelemetry](/reference/observability/#trace-each-call) address. No words of the call are sent.
- **Listen to real calls,** and add each mistake to `eval/cases.ts`.

## Next steps

- [Keep the menu in the prompt and the rules in code](/blog/menu-in-the-prompt-rules-in-code/)
- [Kuralle agents](/guides/kuralle/)
- [Twilio](/telephony/twilio/)
- [Voice isolation](/guides/voice-isolation/), for callers in noisy places

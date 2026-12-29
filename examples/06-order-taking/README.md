# Order taking: a shop that takes orders by phone and in a chat

Mia takes orders for a small grocery shop: 50 products with kinds, sizes and weights, limits, an offer and a minimum order. She works on a web page, by chat and on a Twilio phone number. Every model runs on Cloudflare Workers AI, and you need no provider keys.

The menu is in the prompt. The rules, the prices and the order are in code.

- [Set it up step by step](https://syrinx.asyncdot.com/getting-started/take-orders/)
- [Why it is built this way, with measurements](https://syrinx.asyncdot.com/blog/menu-in-the-prompt-rules-in-code/)

## Start your own

```bash
npm create cloudflare@latest -- my-shop --template=kuralle/syrinx/examples/06-order-taking
cd my-shop
echo "ACCESS_KEY=choose-a-long-random-key" > .dev.vars
npm run dev
```

Open `http://localhost:8787/?key=<ACCESS_KEY>`. Calls use Workers AI on your account, also in local development.

## Make it yours

| You want to change | File |
|---|---|
| Products, prices, limits, offers, opening hours | `src/menu.ts` |
| What the agent says and how she talks | `INSTRUCTIONS` in `src/order-taker.ts` |
| Models, voice and timing | `src/order-desk.ts` |
| The callers that test it | `eval/cases.ts` |

`src/order.ts` applies the rules, and you rarely need to change it. `src/one-call.ts` speaks what a tool returns without asking the model again. `src/phone.ts` answers Twilio.

## Settings

| Name | Needed | What it does |
|---|---|---|
| `ACCESS_KEY` | Yes | Opens the web page and the chat |
| `ORDER_WEBHOOK_URL` | To receive orders | Each placed order is sent here as JSON |
| `ORDER_WEBHOOK_TOKEN` | No | Sent as `Authorization: Bearer …` with each order |
| `TWILIO_AUTH_TOKEN` | For phone calls | Checks that a call comes from Twilio |
| `TWILIO_ACCOUNT_SID`, `SHOP_PHONE` | For transfers | Passes a caller to a person on this number |
| `TRACES_URL` | No | Sends the timing of each call to an OpenTelemetry tool, without the words |
| `TRACES_AUTHORIZATION` | No | The `Authorization` header for that tool |

The shop takes 100 calls at the same time. After that, a caller hears that all lines are busy. Change `MOST_CALLS_AT_ONCE` in `src/order-desk.ts`.

## Test it

```bash
npm test
```

This checks the rules and the conversation without a model. To test with the real model, start `npm run dev` and run 60 written calls against it:

```bash
SHOP_URL=http://localhost:8787 ACCESS_KEY=<your key> npm run callers
```

Each call passes only when the placed order is exactly right. In our last run, 180 of 180 calls passed.

## Limits

- No real phone call has been made with this template. We tested the phone line with a program that speaks Twilio's protocol.
- Mia starts to speak about 2 seconds after the caller stops, measured on one laptop. See the blog post for the parts.
- A placed order cannot be changed. The caller is passed to a person.
- The shop does not take payments. Customers pay when they collect.
- The shop and its prices are invented.

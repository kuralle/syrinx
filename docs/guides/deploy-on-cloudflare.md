# Deploy on Cloudflare Workers

The maintained procedure is on the documentation site: [Deploy on Cloudflare Workers](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/). Its source is [`deploy-on-cloudflare.md`](../../apps/docs/src/content/docs/guides/deploy-on-cloudflare.md).

## Find a section

| Task | Section |
|---|---|
| Check what you need | [Prerequisites](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/#prerequisites) |
| Deploy the reference Worker | [Steps](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/#steps) |
| Run sessions in US-East | [How US-East placement works](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/#how-us-east-placement-works) |
| Confirm that it works | [Verification checks](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/#verification-checks) |
| Fix or roll back a deployment | [Troubleshooting and recovery](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/#troubleshooting-and-recovery) |
| Add voice to your own Worker | [Add voice to your own Worker](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/#add-voice-to-your-own-worker) |

## Source

- [`packages/server-workers`](../../packages/server-workers/README.md): the reference Worker.
- [`packages/cf-agents`](../../packages/cf-agents/README.md): `withVoice(Agent, options)`.

# Dispatch

Run, watch and manage autonomous agents. Describe the result you want, press Run, and step in only when an agent needs you.

- **Runs**: start work, see what is happening, answer anything that needs you.
- **Routines**: work that starts by itself, including a morning brief and check-ins across your apps.
- **Agents**: saved instructions, a cost level and what each agent can reach. Your skills and what Dispatch remembers about you are here too.
- **Apps**: what agents can use. Sign-ins are encrypted, and agents never see them.

## Try it

    npm install
    npm run demo      # simulated model, no key, nothing spent

## Run it

Needs Node 22.13 or later.

    APP_PASSWORD='choose-a-long-one' npm start

Open http://localhost:3000 and paste an Anthropic API key. If you leave out `APP_PASSWORD`, one is created and printed.

## Connect apps

Open **Apps**, pick one and follow its steps. Turn it on for an agent under **Agents**. One-click apps need nothing else; the others need credentials you create in that service.

| App | How it connects | Good to know |
|---|---|---|
| Outlook, Google, TikTok | Sign in on their page, using an app you register with them | TikTok is read-only here and needs Dispatch on https |
| Bank and credit cards | Sign in to your bank on Plaid's page | Read-only: balances, transactions, payments due. No card numbers, payments or transfers |
| Notion, Linear, Jira and Confluence, Stripe, PayPal, Square, Intercom, Canva, Webflow, Vercel, Sentry | One click, then sign in on their page | Their own tools, over MCP |
| GitHub, Slack | Paste a token | |
| AWS | Access key | Start with the ReadOnlyAccess policy |
| Telegram | Bot token | A bot, not your personal account |
| Instagram | Token from your Meta app | Business and creator accounts only |
| WhatsApp | WhatsApp Business token | Sends only. Personal accounts and received messages are not available |
| Signal | A bridge you run (signal-cli-rest-api) | Unofficial: Signal has no API |
| Another connector | Its MCP address | Every action waits for approval, because Dispatch cannot vouch for it |
| Another service | Address and key | Any HTTPS API |

## Deploy it

**On Render, without managing a server.** Choose New > Blueprint, pick this repository and enter a password. `render.yaml` sets up the app, its disk, HTTPS and the browser.

**On your own server** (2 GB of memory or more) with Docker:

    cp .env.example .env      # fill in APP_PASSWORD, APP_SECRET and DOMAIN
    docker compose --profile https up -d --build      # https://DOMAIN, certificate included

Without `--profile https` it is only on http://localhost:3000. On any other container host, deploy the `Dockerfile`, attach a persistent disk at `/data`, set `APP_PASSWORD`, `APP_SECRET` and `TRUST_PROXY=1`, and run **one** instance. The health check is `/healthz`.

Then open it, connect Anthropic and an app, and turn on the morning brief under Routines. For notifications on an iPad or iPhone, add Dispatch to the Home Screen first and turn them on from there.

Always put HTTPS in front of it when it is reachable from the internet. To back up, stop the app and copy `/data`; you also need `APP_SECRET` to read the saved keys.

| Variable | Default | |
|---|---|---|
| `APP_PASSWORD` | created on first start | Sign-in password. Changing it signs everyone out. |
| `APP_SECRET` | created in the data folder | Encrypts saved sign-ins. Set it yourself so it is not stored beside the data. |
| `ANTHROPIC_API_KEY` | | Used if no key is connected in the app. |
| `DATA_DIR`, `PORT`, `HOST` | `./data`, `3000`, `0.0.0.0` | |
| `BROWSER_URL` | set by Compose and Render | The browser container. Without it, agents still search and read the web. |
| `BROWSER_PATH` | | Or a Chromium on this machine, for local use. |
| `TRUST_PROXY` | | Set to `1` only behind a proxy that sets `X-Forwarded-*`. |

## How it works

    goal → orchestrator → queue → agents ⇄ gateway → Claude, web, your services
                            ↑        ↓
                            └─ checker → result      (you, when needed)

| Part | What it does | Where |
|---|---|---|
| Orchestrator | Splits a goal into at most 6 steps and runs independent ones in parallel | `server/engine.js` |
| Queue | Stored in SQLite, with a checkpoint after every turn, so a restart resumes the work | `server/db.js` |
| Agent pool | One agent per ready step, up to your limit | `server/engine.js` |
| Gateway | Adds credentials, reserves budget before each call, records cost, holds changes for approval | `server/gateway.js` |
| Checker | Reviews work, sends it back with a note, moves up a model, and asks you after three tries | `server/engine.js` |
| Apps | One entry per app: how to connect, sign requests, and tell reading from changing | `server/catalog.js` |
| Routines | Schedules in your time zone, the brief and check-ins | `server/routines.js`, `server/clock.js` |
| Connectors | One-click apps and their sign-in | `server/mcp.js` |
| Browser | Reads freely; holds anything that would send data until you allow it | `server/browser.js` |
| Notifications | Encrypted for each device | `server/push.js` |
| Cost levels | The only place models, prices and limits are set | `server/modes.js` |

| | Save | Balanced | Best |
|---|---|---|---|
| Planning | none | Opus | Opus |
| Work | Haiku | Haiku or Sonnet, by difficulty | Opus |
| Checks | final answer | every step | every step |
| Budget per run | $0.50 | $2 | $10 |

### Limits worth knowing

- **The browser is not signed in anywhere**, and agents cannot type passwords or card numbers.
- **The computer** is Anthropic's code execution sandbox. It has no internet. Agents without web search may be billed for its running time, which budgets do not count.
- **Briefs and check-ins only look.** They offer tasks, and nothing happens until you press Start.
- **Memory** is learned from what you write, never from websites, emails or files. Turn it off or edit it under Agents.
- **One process.** Agents mostly wait on the network, so one instance can run many at once (the setting allows 100), but your Anthropic rate limit usually comes first. Running several instances would need a shared database.
- **One user.** Everyone with the password has full access.
- **Budgets are strict but not exact.** The most a call's text could cost is reserved first. Web search fees and pages read inside a call are only known afterwards, so a run can pass its limit slightly.
- **Reading runs without asking.** Each app in the catalog defines what counts as reading. For a service you add yourself, every GET does. Give agents the least access they need.
- **Web search** must be allowed for your organization in the Claude Console.
- **Data retention.** Opus 5.6 needs 30-day data retention on your Anthropic account.
- Declined model requests on Sonnet and Opus are retried on Anthropic's recommended fallback model.

## Develop

    npm test

The tests run the real server and SDK against a local stand-in for the model API. `docs/architecture.html` is the original design.

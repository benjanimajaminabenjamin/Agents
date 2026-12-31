# Dispatch

Run, watch and manage autonomous agents. Describe the result you want, press Run, and step in only when an agent needs you.

- **Runs**: start work, see what is happening, answer anything that needs you.
- **Agents**: saved instructions, a cost level and what each agent can reach.
- **Keys**: credentials, encrypted. Agents never see them.

## Try it

    npm install
    npm run demo      # simulated model, no key, nothing spent

## Run it

Needs Node 22.13 or later.

    APP_PASSWORD='choose-a-long-one' npm start

Open http://localhost:3000 and paste an Anthropic API key. If you leave out `APP_PASSWORD`, one is created and printed.

## Deploy it

On any machine with Docker:

    cp .env.example .env      # fill in APP_PASSWORD and APP_SECRET
    docker compose up -d                      # http://localhost:3000
    docker compose --profile https up -d      # https://DOMAIN, certificate included

On a container host (Render, Railway, Fly and so on): deploy the `Dockerfile`, attach a persistent disk at `/data`, set `APP_PASSWORD`, `APP_SECRET` and `TRUST_PROXY=1`, and run **one** instance. The health check is `/healthz`.

Always put HTTPS in front of it when it is reachable from the internet. To back up, stop the app and copy `/data`; you also need `APP_SECRET` to read the saved keys.

| Variable | Default | |
|---|---|---|
| `APP_PASSWORD` | created on first start | Sign-in password. Changing it signs everyone out. |
| `APP_SECRET` | created in the data folder | Encrypts saved keys. Set it yourself so it is not stored beside the data. |
| `ANTHROPIC_API_KEY` | | Used if no key is connected in the app. |
| `DATA_DIR`, `PORT`, `HOST` | `./data`, `3000`, `0.0.0.0` | |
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
| Cost levels | The only place models, prices and limits are set | `server/modes.js` |

| | Save | Balanced | Best |
|---|---|---|---|
| Planning | none | Opus | Opus |
| Work | Haiku | Haiku or Sonnet, by difficulty | Opus |
| Checks | final answer | every step | every step |
| Budget per run | $0.50 | $2 | $10 |

### Limits worth knowing

- **One process.** Agents mostly wait on the network, so one instance can run many at once (the setting allows 100), but your Anthropic rate limit usually comes first. Running several instances would need a shared database.
- **One user.** Everyone with the password has full access.
- **Budgets are strict but not exact.** The most a call's text could cost is reserved first. Web search fees and pages read inside a call are only known afterwards, so a run can pass its limit slightly.
- **GET means read.** GET requests to your services run without asking. Give agents keys with the least access they need.
- **Web search** must be allowed for your organization in the Claude Console.
- **Data retention.** Opus 5.6 needs 30-day data retention on your Anthropic account.
- Declined model requests on Sonnet and Opus are retried on Anthropic's recommended fallback model.

## Develop

    npm test

The tests run the real server and SDK against a local stand-in for the model API. `docs/architecture.html` is the original design.

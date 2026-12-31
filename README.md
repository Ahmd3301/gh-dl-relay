# gh-dl-relay

A GitHub Actions run that stays alive until told to stop, joined to a fixed
hostname over a Cloudflare Tunnel and driven from a Cloudflare Worker.

Phase 1 was the control path: start, prove the hostname answers through the
tunnel, stop cleanly. Phase 2 puts Telegram in front of it and runs a local
Bot API server inside the runner. Downloading and delivery are the next
phase; nothing here downloads media.

## Pieces

| Piece | Where |
| --- | --- |
| Front door (Worker) | `https://dl.binlab.qzz.io` |
| Runner hostname (tunnel) | `https://dl-run.binlab.qzz.io` |
| This repository | `https://github.com/Ahmd3301/gh-dl-relay` |
| Workflow | `.github/workflows/dl-relay.yml` |
| Runner control server | `runner/server.mjs` |
| Worker source | `worker/index.mjs` |
| Local Bot API server setup | `runner/tg-setup.sh` |
| Big-file test | `runner/tg-test.sh` |

## How it works

1. `POST /start` on the Worker. It asks GitHub whether a run is already
   queued or running. If one is, it answers `already_running` and does
   nothing. Otherwise it dispatches the workflow and returns the run id and
   link.
2. The run starts a small HTTP server on `127.0.0.1:8080`, then runs
   `cloudflared tunnel run` with the tunnel token, so
   `https://dl-run.binlab.qzz.io` reaches that server.
3. The run prints `READY` only after the public hostname itself answers
   `200` on `/health`. A registered tunnel that is not routable is treated
   as a failure.
4. `POST /stop` on the Worker calls the runner's `/stop` with the shared
   relay key and the run id. The runner marks the stop, the shell loop
   closes the tunnel and the server, and the job exits `0`. If the runner
   cannot be reached (queued run, tunnel down), the Worker cancels the run
   through the GitHub API instead and says which path it used.
5. The run closes itself at 5.5 hours (`RUNTIME_SECONDS=19800`), counted
   from the first step of the run, so it never reaches GitHub's 6 hour
   ceiling. The job timeout is 355 minutes as a backstop.

## Telegram

The bot is the front door for people; the Worker answers Telegram and the
runner's local Bot API server does the heavy uploads.

1. The bot token, `api_id` and `api_hash` are kept in the Worker's KV
   namespace, never in this repository and never in a page. The Worker sends
   nothing back that contains the token.
2. The Worker receives updates at `POST /tg/webhook`, which only accepts a
   request carrying the `X-Telegram-Bot-Api-Secret-Token` header set at
   webhook registration. The first chat that talks to the bot claims it; every
   other chat is ignored.
3. Commands: `/start` (welcome and inline buttons), `/help`,
   `/On GitHub`, `/Off GitHub`, `/testfile`.
4. When a run is live, `runner/tg-setup.sh` pulls the bot settings from the
   Worker over the tunnel, starts `aiogram/telegram-bot-api` in `--local` mode
   on `127.0.0.1:8081`, and registers the same webhook on that session so
   updates keep reaching the Worker whichever session Telegram picks.
   Because the bot is logged in on two servers, Telegram can deliver the same
   update twice. A Durable Object (`Dedupe`) claims each update id, so every
   message is answered exactly once.
5. The local server lifts Telegram's 50 MB upload limit to 2000 MB.
   `runner/tg-test.sh` generates a 60 MB file and sends it through the local
   server to prove it; the same test is available from the bot as `/testfile`
   and its result is visible at `GET /tg/status` on the runner hostname.

## Endpoints

Public:

- `GET /` service banner
- `GET /health` proxied through the tunnel to the runner

With the control key (`x-dl-key` header or `?key=`):

- `GET /bot/config` bot settings for the runner (relay key, not the control key)
- `GET /status` whether a run is live, with its link
- `POST /start` start a run if none is active
- `POST /stop` stop the live run cleanly

## Configuration

Nothing secret lives in this repository. The run reads:

Secrets (Settings → Secrets and variables → Actions):

- `TUNNEL_TOKEN` the Cloudflare Tunnel token for `gh-dl-relay`
- `RELAY_KEY` shared with the Worker; authorizes `/stop` on the runner

Variables:

- `NAMED_TUNNEL_URL` default `https://dl-run.binlab.qzz.io`
- `CLOUDFLARED_VERSION` pinned cloudflared release, default `2026.12.2`

The Worker keeps its own secrets (`GH_TOKEN`, `CONTROL_KEY`, `RELAY_KEY`)
in Cloudflare, not here.

## Running it by hand

Actions → **DL relay** → *Run workflow*. The run behaves the same; stop it
from the Worker or cancel it in the Actions UI.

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

Two Telegram sessions receive the same updates, and each answers only its own
half. That is what gives one reply per message.

- The Worker's webhook session answers **/On GitHub** and **/Off GitHub** and
  nothing else. It drops every other update and forwards nothing.
- The runner's local Bot API session answers everything else: /start, /help,
  buttons, /testfile60, /testfile100, /testfile200, and in the next phase the
  downloads, uploads and progress edits. It ignores /On and /Off so a start or stop never happens
  twice.
- While the runner is down only /On answers. Nothing else replies, by design.

How the runner gets its updates: the local Bot API server
(`aiogram/telegram-bot-api`, `--local`, on 127.0.0.1:8081) registers a webhook
pointing at the control server's `POST /tg/update`, guarded by the same
`X-Telegram-Bot-Api-Secret-Token` header. The bot token, `api_id`, `api_hash`,
the owner chat id and that secret are read from the Worker at
`GET /bot/config`, over the tunnel, with the relay key.

The local server also lifts Telegram's 50 MB upload limit to 2000 MB.
`runner/tg-test.sh` generates a file of the requested size and sends it
through the local server; `/testfile60`, `/testfile100` and `/testfile200`
run it from the bot. The token reaches the script through its environment,
never on a command line.

## The download flow

`runner/flow.mjs` owns it, and one message carries the whole thing: every
step edits that message, and every screen has inline Back and Refresh.

1. A link starts it. The first screen asks for the User-Agent, with Skip.
2. Then the Referer, with Skip.
3. Then `KEY:IV`, with Skip.
4. Qualities read from the manifest, each with a cross that becomes a tick
   when tapped. Continue refuses to move until one is ticked.
5. Audio tracks the same way.
6. Captions, with Skip.
7. Download or Delete.

Download runs `N_m3u8DL-RE` with the headers and key the person typed, the
audio language and subtitle format they chose, and
`-M format=mp4:skip_sub=...`. The same message then shows Downloading with
yt-dlp's - no, with N_m3u8DL-RE's own percentage, then Uploading with a bar
built from the bytes actually streamed to the local Bot API server. A file
over Telegram's 2000 MB ceiling is refused before the upload with a message
saying to pick a lower quality, and an upload failure is written to the same
message instead of leaving it at 0%.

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

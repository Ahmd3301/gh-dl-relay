# gh-dl-relay

A GitHub Actions run that stays alive until told to stop, joined to a fixed
hostname over a Cloudflare Tunnel and driven from a Cloudflare Worker.

This is phase 1: the control path only. It starts, proves the hostname
answers through the tunnel, and stops cleanly. No downloading, no Telegram,
no file serving yet.

## Pieces

| Piece | Where |
| --- | --- |
| Front door (Worker) | `https://dl.binlab.qzz.io` |
| Runner hostname (tunnel) | `https://dl-run.binlab.qzz.io` |
| This repository | `https://github.com/Ahmd3301/gh-dl-relay` |
| Workflow | `.github/workflows/dl-relay.yml` |
| Runner control server | `runner/server.mjs` |
| Worker source | `worker/index.mjs` |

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

## Endpoints

Public:

- `GET /` service banner
- `GET /health` proxied through the tunnel to the runner

With the control key (`x-dl-key` header or `?key=`):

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

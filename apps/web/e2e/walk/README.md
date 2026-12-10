# The groups walk

A scripted walk through atmo's groups pages in a real browser, against a real group host on a
local test network, that leaves pictures, a video per browser and one `index.html` per run for
review. It is not part of the app's tests and no CI runs it. `E2E-PLAN.md` says how it could
become e2e tests.

- `../groups-port.walk.mjs`: the walk. Sections `setup`, `browse`, `join`, `post`, `limits`,
  `members`.
- `run-walk.sh`: runs it with the network's settings.
- `start-worker.sh`: builds, migrates and serves the checkout's Worker on the network.
- `network/`: the network: `snowglobe.yml` and three helpers for Docker Desktop.

Every account on the network is made up and exists only there. The walk refuses to start unless
the network's domain is `<name>.local.snowglobe.at`.

## 1. The network (WSL or Linux, Docker)

Snowglobe 0.9.0 (`npm:@openmeet/snowglobe@0.9.0`; it builds group host 0.15.0 from source, a few
minutes the first time). Copy `network/` to a folder of its own, then in that folder:

1. Make `lexicons/` beside `snowglobe.yml`: the files under this repo's `apps/web/e2e/lexicons/`,
   plus `lexicons/org/` from the atmo-groups repo (the `org.atgrp` permission sets the PDS
   resolves at sign-in).
2. `./sg up`, then `./txt.sh`, then `./fix-upstream.sh`.
   - `sg` sets `SG_ROUTER=off SG_BIND=127.0.0.1`, which Docker Desktop needs.
   - `txt.sh` starts a second DNS server beside the group host's that answers the `_lexicon`
     TXT records; the group host (`DNS_SERVERS=127.0.0.1:5353` in `snowglobe.yml`) can't read
     the calendar permission set without it. Rerun it when the DNS container is recreated.
   - `fix-upstream.sh` points the proxy's upstream for atmo at an IPv4 address; Docker Desktop
     otherwise tries IPv6 and answers 502 in bursts. Rerun after every `up` or `app`.
3. To stop: `docker rm -f atmoport-txt; ./sg down -v` (removes the accounts too).

## 2. The settings folder

`WALK_NET_DIR` (default `~/atmo-walk`; on Windows a folder Git Bash and Node both reach) holds:

| File | What | How |
| --- | --- | --- |
| `atmo.env` | the Worker's settings: the `atmo` app's env in `snowglobe.yml` (`OAUTH_PUBLIC_URL`, `GROUP_HOST_URL`, `PUBLIC_*_URL`, `BOT_*`, …) | `./sg env --app atmo --secrets --dotenv` |
| `walk.env` | the walk's: `WALK_ATMO`, `WALK_DOMAIN`, `WALK_PLC`, `WALK_PDS`, `WALK_HOST`, `WALK_HOST_DID`, `ALICE_`/`BOB_`/`CAROL_` `HANDLE`, `DID`, `PASSWORD` | `./sg env --app walk --secrets --dotenv` |
| `ca.crt` | the network's own certificate authority | from the network's state folder (`./sg certs`) |
| `secrets/` | the Worker's key, cookie and cron secrets | made by `start-worker.sh` on first use |
| `evidence/` | what each run leaves | written by the walk |

Both env files hold passwords of made-up accounts: keep the folder out of any repo, and make
the files again after a new `up` (passwords and DIDs change). The `env` commands above are how
the 12-09 files were meant to be made; check that each line is `NAME=value` before use.

## 3. Build and serve

In the checkout: `pnpm install`, and Playwright's Chromium (`pnpm --filter web exec playwright
install chromium`; it brings the ffmpeg that video needs). Then, from Git Bash:

```sh
apps/web/e2e/walk/start-worker.sh build
apps/web/e2e/walk/start-worker.sh migrate   # once per settings folder
apps/web/e2e/walk/start-worker.sh serve     # leave it running
```

A built Worker, not the dev server: the group host signs in at atmo's https name through the
proxy, and the dev server could not be walked that way (12-08).

## 4. Walk

```sh
apps/web/e2e/walk/run-walk.sh                    # every section
apps/web/e2e/walk/run-walk.sh members            # setup, then one section
WALK_FRESH=1 apps/web/e2e/walk/run-walk.sh       # new groups and sign-ins, earlier answers cleared
```

`setup` always runs what it still needs. `WALK_HEADED=1` shows the browser; `WALK_VIDEO=0`
turns video off.

## 5. What a run leaves

Each run writes `evidence/runs/<time>/`:

- `index.html`: open this. Every step in order with pass or fail, its checks, its pictures, and
  links into each browser's video at the step's start.
- `NN-<name>.png`: the named pictures; `NN-fail-*.png` and `.txt` beside each failed check (the
  `.txt` holds the check's whole text and the page's).
- `video/*.webm`: one per browser (visitor, alice, bob, carol), in the order they were opened.
  They show the test accounts signing in at their PDS (the password field shows dots).
- `walk.log`, `results.json`.

Kept between runs in `evidence/`, and wiped by `WALK_FRESH=1` except the last: `state.json` (the
run's groups and events), `browser-*.json` (each test account's signed-in browser; don't share),
and `walk-groups.json` (every group the walk has made, so later runs can clear old answers).

## Things the walk does about its surroundings

- **Proxy 504s.** On Docker Desktop the proxy answers 504 in bursts, mostly for script chunks.
  When a page load meets one (a 5xx for a chunk, nginx's own 502/503/504 page, a failed dynamic
  import), the walk reloads it, up to 3 times, and logs each reload as `[proxy]`. Any other 5xx
  from atmo (a 502 or 503 of its own included) is never reloaded away: it fails the step. Clicks are not
  retried; a step that fails after proxy trouble says so in a note.
- **Leftover answers.** The test accounts are the same every run. Before `members` (and at the
  start with `WALK_FRESH=1`) the walk deletes alice's and bob's RSVPs from the calendars of groups
  the walk made (remembered in `evidence/walk-groups.json`, or found at this group host by
  the handle the walk gives them: `hill` or `dale` and a run id that reads as a time in the last
  year), and their public RSVPs to those groups' events, so Your events
  (which shows six) isn't filled by old runs. It touches nothing else.

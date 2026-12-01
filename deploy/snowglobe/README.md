# atmo on a snowglobe globe

How the atmo that runs on a globe (lighthouse today, at https://atmo.lighthouse.snowglobe.at) is
built and updated. Each script's header has its own details; this page covers the order of steps
and the parts that live outside this repo.

## Which branch is deployed

This branch, `deploy/lighthouse-groups-6`, runs groups (Atmosphere Groups, `org.atgrp`, at the
globe's group host) beside a person's private events. It is the top of the groups stack, on
upstream `main` (which has private events, #105, open to everyone since #131), plus commits of our
own that never go upstream:

```
upstream/main (flo-bit)                   #105, #130, #131: private events, open to everyone
  └ feat/groups-link-group                link a group and post as it; browse groups
     └ feat/groups-join                   join, ask to join, cancel, leave
        └ any group host, a public group's name and picture, members-only events,
          the members page
           └ feat/groups-manage         group settings and picture, the Roles menu,
                                        the Event poster role
              └ deploy/lighthouse-groups-6  + the demo strip (PUBLIC_NETWORK_NOTICE)
                                          + this folder
                                          + deploy/vendor: atmo-kit with the groups changes, packed
```

The kit commit stands in for a kit release: the groups stack needs five atmo-kit changes that no
release has yet (atmo-kit `integration/groups-kit-2` on tompscanlan's fork, kit 0.23.0 with those
five merged, packed with `pnpm pack`).
Drop it, and move to the release, once there is one.

It is rebuilt, not merged: these commits are cherry-picked onto the groups stack's newest head.
A rebuild gets a new branch name, so the commit behind the last image stays on the fork; a fix to
the same build fast-forwards it.

## What the globe must run

- **A PDS with spaces: the spaces alpha of 24 Nov or a release from `@atproto/pds` 0.6.0.** The
  alpha is permissioned-data-alpha `1f510f8e`, snowglobe's `spaces-alpha-20261124`; the release is
  `ghcr.io/bluesky-social/pds:0.4.600`, which upstream's e2e tests run. This build names spaces
  `at:space/…`, as both do, and no longer reads the older alpha's `at://…/space/` form, so a PDS on
  the 11/12 alpha or older does not work. Its Spaces packages (`@atproto/space` 0.1.0) match the 24
  Nov alpha's apart from version, and the `com.atproto.space` lexicons differ only in descriptions.
  The release numbers its database migrations differently from the alpha, so moving an alpha PDS to
  it is not a plain image change: plan that move on its own. The PDS migrates its databases on
  start and cannot go back by image alone: back up its `/data` before any move.
- **A group host**: bluesky-social/group-host 0.8.0, as snowglobe's `kind: atgrp` runs it on
  `feat/group-host-0.8.0` (with its patch for a private network), reachable from atmo at
  `GROUP_HOST_URL`. Set `HANDLE_RESOLVERS=well-known` (the old `well-known:https` stops 0.8.0 from
  starting), with `EXTRA_CA_CERTS` and `PRIVATE_ADDRESSES=on` as before.
- **Lexicons, published where the globe's PDSes look for them**, before anyone's first permission
  (a failed lookup sticks for about 5 minutes): the spec's 32 `org.atgrp` lexicons, whose
  `org.atgrp.authParticipate` set a person's join asks for, and Lexicon Community's calendar
  lexicons, `community.lexicon.calendar.collection` (the private events space type; its `title` is
  what the consent screen shows) and the `community.lexicon.calendar.authFull` set. `lexicons/`
  here holds them as they were tried, and `app.bsky.authCreatePosts`, which a person's sign-in
  already asks for (a globe that runs atmo today has it). `snowglobe lexicons
  deploy/snowglobe/lexicons` publishes all 35 to a globe's lexicon authority. The `org.atgrp` ones are the spec's; group-host 0.8.0
  carries a later copy, whose `authParticipate` also names three of the host's own methods.
- **The group host able to read `community.lexicon.calendar.authFull`.** A group's sign-in asks
  for that set, and the group host reads another app's set from DNS (`_lexicon.calendar.lexicon.community`,
  through its `DNS_OVER_HTTPS`), then from the globe's PLC and PDS. A set published only on the
  globe is not in public DNS, so the group host's `DNS_OVER_HTTPS` must answer for it inside the
  globe. Without it an admin's approval keeps no posting, and atmo says the role doesn't include
  posting.

## Settings

The network settings (`PUBLIC_PLC_URL` and the rest, apps/web/.env.example) plus
`SPACES_PDS_URL` and the demo strip's `PUBLIC_NETWORK_NOTICE` and
`PUBLIC_NETWORK_NOTICE_URL`, all read when atmo starts. For groups: `GROUP_HOST_URL`, the globe's
group host (setting it turns groups on, and "Make a group" opens its /new page), and
`OAUTH_PUBLIC_URL`, atmo's own https origin, without which a group cannot be approved for posting.
Secrets: `COOKIE_SECRET`, `CLIENT_ASSERTION_KEY` and `CRON_SECRET` (seal-secrets.sh). The worker's
timer posts to `/api/cron` with `CRON_SECRET`, so without it nothing is ingested.

Private events need no setting of their own any more: `PRIVATE_EVENTS` is no longer read, so a
leftover value does nothing and can go.

Turning groups on indexes group declarations written from then on. Older ones (groups made at the
host before) need `contrail backfill --only records`, run with the same `GROUP_HOST_URL` in its
shell. Groups that write nothing after the switch are otherwise missing from "All groups" until
they do.

## Build, check, push the image

From the repo root of a clean checkout of this branch:

```
T=$(git rev-parse --short=12 HEAD)
docker build -q -f deploy/snowglobe/Dockerfile -t ghcr.io/openmeet-team/snowglobe-atmo:$T .
```

Check the image before pushing. Offline, it should start with no network and serve its home page.
The image has no wget or curl, so use node:

```
docker run -d --name atmo-smoke --network none -e ATMO_PUBLIC_HOST=atmo.smoke.test \
  -e ATMO_ENV_FILES=/config/vars.env -v "$PWD/empty.env:/config/vars.env:ro" \
  -v "$PWD/data:/data" ghcr.io/openmeet-team/snowglobe-atmo:$T
docker exec atmo-smoke node -e 'fetch("http://127.0.0.1:8787/").then(r=>console.log(r.status))'
docker rm -f atmo-smoke
```

Then on the globe's own settings: its pages answer, and `/oauth-client-metadata.json` (without
`jwks`) matches the running atmo's. If it differs, a lexicon step comes first, and the PDS caches
client metadata for about 10.5 minutes, so read a sign-in failure after a deploy only after that.

A change to server-side fetches also gets a walk as a built Worker on a local globe before the
push: vite dev allows calls a built Worker refuses.

Push to ghcr. In the scratch pod, docker's default credential helper has no ghcr login, so a
push says `denied` even after a successful login. Push with a throwaway config made from
`GH_TOKEN`, and delete it afterwards:

```
DC=$(mktemp -d); umask 077
python3 -I -c 'import os,json,base64; print(json.dumps({"auths":{"ghcr.io":{"auth":base64.b64encode(("tompscanlan:"+os.environ["GH_TOKEN"]).encode()).decode()}}}))' > $DC/config.json
DOCKER_CONFIG=$DC docker push -q ghcr.io/openmeet-team/snowglobe-atmo:$T
docker inspect --format '{{index .RepoDigests 0}}' ghcr.io/openmeet-team/snowglobe-atmo:$T
rm -rf $DC
```

## Deploy

The globe runs whatever digest `lab-infra` pins (git.tompscanlan.me/tompscanlan/lab-infra,
`globes/<globe>/atmo/workload.yaml`, both containers). ArgoCD app `atmo-<globe>` syncs it from
`main`. To deploy, change both `snowglobe-atmo@sha256:` digests to the new one, commit, and push
`main`; a PDS move goes in the same commit (`globes/<globe>/snowglobe.yml`, then snowglobe-cloud's
`k8s/stamp.mjs` writes `10-workloads.yaml`). This is a production deploy: an agent needs Tom's go,
and the auto-mode classifier may block an agent's push there even with that go, so then Tom runs
the push.

Each boot applies the og image's tables (run.sh). A new D1 migration from upstream would need
the same treatment; check `apps/web/migrations` in the merge.

After the rollout, check from outside the cluster: the pages answer, the demo strip shows, the
demo events list, images load, and the timer's ingest runs with no failed ticks. Then sign in as
the seeded people: `deploy/snowglobe/seed.sh <globe>` is a no-op when the globe is already seeded
and supplies their logins to a check script. `walk.mjs` and `probe-proposal.mjs` here are from the
older opensocial.group line and do not apply to this build. For groups, check by hand: a seeded
person makes a group at the group host, approves posting for it on its page here and posts an
event; another joins it; a members-only event shows to the member and not to someone signed out.

The checks need Playwright; the scripts' headers say where they find it. To run one from a phone
instead of a desktop browser, add `SEED_DEVICE='Pixel 7'` (any Playwright device name; it is still
Chromium, so an Android device is the faithful one).

## Secrets

`seal-secrets.sh` makes atmo's own secrets and seals them for the namespace. `seed.sh` keeps the
seeded people's logins in Secret `globe-seed-logins` in `snowglobe-<globe>`. Neither prints a
value.

## Not this globe: atmo.testnet

atmo.testnet.openmeet.net (Cloudflare Worker `openmeet-atmo`) is throwaway and still runs the
old `feat/groups-opensocial`. To read its deployments from the pod, the API token is in the env
but `CLOUDFLARE_ACCOUNT_ID` is an op:// reference that does not resolve here. Look the ID up
with the token and call the repo's own wrangler:

```
CLOUDFLARE_ACCOUNT_ID=$(curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  https://api.cloudflare.com/client/v4/accounts | jq -r '.result[0].id') \
  apps/web/node_modules/.bin/wrangler deployments list --name openmeet-atmo
```

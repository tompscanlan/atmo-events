# atmo with groups on a local test network

The same setup as Lighthouse, on one machine, seeded with groups and people to look around as.
Needs Docker, git, node 22 or later and pnpm (`corepack enable`). Every account is made up.

1. snowglobe 0.8.0, from its own checkout beside this one:

   ```
   git clone --branch v0.8.0 https://github.com/OpenMeet-Team/snowglobe ../snowglobe
   (cd ../snowglobe && npm ci)
   ```

2. This checkout: `pnpm install`, `pnpm --filter web build`, and the seed's browser once:
   `pnpm --filter web exec playwright install chromium`.

3. The network (deploy/local/snowglobe.yml: two group hosts, PDSes on the 24 Nov spaces alpha, the
   lexicons in deploy/snowglobe/lexicons published), then the DNS answer the group hosts need to
   read the calendar permission set, and the network's certificate trusted by your browser:

   ```
   node ../snowglobe/bin/snowglobe.mjs up -f deploy/local/snowglobe.yml
   node deploy/local/with-doh.mjs ../snowglobe
   node ../snowglobe/bin/snowglobe.mjs trust
   ```

   `up` pulls the group host's image (ghcr.io/openmeet-team/snowglobe-group-host); run
   `with-doh.mjs` again after every `up`.

4. atmo, built, as the globe image runs it (leave it running):
   `node deploy/local/start-atmo.mjs ../snowglobe`. It answers at
   https://atmo.app.groupslocal.local.snowglobe.at.

5. The seed, once:

   ```
   SG_FILE=deploy/local/snowglobe.yml node ../snowglobe/bin/snowglobe.mjs run --app atmo -- node deploy/local/seed.mjs
   ```

   (PowerShell: `$env:SG_FILE='deploy/local/snowglobe.yml'` first.) It prints the groups and the
   people's handles; their passwords are in the snowglobe's `accounts.env`
   (`%LOCALAPPDATA%\snowglobe\groupslocal\accounts.env` on Windows,
   `~/.local/share/snowglobe/groupslocal/accounts.env` elsewhere).

Stop: Ctrl-C atmo, then `node ../snowglobe/bin/snowglobe.mjs down -f deploy/local/snowglobe.yml`
(add `-v` to wipe the network, and delete `deploy/local/.data` with it).

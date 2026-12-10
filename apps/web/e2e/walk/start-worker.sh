#!/bin/bash
# Builds, migrates or serves an atmo-events checkout's Worker on the walk's network, at
# 127.0.0.1:5454 behind the network's proxy (the `atmo` app in network/snowglobe.yml).
#
#   start-worker.sh [build|migrate|serve]   (default serve)
#
# WALK_NET_DIR  the folder holding this network's settings (see README.md): atmo.env and ca.crt.
#               Default ~/atmo-walk. The Worker's own secrets are made once into secrets/ there.
# APP_DIR       the atmo-events checkout to build and serve. Default: the one this script is in.
# Nothing here prints a secret.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
net=${WALK_NET_DIR:-$HOME/atmo-walk}
app=${APP_DIR:-$(cd "$here/../../../.." && pwd)}
native() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1

for f in atmo.env ca.crt; do
	[ -s "$net/$f" ] || { echo "missing $net/$f (see $here/README.md)" >&2; exit 1; }
done
cd "$app/apps/web"
mkdir -p "$net/secrets"
oauth_cli=node_modules/@svelte-atproto/oauth/dist/bin/cli.mjs
[ -s "$net/secrets/key" ] || node "$oauth_cli" keygen >"$net/secrets/key"
[ -s "$net/secrets/cookie" ] || node "$oauth_cli" secret >"$net/secrets/cookie"
[ -s "$net/secrets/cron" ] || node "$oauth_cli" secret >"$net/secrets/cron"
set -a
. "$net/atmo.env"
set +a
export NODE_EXTRA_CA_CERTS="$(native "$net/ca.crt")"
export CLIENT_ASSERTION_KEY="$(cat "$net/secrets/key")"
export COOKIE_SECRET="$(cat "$net/secrets/cookie")"
export CRON_SECRET="$(cat "$net/secrets/cron")"
# The Worker's local database for this network, apart from `pnpm dev`'s and the e2e tests'.
STATE=.wrangler/port-walk
case "${1:-serve}" in
build) exec pnpm run build ;;
migrate)
	pnpm exec wrangler d1 migrations apply atmo-events-oauth --local --persist-to "$STATE"
	pnpm exec wrangler d1 migrations apply atmo-events-invites --local --persist-to "$STATE"
	exit
	;;
serve) ;;
*) echo "usage: $0 [build|migrate|serve]" >&2; exit 2 ;;
esac
# --local-upstream: the Worker answers as the network's https name for atmo, which the group host
# and the PDS reach through the proxy.
exec pnpm exec wrangler dev --ip 127.0.0.1 --port 5454 --test-scheduled \
	--local-upstream "${OAUTH_PUBLIC_URL#https://}" --upstream-protocol https --persist-to "$STATE"

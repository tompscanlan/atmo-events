#!/bin/bash
# Runs the groups walk (../groups-port.walk.mjs) against a network that is already up, with a
# built Worker serving atmo on it (start-worker.sh serve).
#
#   run-walk.sh [sections or step names, comma separated]
#
# WALK_NET_DIR   the folder holding this network's settings, made by hand (see README.md):
#                walk.env, ca.crt, secrets/cron; evidence/ is written there. Default ~/atmo-walk.
# APP_DIR        the atmo-events checkout to run from. Default: the one this script is in.
# WALK_FRESH=1   start over: new groups, new browser sign-ins, earlier answers cleared.
# WALK_HEADED=1  show the browser. WALK_VIDEO=0: no video.
# Nothing here prints a setting's value.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
net=${WALK_NET_DIR:-$HOME/atmo-walk}
app=${APP_DIR:-$(cd "$here/../../../.." && pwd)}
# Node on Windows wants C:/... paths; elsewhere a path is a path.
native() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

for f in walk.env ca.crt secrets/cron; do
	[ -s "$net/$f" ] || { echo "missing $net/$f (see $here/README.md)" >&2; exit 1; }
done
set -a
. "$net/walk.env"
set +a
export NODE_EXTRA_CA_CERTS="$(native "$net/ca.crt")"
export WALK_CRON_FILE="$(native "$net/secrets/cron")"
export WALK_EVIDENCE="$(native "${WALK_EVIDENCE:-$net/evidence}")"
export WALK_ONLY="${1:-}"
# Shown on the run's index page, so a review knows what was walked.
export WALK_APP_REV="$(git -C "$app" rev-parse --short HEAD 2>/dev/null || echo unknown)"
export WALK_APP_BRANCH="$(git -C "$app" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
cd "$app/apps/web"
exec node --no-warnings e2e/groups-port.walk.mjs

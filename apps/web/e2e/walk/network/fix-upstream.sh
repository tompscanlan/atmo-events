#!/bin/bash
# Docker Desktop: nginx resolves host.docker.internal to an IPv6 address the app cannot be reached at
# (502 in bursts). Point the app upstream at the IPv4 gateway, never marked down, and reload nginx.
# Rerun after any snowglobe up / snowglobe app (they rewrite apps.conf).
set -e
f=${XDG_DATA_HOME:-$HOME/.local/share}/snowglobe/atmoport/https/nginx/apps.conf
ip=$(docker exec atmoport-nginx-1 sh -c "getent ahostsv4 host.docker.internal | head -1" | cut -d" " -f1)
sed -i -E "s#server host\.docker\.internal:([0-9]+)( max_fails=0)?;#server $ip:\1 max_fails=0;#" "$f"
cat "$f"
docker exec atmoport-nginx-1 nginx -t && docker exec atmoport-nginx-1 nginx -s reload

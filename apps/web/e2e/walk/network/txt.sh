#!/bin/bash
# Starts atmoport-txt: a second dnsmasq in the group host DNS container network (port 5353) that
# answers the _lexicon TXT records for the permission sets published on this network, where the
# group host (DNS_SERVERS=127.0.0.1:5353) looks for them. Rerun after the DNS container is recreated.
set -e
DID=$(sed -n "s/^LEX_AUTHORITY_DID=//p" ${XDG_DATA_HOME:-$HOME/.local/share}/snowglobe/atmoport/accounts.env)
docker rm -f atmoport-txt >/dev/null 2>&1 || true
docker run -d --name atmoport-txt --restart unless-stopped --network container:atmoport-grouphost-gh-dns-1 --entrypoint dnsmasq   $(docker inspect -f "{{.Config.Image}}" atmoport-grouphost-gh-dns-1) -k --no-resolv --no-hosts --port=5353 --listen-address=127.0.0.1   --txt-record=_lexicon.calendar.lexicon.community,did=$DID --txt-record=_lexicon.bsky.app,did=$DID

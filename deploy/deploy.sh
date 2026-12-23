#!/bin/bash
# Sends this checkout to the server and restarts what changed. The server's .env, workspace and data stay as they are.
set -euo pipefail
cd "$(dirname "$0")/.."
host=${FEATHER_HOST:?set FEATHER_HOST in .env to the SSH name of the server}
dir=/srv/feather

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
# Tracked and new files, but nothing git ignores: no .env, no workspace.
git ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' file; do
	[ ! -e "$file" ] || printf '%s\0' "$file"
done | rsync -a --from0 --files-from=- ./ "$stage/"
git describe --always --dirty > "$stage/REVISION"

# shellcheck disable=SC2087
ssh "$host" "test -f $dir/.env" || { echo "$host has no $dir/.env; see README.md, On a server" >&2; exit 1; }
rsync -az --delete --exclude=/.env --exclude=/workspace "$stage/" "$host:$dir/"
ssh "$host" bash -s <<REMOTE
set -euo pipefail
cd $dir
if ! sudo cmp -s deploy/firewall.nft /etc/feather-firewall.nft || ! sudo cmp -s deploy/feather-firewall.service /etc/systemd/system/feather-firewall.service; then
	sudo install -m 644 deploy/firewall.nft /etc/feather-firewall.nft
	sudo install -m 644 deploy/feather-firewall.service /etc/systemd/system/feather-firewall.service
	sudo systemctl daemon-reload
	sudo systemctl enable -q feather-firewall
	sudo systemctl restart feather-firewall
fi
sudo nft list table inet feather > /dev/null # never start without the firewall
# Builds run behind the same firewall, in a builder of their own, without touching the server's shared one.
if ! sudo docker buildx inspect feather > /dev/null 2>&1; then
	sudo docker network inspect feather-build > /dev/null 2>&1 || sudo docker network create -o com.docker.network.bridge.name=feather-build --subnet 10.213.3.0/24 feather-build > /dev/null
	sudo docker buildx create --name feather --driver docker-container --buildkitd-config deploy/buildkitd.toml \
		--driver-opt network=feather-build,memory=6g,cpu-shares=256 > /dev/null
fi
sudo docker compose build -q --builder feather
sudo docker compose up -d --wait ${FEATHER_SERVICES:-}
REMOTE
[ -z "${FEATHER_SERVICES:-}" ] || exit 0
for _ in $(seq 30); do
	started=$(ssh "$host" "sudo docker inspect -f '{{.State.StartedAt}}' feather-bot-1")
	if ssh "$host" "sudo docker logs --since $started feather-bot-1 2>&1" | grep -q polling_started; then
		echo "Deployed $(cat "$stage/REVISION") to $host; the bot is running."
		exit 0
	fi
	sleep 2
done
echo "The bot did not start. Run: just logs" >&2
exit 1

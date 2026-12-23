#!/bin/bash
# Prepares .env and the workspace. Safe to run again: it never overwrites anything.
set -euo pipefail
cd "$(dirname "$0")/.."
git config core.hooksPath .githooks 2>/dev/null || true # the gitleaks check before each commit
if [ ! -f .env ]; then
	password=$(openssl rand -hex 4)
	zone=$(readlink /etc/localtime | sed 's#.*zoneinfo/##')
	(umask 077; sed -e "s#^BROWSER_VNC_PASSWORD=.*#BROWSER_VNC_PASSWORD=$password#" \
		-e "s#^TZ=.*#TZ=${zone:-UTC}#" -e "s#^PI_TIMEZONE=.*#PI_TIMEZONE=${zone:-UTC}#" .env.example > .env)
	echo "Created .env"
fi
mkdir -p workspace
(cd workspace-seed && find . -type f) | while read -r file; do
	[ -e "workspace/$file" ] || { mkdir -p "workspace/$(dirname "$file")"; cp "workspace-seed/$file" "workspace/$file"; }
done
if [ "$(uname)" = Linux ] && [ "$(stat -c %u workspace)" != 1000 ]; then
	echo "The containers write as user id 1000. Run: sudo chown -R 1000:1000 workspace"
fi

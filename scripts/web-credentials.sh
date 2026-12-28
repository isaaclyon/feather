#!/usr/bin/env bash
# Give the web app on this Mac the live bot's 1Password token and Google login. Run it again after either changes.
# They go from the server straight into private files: nothing is printed or passed as an argument.
set -euo pipefail
cd "$(dirname "$0")/../bot"
umask 077
host=${FEATHER_HOST:-colima}
data=${PI_DATA_DIR:-$HOME/.local/state/feather-web}
mkdir -p "$data"
trap 'rm -f "$data/op-token.new"' EXIT

ssh "$host" "sudo sed -n 's/^OP_SERVICE_ACCOUNT_TOKEN=//p' /srv/feather/.env" | tr -d "\"'\r\n" > "$data/op-token.new"
[ -s "$data/op-token.new" ] || { echo "The live bot has no 1Password token." >&2; exit 1; }
mv "$data/op-token.new" "$data/op-token"

# Read-only, so the live bot's data stays as it is.
ssh "$host" 'sudo python3 -c "
import sqlite3, sys
db = sqlite3.connect(\"file:/var/lib/docker/volumes/feather_bot-data/_data/mcp.sqlite?mode=ro\", uri=True)
sys.stdout.write(db.execute(\"select config from connections where name = ?\", (\"google\",)).fetchone()[0])
"' | PI_DATA_DIR="$data" node src/cli/mcp-install.ts
echo "Copied the 1Password token and the Google login to $data."

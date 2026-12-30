#!/usr/bin/env bash
# Run the web app on this Mac at login, and share it on the tailnet. Run it again after changing the settings below.
set -euo pipefail
cd "$(dirname "$0")/../bot"
label=local.feather-web
port=3850
https_port=${FEATHER_WEB_HTTPS_PORT:-8444}
data=$HOME/.local/state/feather-web
plist=$HOME/Library/LaunchAgents/$label.plist
tailscale=$(command -v tailscale || echo /Applications/Tailscale.app/Contents/MacOS/Tailscale)
: "${FEATHER_WEB_USERS:?set it to the Tailscale login that may use the app}"
node=$(readlink -f "$(command -v node)")

mkdir -p -m 700 "$data"
[ -s "$data/proxy-key" ] || (umask 077 && openssl rand -hex 24 > "$data/proxy-key")

python3 - "$plist" "$label" "$node" "$PWD" "$data" "$port" "${PI_TIMEZONE:-}" "${FEATHER_WEB_DEVICES:-}" <<'PY'
import os, plistlib, sys
plist, label, node, cwd, data, port, tz, devices = sys.argv[1:]
home = os.environ["HOME"]
env = {
    "PATH": ":".join([f"{home}/.local/bin", os.path.dirname(node), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]),
    "PI_DATA_DIR": data,
    "FEATHER_WEB_PORT": port,
    "FEATHER_WEB_USERS": os.environ["FEATHER_WEB_USERS"],
    # The agent's commands run as you, on this Mac.
    "FEATHER_LOCAL_SHELL": "1",
}
# Share pi's Claude login in place: both take the same lock, so a token refresh by one does not sign out the other.
auth = os.environ.get("PI_AUTH_FILE") or f"{home}/.pi/agent/auth.json"
if os.path.exists(auth): env["PI_AUTH_FILE"] = os.path.realpath(auth)
# Which of its sign-ins to use, when there are two to one provider.
if os.environ.get("PI_ACCOUNT"): env["PI_ACCOUNT"] = os.environ["PI_ACCOUNT"]
if devices: env["FEATHER_WEB_DEVICES"] = devices
if tz: env["PI_TIMEZONE"] = tz
with open(plist, "wb") as f:
    plistlib.dump({
        "Label": label,
        "ProgramArguments": [node, "src/web/main.ts"],
        "WorkingDirectory": cwd,
        "EnvironmentVariables": env,
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 10,
        "StandardOutPath": f"{home}/Library/Logs/feather-web.log",
        "StandardErrorPath": f"{home}/Library/Logs/feather-web.log",
    }, f)
PY

launchctl bootout "gui/$UID/$label" 2> /dev/null || true
for _ in $(seq 40); do launchctl print "gui/$UID/$label" > /dev/null 2>&1 || break; sleep 0.5; done
launchctl bootstrap "gui/$UID" "$plist"
"$tailscale" serve --bg --https="$https_port" "http://127.0.0.1:$port/$(cat "$data/proxy-key")" > /dev/null
for _ in $(seq 60); do
	if curl -fs -o /dev/null "http://127.0.0.1:$port/"; then
		echo "Running: https://$("$tailscale" status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))'):$https_port"
		exit 0
	fi
	sleep 1
done
echo "It did not start; see ~/Library/Logs/feather-web.log" >&2
exit 1

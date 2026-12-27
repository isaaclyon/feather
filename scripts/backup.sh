#!/bin/bash
# Copies the live bot's data from its server to this Mac, and puts it back.
#   backup.sh              make a backup, check it, delete the oldest nightly ones
#   backup.sh nightly      the same, and tell the owner if it fails
#   backup.sh check FILE   is this backup complete and are its databases sound?
#   backup.sh restore FILE replace the server's data with this backup
#   backup.sh install      run `nightly` every night at 04:00 (launchd)
# Backups hold the bot's logins and are not encrypted: anyone who can read them can use those logins.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD

setting() { [ ! -f .env ] || sed -n "s/^$1=//p" .env | tail -1; }
host=${FEATHER_HOST:-$(setting FEATHER_HOST)}
: "${host:?set FEATHER_HOST in .env to the SSH name of the server}"
store=${FEATHER_BACKUPS:-$HOME/Backups/feather}
keep=${FEATHER_BACKUPS_KEPT:-14}
# Another project and directory on the server, for trying a restore out.
project=${FEATHER_PROJECT:-feather}
dir=${FEATHER_DIR:-/srv/feather}
label=local.feather-backup
umask 077
if [ "$project" = feather ] && [ "$dir" != /srv/feather ] || [ "$project" != feather ] && [ "$dir" = /srv/feather ]; then
	echo "Set both FEATHER_PROJECT and FEATHER_DIR, or neither: half of each would mix a trial with the live bot." >&2
	exit 2
fi

temp='' partial='' # copies of logins, so they go however this ends
trap 'rm -rf ${temp:+"$temp"} ${partial:+"$partial"}' EXIT
trap 'exit 130' HUP INT TERM

remote() { # the script comes from stdin
	ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 "$host" "sudo project='$project' dir='$dir' bash -c $(printf %q "$1")"
}

# Runs on the server. Paused programs cannot write, so the copy is one moment in time, as after a power cut: SQLite and
# Chrome recover from that. Only the local copy happens during the pause, not the transfer.
# shellcheck disable=SC2016
make='
set -euo pipefail
umask 077
exec 9> /var/lock/feather-backup.lock
flock -w 300 9
volumes=$(docker volume inspect -f "{{.Mountpoint}}" ${project}_bot-data)
volumes=${volumes%/*/_data}
rm -rf /var/tmp/feather-backup.* # left by a run that was killed
stage=$(mktemp -d /var/tmp/feather-backup.XXXXXX)
paused=() watchdog=
resume() {
	[ ${#paused[@]} -gt 0 ] || return 0
	docker unpause "${paused[@]}" > /dev/null || return 1 # the watchdog goes on trying
	paused=()
	kill -- "-$watchdog" 2> /dev/null || true
}
trap "resume || true; rm -rf \"\$stage\"" EXIT
trap "exit 1" HUP INT TERM
for service in bot browser; do
	id=$(docker ps -q --filter status=running --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$service" --filter label=com.docker.compose.oneoff=False)
	[ -z "$id" ] || paused+=("$id")
done
if [ ${#paused[@]} -gt 0 ]; then
	# Resumes them even if this script is killed. The unpause below then fails, and so does the backup.
	setsid bash -c "sleep 90; for try in {1..100}; do left=; for id in ${paused[*]}; do
		[ \"\$(docker inspect -f {{.State.Paused}} \$id)\" = false ] || docker unpause \$id || left=1
	done; [ -n \"\$left\" ] || exit 0; sleep 10; done" < /dev/null > /dev/null 2>&1 9>&- &
	watchdog=$!
	docker pause "${paused[@]}" > /dev/null
fi
copy() { # the sandbox keeps running: a file of its own that changes meanwhile (status 1) is no failure
	local status=0
	tar --numeric-owner --warning=no-file-changed --warning=no-file-removed --warning=no-file-ignored "$@" || status=$?
	[ $status -le 1 ]
}
add() { # volumes, as volumes/<name> in the backup; hard links (h) point to the new names too
	local name names=()
	for name in "$@"; do
		[ ! -d "$volumes/${project}_$name/_data" ] || names+=("${project}_$name")
	done
	[ ${#names[@]} = 0 ] || copy -C "$volumes" --exclude="*_browser-profile/_data/Singleton*" \
		--exclude="*_browser-profile/_data/Default/Cache" --exclude="*_browser-profile/_data/Default/Code Cache" \
		--exclude="*_browser-profile/_data/component_crx_cache" --exclude="*_browser-profile/_data/WasmTtsEngine" \
		--exclude="*_browser-profile/_data/optimization_guide_model_store" --exclude="*_bot-data/_data/*.sqlite-shm" \
		--transform="flags=rh;s,^${project}_\([^/]*\)/_data,volumes/\1," -rf "$stage/data.tar" "${names[@]}"
}
add bot-data browser-profile
resume
add sandbox-home keys sandbox-hostkeys browser-hostkeys
copy -C "$dir" -rf "$stage/data.tar" .env workspace
gzip -c "$stage/data.tar"
'

# Runs on the server, with the backup on stdin. Everything is unpacked on the right disk before anything is replaced, so
# replacing only renames. If that fails, what was there is put back.
# shellcheck disable=SC2016
put_back='
set -euo pipefail
umask 077
exec 9> /var/lock/feather-backup.lock
flock -w 300 9
base=$(docker info -f "{{.DockerRootDir}}")/volumes
[ -d "$dir" ] || install -d -m 700 -o "$SUDO_UID" -g "$SUDO_GID" "$dir"
cd "$dir"
stage=$(mktemp -d "$base/../feather-restore.XXXXXX")
near=$(mktemp -d "${dir%/*}/.feather-restore.XXXXXX") # beside $dir: a deploy would delete it inside
running= froms=() tos=() olds=() filling=
move() { find "$1" -mindepth 1 -maxdepth 1 -exec mv -t "$2" -- {} +; }
replace() { # keeps the directory itself: containers are bound to it
	mkdir -p "$3"
	froms+=("$1") tos+=("$2") olds+=("$3") filling=
	move "$2" "$3"
	filling=1
	move "$1" "$2"
	chown --reference="$1" "$2"
	chmod --reference="$1" "$2"
}
undo() {
	local i
	for ((i = ${#tos[@]} - 1; i >= 0; i--)); do
		[ -z "$filling" ] || move "${tos[i]}" "${froms[i]}" || return 1
		filling=1 # only the last one can have been interrupted before it was filled
		move "${olds[i]}" "${tos[i]}" || return 1
	done
}
finish() {
	local status=$?
	trap - EXIT
	if [ ${#tos[@]} -gt 0 ]; then
		if undo; then
			echo "The restore failed; the data from before is back." >&2
		else
			echo "The restore failed halfway and the bot is stopped. Nothing was deleted: see $stage and $near on the server." >&2
			exit 1
		fi
	fi
	[ -z "$running" ] || docker start $running > /dev/null || true
	rm -rf "$stage" "$near"
	exit $status
}
trap finish EXIT
trap "exit 1" HUP INT TERM
tar -C "$stage" --numeric-owner -xpzf -
[ -d "$stage/volumes/bot-data" ] && [ -d "$stage/workspace" ]
cp -a "$stage/workspace" "$near/new"
[ -f .env ] || install -m 600 -o "$SUDO_UID" -g "$SUDO_GID" "$stage/.env" .env
for from in "$stage"/volumes/*; do
	name=${from##*/}
	docker volume inspect "${project}_$name" > /dev/null 2>&1 || docker volume create \
		--label "com.docker.compose.project=$project" --label "com.docker.compose.volume=$name" "${project}_$name" > /dev/null
done
mkdir -p workspace
running=$(docker ps -q --filter "label=com.docker.compose.project=$project")
[ -z "$running" ] || docker stop -t 30 $running > /dev/null
for from in "$stage"/volumes/*; do
	replace "$from" "$base/${project}_${from##*/}/_data" "$stage/old/${from##*/}"
done
replace "$near/new" "$dir/workspace" "$near/old"
tos=() running= # done: from here on the new data stays
if [ -f compose.yml ]; then
	docker compose -p "$project" up -d --wait
	echo "Restored and started."
else
	echo "Restored. Now run: just deploy"
fi
'

check() {
	local file=$1 db result target
	temp=$(mktemp -d)
	gzip -t "$file" || return 1
	tar -tzf "$file" > "$temp/list" || return 1
	for needed in .env workspace/ volumes/bot-data/durable.sqlite volumes/bot-data/auth.json; do
		grep -qxF "$needed" "$temp/list" || { echo "$file: $needed is missing" >&2; return 1; }
	done
	# A second name of a file (hard link) is only a reference, useless without the first.
	tar -tvzf "$file" | sed -n 's/^h.* link to //p' > "$temp/links" || return 1
	target=$(grep -vxF -f "$temp/list" "$temp/links" | head -1) || true
	[ -z "$target" ] || { echo "$file: a link to $target, which is missing" >&2; return 1; }
	tar -C "$temp" -xzf "$file" volumes/bot-data || return 1
	for db in "$temp"/volumes/bot-data/*.sqlite; do
		result=$(sqlite3 "$db" 'pragma integrity_check' 2>&1) || true
		[ "$result" = ok ] || { echo "$file: $(basename "$db"): $result" >&2; return 1; }
	done
	rm -rf "$temp"
}

backup() { # $1: feather, or before-restore: never deleted, and kept even if what is there now is damaged
	local name file
	mkdir -p "$store"
	chmod 700 "$store"
	name=$store/$1-$(date +%Y%m%d-%H%M%S).tar.gz
	file=$name.partial
	partial=$file
	if ! remote "$make" < /dev/null > "$file" || ! { check "$file" || [ "$1" = before-restore ]; }; then
		rm -f "$file"
		echo "The backup failed; earlier ones are untouched." >&2
		return 1
	fi
	mv "$file" "$name"
	echo "$name ($(du -h "$name" | cut -f1 | tr -d ' '))"
	# shellcheck disable=SC2012
	ls -1 "$store"/feather-*.tar.gz 2> /dev/null | sort -r | tail -n "+$((keep + 1))" | while IFS= read -r old; do rm -f "$old"; done
}

# The bot's token stays on the server and out of the process list. Without the server there is still the Mac's screen.
# shellcheck disable=SC2016
tell='
set -euo pipefail
value() { sed -n "s/^$1=//p" "$dir/.env" | tail -1 | tr -d "\"\047 "; }
owner=$(value TELEGRAM_ALLOWED_USER_IDS)
api=$(value TELEGRAM_API_ROOT)
printf "url = \"%s/bot%s/sendMessage\"\n" "${api:-https://api.telegram.org}" "$(value TELEGRAM_BOT_TOKEN)" |
	curl -fsS -m 20 -o /dev/null -K - --data-urlencode "chat_id=${owner%%,*}" \
		--data-urlencode "text=⚠️ Last night'\''s feather backup failed. On the Mac mini, see ~/Library/Logs/feather-backup.log"
'

case ${1:-now} in
now) backup feather ;;
nightly)
	date
	backup feather && exit 0
	remote "$tell" < /dev/null || osascript -e 'display notification "See ~/Library/Logs/feather-backup.log" with title "The feather backup failed"' || true
	exit 1
	;;
check)
	check "${2:?which file?}"
	echo "$2 is complete and its databases are sound."
	;;
restore)
	file=${2:?which file?}
	check "$file"
	echo "This replaces the conversations, logins, notes and files of $project on $host with those in $file."
	read -r -p "Type restore to go on: " answer
	[ "$answer" = restore ] || exit 1
	# If the server cannot say what is there, this stops here.
	# shellcheck disable=SC2016
	there=$(remote 'docker volume ls -q --filter "name=^${project}_bot-data\$"' < /dev/null)
	if [ -z "$there" ]; then
		echo "$host has no data of $project yet, so there is nothing to back up first."
	else
		echo "First, a backup of what is there now:"
		if ! backup before-restore; then
			read -r -p "Type restore to go on without it: " answer
			[ "$answer" = restore ] || exit 1
		fi
	fi
	remote "$put_back" < "$file"
	;;
install)
	plist=$HOME/Library/LaunchAgents/$label.plist
	(umask 022; cat > "$plist") <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$label</string>
	<key>ProgramArguments</key><array><string>/bin/bash</string><string>$root/scripts/backup.sh</string><string>nightly</string></array>
	<key>StartCalendarInterval</key><dict><key>Hour</key><integer>4</integer><key>Minute</key><integer>0</integer></dict>
	<key>StandardOutPath</key><string>$HOME/Library/Logs/feather-backup.log</string>
	<key>StandardErrorPath</key><string>$HOME/Library/Logs/feather-backup.log</string>
</dict>
</plist>
PLIST
	launchctl bootout "gui/$(id -u)/$label" 2> /dev/null || true
	launchctl bootstrap "gui/$(id -u)" "$plist"
	echo "Backups run every night at 04:00, into $store"
	;;
*)
	sed -n '2,8p' "$0" >&2
	exit 2
	;;
esac

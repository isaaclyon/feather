#!/usr/bin/env bash
# Copy the shared design system, Press Sheet, from the workbench repo into bot/web.
# Takes the last commit there, not unfinished edits. --check only compares, and fails if anything differs.
set -euo pipefail
cd "$(dirname "$0")/../bot/web"
workbench=${WORKBENCH_DIR:-$HOME/Developer/personal/workbench}
from=herdr/chat/web
mode=${1:-}
case "$mode" in "" | --check) ;; *) echo "usage: sync-design.sh [--check]" >&2; exit 2 ;; esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git -C "$workbench" archive "HEAD:$from" styles.css markdown.js patch.js sheets.js tools.js fonts | tar -x -C "$tmp"

changed=0
while IFS= read -r file; do
	cmp -s "$tmp/$file" "$file" && continue
	changed=1
	echo "$file"
	[ "$mode" = --check ] || { mkdir -p "$(dirname "$file")"; cp "$tmp/$file" "$file"; }
done < <(cd "$tmp" && find . -type f | sed 's|^\./||' | sort)

rev=$(git -C "$workbench" log -1 --format=%h -- "$from")
if [ $changed = 0 ]; then echo "Matches workbench $rev."
elif [ "$mode" = --check ]; then echo "The files above differ from workbench $rev. Run scripts/sync-design.sh." >&2; exit 1
else echo "Copied the files above from workbench $rev."; fi

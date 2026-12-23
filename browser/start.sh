#!/bin/bash
# Root only starts sshd; the desktop and Chrome run as an ordinary user.
set -euo pipefail
[ -f /hostkeys/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /hostkeys/ssh_host_ed25519_key
/usr/sbin/sshd -e
exec setpriv --reuid=agent --regid=agent --init-groups env HOME=/home/agent USER=agent bash /usr/local/bin/desktop.sh

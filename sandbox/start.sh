#!/bin/bash
set -euo pipefail
[ -f /hostkeys/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /hostkeys/ssh_host_ed25519_key
exec /usr/sbin/sshd -D -e

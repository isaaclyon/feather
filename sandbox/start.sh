#!/bin/bash
set -euo pipefail
[ -f /hostkeys/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /hostkeys/ssh_host_ed25519_key

# gVisor ignores the setuid bit, so sudo cannot become root there. The agent then gets root over a local login instead:
# the same rights as with sudo, inside this container only.
if ! setpriv --reuid=agent --regid=agent --init-groups /usr/bin/sudo -n true 2> /dev/null; then
	install -d -o agent -g agent -m 700 /run/agent-root
	rm -f /run/agent-root/key*
	ssh-keygen -q -t ed25519 -N '' -f /run/agent-root/key
	chown agent:agent /run/agent-root/key
	install -d -m 700 /root/.ssh
	echo "from=\"127.0.0.1\" $(cat /run/agent-root/key.pub)" > /root/.ssh/authorized_keys
	echo "[127.0.0.1]:2222 $(ssh-keygen -y -f /hostkeys/ssh_host_ed25519_key)" > /run/agent-root/known_hosts
	chmod 644 /run/agent-root/known_hosts
	cat > /usr/local/bin/sudo <<'SUDO'
#!/bin/bash
[ "$(id -u)" != 0 ] || exec /usr/bin/sudo "$@"
[ -t 0 ] && tty=-t || tty=-T
exec ssh -q "$tty" -p 2222 -i /run/agent-root/key -o IdentitiesOnly=yes -o BatchMode=yes -F none \
	-o UserKnownHostsFile=/run/agent-root/known_hosts root@127.0.0.1 "cd $(printf %q "$PWD") && /usr/bin/sudo $(printf '%q ' "$@")"
SUDO
	chmod 755 /usr/local/bin/sudo
	root_login=(-o PermitRootLogin=prohibit-password -o "AllowUsers=agent root@127.0.0.1"
		-o "AuthorizedKeysFile=/keys/bot.pub /root/.ssh/authorized_keys")
fi
exec /usr/sbin/sshd -D -e ${root_login[@]+"${root_login[@]}"}

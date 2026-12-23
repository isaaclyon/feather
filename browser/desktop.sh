#!/bin/bash
# A virtual desktop (Xvnc) with one Chrome window, served to a web page by noVNC on port 6080.
set -euo pipefail
export DISPLAY=:1
: "${BROWSER_VNC_PASSWORD:?set BROWSER_VNC_PASSWORD}"

umask 077
printf '%s' "$BROWSER_VNC_PASSWORD" | tigervncpasswd -f > "$HOME/.vncpasswd"
unset BROWSER_VNC_PASSWORD
umask 022
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1
# A lock from the previous container names a host that no longer exists.
rm -f /profile/SingletonLock /profile/SingletonSocket /profile/SingletonCookie

Xvnc :1 -geometry "${BROWSER_SIZE:-1280x900}" -depth 24 -localhost -rfbport 5901 -nolisten tcp \
	-SecurityTypes VncAuth -PasswordFile "$HOME/.vncpasswd" -AlwaysShared &
xvnc=$!
until xset q > /dev/null 2>&1; do sleep 0.2; done
openbox &
websockify --web /usr/share/novnc 6080 127.0.0.1:5901 &

chrome=
stop() {
	trap '' TERM INT
	# Chrome writes cookies to disk when it exits on its own terms.
	if [ -n "$chrome" ]; then kill -TERM "$chrome" 2> /dev/null || true; wait "$chrome" 2> /dev/null || true; fi
	kill "$xvnc" 2> /dev/null || true
	exit 0
}
trap stop TERM INT

# Closing the window restarts Chrome, so the agent always has a browser.
while kill -0 "$xvnc" 2> /dev/null; do
	google-chrome-stable --user-data-dir=/profile --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 \
		--password-store=basic --no-first-run --no-default-browser-check --start-maximized --restore-last-session \
		--hide-crash-restore-bubble --disable-dev-shm-usage ${CHROME_FLAGS:-} > /tmp/chrome.log 2>&1 &
	chrome=$!
	wait "$chrome" || true
	sleep 1
done
exit 1

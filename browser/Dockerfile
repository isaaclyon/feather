FROM node:24-trixie-slim
ARG TARGETARCH
ARG AGENT_BROWSER_VERSION=0.45.1
RUN apt-get update && apt-get install -y --no-install-recommends \
	ca-certificates curl dbus-x11 fonts-liberation fonts-noto-cjk fonts-noto-color-emoji novnc openbox openssh-server \
	procps tigervnc-standalone-server tigervnc-tools websockify x11-xserver-utils \
	&& curl -fsSL -o /tmp/chrome.deb "https://dl.google.com/linux/direct/google-chrome-stable_current_${TARGETARCH}.deb" \
	&& apt-get install -y --no-install-recommends /tmp/chrome.deb \
	&& rm -rf /tmp/chrome.deb /var/lib/apt/lists/*
RUN npm install -g "agent-browser@${AGENT_BROWSER_VERSION}" && npm cache clean --force
RUN usermod -l agent -d /home/agent -m -p '*' node && groupmod -n agent node \
	&& install -d -o agent -g agent /keys /workspace && install -d -o agent -g agent -m 700 /profile \
	&& install -d /run/sshd /hostkeys && install -d -m 1777 /tmp/.X11-unix
COPY sshd_config /etc/ssh/sshd_config
# Every agent-browser command attaches to the running Chrome instead of starting its own.
RUN echo 'SetEnv AGENT_BROWSER_CDP=9222 DISPLAY=:1' >> /etc/ssh/sshd_config
COPY start.sh desktop.sh /usr/local/bin/
ENTRYPOINT ["bash", "/usr/local/bin/start.sh"]

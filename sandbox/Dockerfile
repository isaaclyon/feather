FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
	bash build-essential ca-certificates chromium curl fd-find ffmpeg file git imagemagick jq less nodejs npm openssh-server \
	poppler-utils procps python3 python3-pip python3-venv ripgrep rsync sqlite3 sudo unzip wget xz-utils zip \
	&& ln -s /usr/bin/fdfind /usr/local/bin/fd && rm -rf /var/lib/apt/lists/*
# The agent may install packages here. They last until the container is rebuilt; /home/agent and /workspace persist.
RUN useradd -m -u 1000 -s /bin/bash -p '*' agent \
	&& echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent \
	&& install -d -o agent -g agent /keys /workspace && install -d /run/sshd /hostkeys
COPY sshd_config /etc/ssh/sshd_config
COPY start.sh /usr/local/bin/start
ENTRYPOINT ["bash", "/usr/local/bin/start"]

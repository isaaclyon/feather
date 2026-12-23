import { execFile } from "node:child_process";
import { access, copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	acceptHostKey,
	type Connection,
	forgetHostKey,
	RemoteExecutionEnv,
	scanHostKey,
	sshConnection,
} from "@earendil-works/pi-env";

const run = promisify(execFile);
const CONNECT_ATTEMPTS = 30;
const RETRY_MS = 1000;

type Env = Readonly<Record<string, string | undefined>>;

export type Remote = {
	/** An execution environment on that machine at `cwd`; cheap, all share one connection. */
	readonly at: (cwd: string) => RemoteExecutionEnv;
	readonly close: () => Promise<void>;
};

export type RemoteOptions = {
	readonly host: string;
	readonly dataDir: string;
	/** Directory shared with the machines' sshd, where the public key is published. */
	readonly publicKeyDir: string | undefined;
};

const keys = new Map<string, Promise<string>>();

/** The bot's own SSH key, created once in the data directory; its public half is published for the other containers. */
function identity(dataDir: string, publicKeyDir: string | undefined): Promise<string> {
	const known = keys.get(dataDir);
	if (known !== undefined) return known;
	const created = (async () => {
		const dir = join(dataDir, "ssh");
		const file = join(dir, "id_ed25519");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const exists = await access(file).then(
			() => true,
			() => false,
		);
		if (!exists) await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "feather-bot", "-f", file]);
		if (publicKeyDir !== undefined) await copyFile(`${file}.pub`, join(publicKeyDir, "bot.pub"));
		return file;
	})();
	keys.set(dataDir, created);
	return created;
}

/**
 * Connect to another container over SSH. Its host key is read again at every start and pinned for this run: the
 * private Docker network is the trust boundary, and rebuilding a container must not lock the bot out.
 */
export async function connectRemote(options: RemoteOptions): Promise<Remote> {
	const identityFile = await identity(options.dataDir, options.publicKeyDir);
	const target = {
		host: options.host,
		user: "agent",
		port: 2222,
		identityFile,
		knownHostsFile: join(options.dataDir, "ssh", `known_hosts_${options.host}`),
		hostKeyAlias: options.host,
		configFile: "/dev/null",
	};
	const { lines } = await retry(() => scanHostKey(target));
	await forgetHostKey(target);
	await acceptHostKey(target, lines);
	const { connection }: { connection: Connection } = sshConnection(target);
	return {
		at: (cwd) => new RemoteExecutionEnv({ connection, id: `ssh:${options.host}`, cwd }),
		close: () => connection.close(),
	};
}

async function retry<T>(work: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await work();
		} catch (error) {
			if (attempt >= CONNECT_ATTEMPTS) throw error;
			await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
		}
	}
}

/** The machine named by `variable` (`SANDBOX_HOST`, `BROWSER_HOST`), or undefined when it is not configured. */
export async function remoteFromEnv(env: Env, variable: string, dataDir: string): Promise<Remote | undefined> {
	const host = env[variable]?.trim();
	if (!host) return undefined;
	return connectRemote({ host, dataDir, publicKeyDir: env.SSH_PUBLIC_KEY_DIR?.trim() || undefined });
}

/** What commands in the sandbox see: its own user and paths, never the bot container's. */
export function sandboxShellEnv(env: Env): Record<string, string> {
	return {
		HOME: "/home/agent",
		USER: "agent",
		LOGNAME: "agent",
		SHELL: "/bin/bash",
		LANG: "C.UTF-8",
		PATH: "/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		...(env.TZ === undefined ? {} : { TZ: env.TZ }),
	};
}

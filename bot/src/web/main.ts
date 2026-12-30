import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { runLogin } from "../cli/login.ts";
import { serverZone, validZone } from "../plugins/reminders/time.ts";
import { acquireDataDirLock } from "../runtime/lock.ts";
import { createLogger, errorSummary } from "../runtime/log.ts";
import { ensurePrivateDir } from "../runtime/private-dir.ts";
import { createShutdownController } from "../runtime/signals.ts";
import { savedKey } from "./access.ts";
import { Hub } from "./hub.ts";
import { ModelLogin } from "./model-login.ts";
import { openWebAgent, type WebConfig } from "./open.ts";
import { Push } from "./push.ts";
import { createWebServer } from "./server.ts";

const { env } = process;
const dataDir = resolve(env.PI_DATA_DIR ?? join(homedir(), ".local", "state", "feather-web"));
const authFile = resolve(env.PI_AUTH_FILE ?? join(dataDir, "auth.json"));
const provider = env.PI_PROVIDER || "anthropic";
const account = env.PI_ACCOUNT?.trim() || undefined;

const list = (value: string | undefined): string[] =>
	(value ?? "")
		.toLowerCase()
		.split(",")
		.map((each) => each.trim())
		.filter(Boolean);

async function configFromEnv(): Promise<WebConfig> {
	const tz = env.PI_TIMEZONE?.trim() || serverZone();
	if (!validZone(tz)) throw new Error(`PI_TIMEZONE=${tz} is not a time zone`);
	const opToken = (await readFile(join(dataDir, "op-token"), "utf8").catch(() => "")).trim();
	return {
		provider,
		modelId: env.PI_MODEL || "claude-opus-5-6",
		thinkingLevel: (env.PI_THINKING || "medium") as ModelThinkingLevel,
		workdir: resolve(env.PI_WORKDIR ?? join(dataDir, "workspace")),
		dataDir,
		authFile,
		...(account === undefined ? {} : { account }),
		contextCap: Number(env.PI_CONTEXT_CAP) || 150_000,
		tz,
		...(opToken === "" ? {} : { opToken }),
		localShell: env.FEATHER_LOCAL_SHELL === "1",
		env,
	};
}

async function run(): Promise<void> {
	const log = createLogger();
	await ensurePrivateDir(dataDir);
	const config = await configFromEnv();
	const lock = acquireDataDirLock(dataDir);
	const agent = await openWebAgent(config, { log });
	const hub = new Hub(agent, log);
	await hub.start();
	const users = list(env.FEATHER_WEB_USERS);
	const devices = list(env.FEATHER_WEB_DEVICES);
	const [key, proxyKey] = await Promise.all([savedKey(dataDir, "web-key"), savedKey(dataDir, "proxy-key")]);
	const push = await Push.open(dataDir, `mailto:${users[0] ?? "feather@example.com"}`, log);
	hub.onAlert = (alert) => void push.send(alert);
	const modelLogin = new ModelLogin(agent.models, provider);
	const signedIn = await modelLogin.signedIn();
	const webDir = env.FEATHER_WEB_DIR ?? join(import.meta.dirname, "..", "..", "web");
	const server = createWebServer({
		hub,
		access: { key, proxyKey, users, devices },
		webDir,
		log,
		push,
		modelLogin,
		connections: agent.connections,
		problems: agent.problems,
	});
	const port = Number(env.FEATHER_WEB_PORT) || 3850;
	let stopping = false;
	const shutdown = async () => {
		stopping = true;
		server.close();
		server.closeAllConnections();
		await hub.stop();
		await agent.close();
		lock.release();
	};
	const controller = createShutdownController({ log, shutdown });
	controller.install();
	void agent.harness.closed.then(() => {
		if (!stopping) void controller.trigger(1, "the store closed");
	});
	server.on("error", (error) => {
		log.error("web_server_failed", { error: errorSummary(error) });
		void controller.trigger(1, "web server failed");
	});
	server.listen(port, env.FEATHER_WEB_HOST ?? "127.0.0.1", () => {
		// The link holds the key, so it goes to a terminal and never to a log file.
		const link = process.stdout.isTTY ? `#key=${key}` : "";
		process.stdout.write(`Feather is running. Open http://localhost:${port}/${link}\n`);
		if (!signedIn) process.stdout.write(`Not signed in to ${provider} yet: npm run web -- login\n`);
	});
}

if (process.argv[2] === "login") {
	process.exitCode = await runLogin(
		process.argv[3] ?? provider,
		{ ...env, PI_DATA_DIR: dataDir, PI_AUTH_FILE: authFile },
		account === undefined ? {} : { [provider]: account },
	);
} else {
	await run().catch((error: unknown) => {
		process.stderr.write(`Feather did not start: ${errorSummary(error)}\n`);
		process.exit(1);
	});
}

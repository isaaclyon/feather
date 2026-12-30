import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ModelThinkingLevel, MutableModels } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createRegistry, type Extension, Harness } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createEmptyAnswerExtension } from "../agent/empty-answer.ts";
import { createMemoryExtension } from "../agent/memory.ts";
import { createAgentModels, resolveModel } from "../agent/models.ts";
import { loadProvider } from "../agent/providers.ts";
import { createSettings } from "../agent/settings.ts";
import { buildSafeEnv } from "../agent/tools/bash.ts";
import { createWorkspaceTools } from "../agent/tools/workspace-tools.ts";
import { FileCredentialStore } from "../auth/credential-store.ts";
import { jobRunner } from "../jobs/run.ts";
import { createBrowserRunner } from "../plugins/browser.ts";
import { createHistoryExtension } from "../plugins/history/index.ts";
import { configureHistory } from "../plugins/history/locale.ts";
import { createMcpExtension } from "../plugins/mcp.ts";
import { createOp, createVaultExtension } from "../plugins/vault.ts";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { ensurePrivateDir, makePrivate } from "../runtime/private-dir.ts";
import { remoteFromEnv, sandboxShellEnv } from "../runtime/remote.ts";
import { WebApprovals } from "./approvals.ts";
import { createAskExtension } from "./ask.ts";
import { createWebBrowserExtension } from "./browser.ts";
import type { AgentDefaults } from "./docs.ts";
import { createLocalBrowser } from "./local-browser.ts";
import { createWebPromptExtension } from "./prompt.ts";
import { createRoutineTask, type RoutineTask } from "./routine-task.ts";
import { createRoutineExtension } from "./routine-tool.ts";

export type WebConfig = {
	readonly provider: string;
	readonly modelId: string;
	readonly thinkingLevel: ModelThinkingLevel;
	readonly workdir: string;
	readonly dataDir: string;
	readonly authFile: string;
	/** The entry in that file to use for `provider`, when it holds more than one sign-in. */
	readonly account?: string;
	readonly contextCap: number;
	readonly tz: string;
	/** Allow the agent's commands on this machine when there is no sandbox. */
	readonly localShell: boolean;
	/** The token of a 1Password service account. */
	readonly opToken?: string;
	readonly env: NodeJS.ProcessEnv;
};

export type WebAgent = {
	readonly harness: Harness;
	readonly models: MutableModels;
	readonly defaults: AgentDefaults;
	/** Which sign-in the default provider uses, when one is chosen. */
	readonly account?: string;
	readonly routineTask: RoutineTask;
	readonly approvals: WebApprovals;
	/** What the settings page shows: the services that are connected, and what did not start. */
	readonly connections: readonly string[];
	readonly problems: readonly string[];
	readonly now: () => number;
	readonly tz: string;
	close(): Promise<void>;
};

const DATABASE_FILE = "durable.sqlite";
const SCRIPT_MEMORY_BYTES = 256 * 1024 * 1024;

type SignIn = Pick<WebConfig, "provider" | "authFile" | "account">;
export async function modelsFor({ provider: own, authFile, account }: SignIn): Promise<MutableModels> {
	const credentials = new FileCredentialStore(authFile, account === undefined ? {} : { [own]: account });
	const models = await createAgentModels({ provider: own, credentials });
	for (const { providerId } of await credentials.list()) {
		if (models.getProvider(providerId) !== undefined) continue;
		const provider = await loadProvider(providerId);
		if (provider !== undefined) models.setProvider(provider);
	}
	return models;
}

type ServiceDeps = {
	readonly log: Logger;
	readonly now: () => number;
	readonly shellEnv: Record<string, string>;
	readonly onClose: (close: () => unknown) => void;
};

/** The browser, 1Password and remote MCP: what reaches beyond this machine with the owner's accounts. */
async function openServices(config: WebConfig, { log, now, shellEnv, onClose }: ServiceDeps) {
	const { env, dataDir, workdir, opToken } = config;
	const extensions: Extension[] = [];
	const connections: string[] = [];
	const problems: string[] = [];
	const remote = await createBrowserRunner({ env, dataDir, workdir, onClose });
	const browse = remote ?? (config.localShell ? createLocalBrowser(dataDir, workdir, shellEnv) : undefined);
	if (browse !== undefined) extensions.push(createWebBrowserExtension(browse, env, workdir));
	if (opToken !== undefined) {
		extensions.push(createVaultExtension({ env, now }, createOp(opToken, dataDir), browse, shellEnv));
		connections.push("1Password");
	}
	const approvals = new WebApprovals();
	const problem = (text: string) => {
		log.warn("plugin_problem", { problem: text });
		problems.push(text);
	};
	const mcp = await createMcpExtension({ env, dataDir, log, problem, onClose }, approvals);
	extensions.push(mcp);
	connections.push(...new Set((mcp.tools ?? []).map((tool) => tool.name.split("__")[1] ?? "")));
	return { extensions, approvals, connections, problems };
}

/** Open the assistant over its own database. Nothing here knows about Telegram; `server.ts` is its only channel. */
export async function openWebAgent(
	config: WebConfig,
	deps: { readonly log: Logger; readonly models?: MutableModels; readonly now?: () => number },
): Promise<WebAgent> {
	const { log } = deps;
	const { env, workdir, dataDir } = config;
	const now = deps.now ?? Date.now;
	await ensurePrivateDir(dataDir);
	await mkdir(workdir, { recursive: true });
	const models = deps.models ?? (await modelsFor(config));
	const model = { provider: config.provider, modelId: config.modelId };
	resolveModel(models, model, config.thinkingLevel);
	const defaults: AgentDefaults = { model, thinkingLevel: config.thinkingLevel, cwd: workdir };

	const closers: (() => unknown)[] = [];
	const close = async () => {
		for (const fn of closers.splice(0).reverse()) await fn();
	};
	try {
		const sandbox = await remoteFromEnv(env, "SANDBOX_HOST", dataDir);
		if (sandbox === undefined && !config.localShell)
			throw new Error(
				"SANDBOX_HOST is not set. To let the agent run commands on this machine, set FEATHER_LOCAL_SHELL=1",
			);
		closers.push(() => sandbox?.close());
		const envAt = (cwd: string) => sandbox?.at(cwd) ?? new NodeExecutionEnv({ cwd });
		const shellEnv = sandbox === undefined ? buildSafeEnv(env) : sandboxShellEnv(env);
		const images = await createNodePhotonImages().catch((error: unknown) => {
			log.warn("image_processor_unavailable", { error: errorSummary(error) });
			return undefined;
		});
		const scripts = new CodemodeSandbox({ memoryLimitBytes: SCRIPT_MEMORY_BYTES });
		closers.push(() => scripts.close());
		const routineTask = createRoutineTask(jobRunner(() => envAt(workdir), shellEnv));

		const registry = createRegistry();
		registry.install(createWorkspaceTools({ env: shellEnv, ...(images === undefined ? {} : { images }) }));
		if (images !== undefined) registry.install(createFitImagesExtension(images));
		registry.install(createWebPromptExtension(workdir, sandbox === undefined));
		registry.install(createMemoryExtension(workdir));
		registry.install(createEmptyAnswerExtension());
		registry.install(createCodemodeExtension({ sandbox: scripts, models: false }));
		registry.install(createAskExtension());
		registry.install(createRoutineExtension({ agent: defaults, tz: config.tz, now, task: () => routineTask }));
		configureHistory({ timeZone: config.tz });
		const onClose = (fn: () => unknown) => void closers.push(fn);
		registry.install(createHistoryExtension({ dataDir, workdir, env, onClose }));
		const services = await openServices(config, { log, now, shellEnv, onClose });
		for (const extension of services.extensions) registry.install(extension);

		const database = join(dataDir, DATABASE_FILE);
		const storage = await openNodeSqliteStorage(database);
		await makePrivate([database, `${database}-wal`, `${database}-shm`]);
		const harness = await Harness.open(
			storage,
			{
				models,
				registry,
				settings: createSettings({ contextCap: config.contextCap, models: models.getModels() }),
				env: (target) => envAt(target.cwd ?? workdir),
				onReport: (report) => log.warn("harness_report", { kind: report.kind, error: errorSummary(report.error) }),
				now,
			},
			BG,
		);
		closers.push(() => harness.close(BG));
		const { approvals, connections, problems } = services;
		const account = config.account === undefined ? {} : { account: config.account };
		return {
			...account,
			harness,
			models,
			defaults,
			routineTask,
			approvals,
			connections,
			problems,
			now,
			tz: config.tz,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

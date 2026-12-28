import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BrowserRunner } from "../plugins/browser.ts";

const TIMEOUT_MS = 120_000;

/** `agent-browser` on this machine, with a Chrome window and a profile of its own that keeps its logins. */
export function createLocalBrowser(dataDir: string, workdir: string, shellEnv: Record<string, string>): BrowserRunner {
	const env = {
		...shellEnv,
		AGENT_BROWSER_SESSION: "feather-web",
		AGENT_BROWSER_PROFILE: join(dataDir, "browser-profile"),
		AGENT_BROWSER_HEADED: "1",
	};
	return async (args, context) => {
		const shot = args[0] === "screenshot" ? args.find((arg) => arg.startsWith("/")) : undefined;
		if (shot !== undefined) await mkdir(dirname(shot), { recursive: true });
		return new Promise((resolve, reject) => {
			execFile(
				"agent-browser",
				[...args],
				{ env, cwd: workdir, timeout: TIMEOUT_MS, maxBuffer: 16 << 20, signal: context.abortSignal },
				(error, stdout, stderr) => {
					const output = `${stdout}${stderr}`;
					if (error === null) resolve({ exitCode: 0, output });
					else if (typeof error.code === "number") resolve({ exitCode: error.code, output });
					// The message would repeat the arguments, which can hold a password.
					else reject(new Error(`browser: ${error.code ?? error.signal ?? "stopped"}`));
				},
			);
		});
	};
}

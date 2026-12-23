import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { RunCommand } from "./task.ts";

const TIMEOUT_S = 600;
/** Output beyond this is dropped, so a runaway script cannot fill the bot's memory. */
const MAX_CHARS = 100_000;

/** Run a job's command in `env` with exactly the variables the agent's bash sees. */
export function jobRunner(env: () => ExecutionEnv, shellEnv: Record<string, string>): RunCommand {
	return async (command, context) => {
		const out = { stdout: "", stderr: "" };
		const result = await env().exec(
			command,
			{
				env: shellEnv,
				inheritEnv: false,
				timeout: TIMEOUT_S,
				onOutput: (text, _context, { stream }) => {
					if (out[stream].length < MAX_CHARS) out[stream] = (out[stream] + text).slice(0, MAX_CHARS);
				},
			},
			context,
		);
		const texts = { stdout: out.stdout.trim(), stderr: out.stderr.trim() };
		if (!result.ok) return { ok: false, status: result.error.message, ...texts };
		const { exitCode } = result.value;
		return { ok: exitCode === 0, status: exitCode === 0 ? "ok" : `exit code ${exitCode}`, ...texts };
	};
}

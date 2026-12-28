import { execFile } from "node:child_process";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type Extension, section } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { sandboxShellEnv } from "../runtime/remote.ts";
import { type BrowserRunner, clip, createBrowserRunner } from "./browser.ts";
import type { PluginContext } from "./load.ts";

const SECRET_TTL_MS = 15 * 60_000;
const OP_TIMEOUT_MS = 30_000;
const RUN_TIMEOUT_S = 600;
/** Shorter values would mangle ordinary output when replaced. */
const MIN_REDACT = 4;

export type Op = (args: readonly string[], signal?: AbortSignal) => Promise<string>;

/** The 1Password CLI with the service account token; its environment carries nothing else of the bot's. */
export function createOp(token: string, home: string | undefined): Op {
	const env = { PATH: process.env.PATH, HOME: home ?? "/tmp", OP_SERVICE_ACCOUNT_TOKEN: token };
	return (args, signal) =>
		new Promise((resolve, reject) => {
			execFile(
				"op",
				[...args],
				{ env, signal, timeout: OP_TIMEOUT_MS, maxBuffer: 8 << 20 },
				(error, stdout, stderr) => {
					if (error === null) resolve(stdout);
					else reject(new Error(`1Password: ${stderr.trim() || error.message.split("\n")[0]}`));
				},
			);
		});
}

type Item = { id: string; title: string; category?: string; urls?: { href: string }[] };
type Field = { label?: string; id: string; type?: string; reference?: string };

/** Reads secrets by reference, remembering them briefly: service accounts have a small daily request limit. */
export function createSecrets(op: Op, now: () => number) {
	const cache = new Map<string, { value: string; until: number }>();
	const seen = new Set<string>();
	return {
		async read(reference: string, signal?: AbortSignal): Promise<string> {
			if (!reference.startsWith("op://"))
				throw new Error(`not a secret reference (op://vault/item/field): ${reference}`);
			// One-time codes change every 30 seconds, so they are never cached.
			const volatile = /[?&]attribute=otp/.test(reference);
			const hit = cache.get(reference);
			if (!volatile && hit !== undefined && hit.until > now()) return hit.value;
			const value = await op(["read", "--no-newline", reference], signal);
			seen.add(value);
			if (!volatile) cache.set(reference, { value, until: now() + SECRET_TTL_MS });
			return value;
		},
		/** Replace every secret read so far, longest first, so one that contains another leaves no remainder. */
		redact(text: string): string {
			const values = [...seen].filter((value) => value.length >= MIN_REDACT).sort((a, b) => b.length - a.length);
			return values.reduce((out, value) => out.replaceAll(value, "[secret]"), text);
		},
	};
}

async function listItems(op: Op, signal?: AbortSignal): Promise<string> {
	const items = JSON.parse(await op(["item", "list", "--format", "json"], signal)) as Item[];
	if (items.length === 0) return "The vault is empty.";
	return items
		.map((item) => [item.id, item.title, item.category ?? "", item.urls?.[0]?.href ?? ""].join(" | "))
		.join("\n");
}

/** Field names and references of one item; values are dropped here and never leave this function. */
async function describeItem(op: Op, item: string, signal?: AbortSignal): Promise<string> {
	const found = JSON.parse(await op(["item", "get", "--format", "json", "--", item], signal)) as {
		title: string;
		fields?: Field[];
	};
	const fields = (found.fields ?? []).filter((field) => field.reference !== undefined);
	const lines = fields.map((field) => {
		const reference = field.type === "OTP" ? `${field.reference}?attribute=otp` : field.reference;
		return `${field.label ?? field.id}: ${reference}`;
	});
	return [found.title, ...lines].join("\n");
}

const GUIDE = [
	"vault_list, vault_run and vault_fill give you the credentials the owner shared through 1Password. You work with references (op://vault/item/field), never with the values.",
	"Use vault_run for commands and scripts that need a credential in an environment variable, and vault_fill to type one into the browser. Never print, store or send a credential.",
].join("\n");

const say = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], isError });

export function createVaultExtension(
	ctx: Pick<PluginContext, "env" | "now">,
	op: Op,
	browse: BrowserRunner | undefined,
	shellEnv: Readonly<Record<string, string>> = sandboxShellEnv(ctx.env),
): Extension {
	const secrets = createSecrets(op, ctx.now);
	const list = defineTool({
		name: "vault_list",
		description:
			"List the 1Password items shared with you (id, title, type, site), or the field references of one item. Never shows values.",
		parameters: obj({ item: opt(str({ minLength: 1, description: "Item title or id, to see its field references" })) }),
		replay: "safe",
		execute: async ({ item }, _api, context) =>
			say(
				item === undefined
					? await listItems(op, context.abortSignal)
					: await describeItem(op, item, context.abortSignal),
			),
	});
	const run = defineTool({
		name: "vault_run",
		description:
			"Run a bash command in the sandbox with credentials in environment variables. Values are replaced with [secret] in the output.",
		parameters: obj({
			command: str({
				minLength: 1,
				description: 'Bash command; use the variables, e.g. curl -H "Authorization: Bearer $TOKEN" …',
			}),
			secrets: arr(
				obj({
					name: str({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$", description: "Environment variable name" }),
					reference: str({ description: "op://vault/item/field" }),
				}),
				{ minItems: 1 },
			),
		}),
		replay: "unsafe",
		execute: async (args, api, context: Context) => {
			if (api.env === undefined) return say("No sandbox is available.", true);
			const env = { ...shellEnv };
			for (const { name, reference } of args.secrets) env[name] = await secrets.read(reference, context.abortSignal);
			const chunks: string[] = [];
			const result = await api.env.exec(
				args.command,
				{ env, inheritEnv: false, timeout: RUN_TIMEOUT_S, onOutput: (text) => void chunks.push(text) },
				context,
			);
			const output = clip(secrets.redact(chunks.join("")).trim());
			if (!result.ok) return say(`${output}\n[${result.error.message}]`.trim(), true);
			const { exitCode } = result.value;
			return exitCode === 0 ? say(output || "ok") : say(`${output}\n[exit code ${exitCode}]`.trim(), true);
		},
	});
	const fill = defineTool({
		name: "vault_fill",
		description: "Type a credential into a field of the page open in the browser, without showing it to you.",
		parameters: obj({
			selector: str({ minLength: 1, description: "Element ref from a snapshot (@e3) or a CSS selector" }),
			reference: str({ description: "op://vault/item/field; add ?attribute=otp for a one-time code" }),
		}),
		replay: "unsafe",
		execute: async ({ selector, reference }, _api, context) => {
			if (browse === undefined) return say("The browser is not available.", true);
			const value = await secrets.read(reference, context.abortSignal);
			const { exitCode, output } = await browse(["fill", selector, "--", value], context);
			return exitCode === 0 ? say(`Filled ${selector}.`) : say(secrets.redact(output).trim(), true);
		},
	});
	return defineExtension({
		name: "vault",
		tools: [list, run, fill],
		sections: [section("vault", () => GUIDE)],
	});
}

export default async function vaultPlugin(ctx: PluginContext): Promise<Extension> {
	const token = ctx.env.OP_SERVICE_ACCOUNT_TOKEN?.trim();
	if (!token) throw new Error("OP_SERVICE_ACCOUNT_TOKEN is not set");
	return createVaultExtension(ctx, createOp(token, ctx.env.HOME), await createBrowserRunner(ctx));
}

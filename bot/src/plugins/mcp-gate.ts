import { createHash, randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import { ChatInfo, topic } from "../channel/docs.ts";
import { MCP_DECISION_KEY, McpDecision, McpPending, mcpGateData, type PendingMcpCall } from "../channel/mcp-gate.ts";
import { errorSummary } from "../runtime/log.ts";
import { parseMinutes } from "./approval.ts";
import type { PluginContext } from "./load.ts";

/** Longest call shown for approval; a longer one is refused, never cut. Well inside one rich message. */
export const MAX_SHOWN_CHARS = 12_000;

type Ctx = Pick<PluginContext, "env" | "log" | "telegram">;

/**
 * Characters that could hide or reorder text, end the code block, or be read as markup there. Newlines stay: JSON
 * strings hold none, so every one is layout.
 */
const UNSAFE =
	/[\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800`<]|(?!\n)\p{Cc}|(?! )\p{Zs}|&(?=#|[a-z0-9]+;)/giu;

/** Exact JSON on lines of its own; unsafe characters are written as `\uXXXX`, which keeps it the same JSON. */
export function safeJson(value: unknown): string {
	return JSON.stringify(value, null, 2).replace(UNSAFE, (char) =>
		Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""),
	);
}

/** What the arguments do not show, by server name: Google emails guests unless told otherwise. */
const WARNINGS: ReadonlyMap<string, string> = new Map([
	["calendar", "⚠️ Google may email the guests, even if the call says nothing about notifications."],
]);

function refused(reason: string): ToolExecutionResult {
	return { output: [{ type: "text", text: `Not run: ${reason}` }], isError: true };
}

/** Say under the question how it ended, without its buttons; never throws. */
async function mark(item: PendingMcpCall, note: string, api: ToolExecutionApi, context: Context, ctx: Ctx) {
	if (item.messageId === undefined) return;
	try {
		const chat = await api.snapshot(ChatInfo, api.conversationId, context);
		if (chat === undefined) return;
		await ctx.telegram.port().editMessageText(chat.chatId, item.messageId, `${item.body}\n\n${note}`, { rich: true });
	} catch (error) {
		ctx.log.warn("mcp_gate_mark_failed", { error: errorSummary(error) });
	}
}

/** Remove the call's pending item and return it. Only the first caller gets it, also across restarts. */
async function take(api: ToolExecutionApi, context: Context): Promise<PendingMcpCall | undefined> {
	return api.commit(async (tx) => {
		const { items } = await tx.doc(McpPending, api.conversationId);
		const item = items[String(api.taskId)];
		// Copied: a document's objects are unusable once the commit settles.
		const copy = item === undefined ? undefined : { ...item };
		delete items[String(api.taskId)];
		return copy;
	}, context);
}

/**
 * Run an MCP call only after the owner tapped Allow under a question showing exactly this call. The tap serves this
 * one tool task, once: the item is removed in a commit before `run`, so a rerun finds nothing to use. Anything else (no
 * answer in time, a typed message, a changed call or connection, a chat without buttons) does not run it. Works
 * without the `approval` plugin: the buttons are handled by the channel.
 */
export async function gateMcp(
	server: string,
	tool: string,
	args: Record<string, unknown>,
	api: ToolExecutionApi,
	context: Context,
	ctx: Ctx,
	run: () => Promise<ToolExecutionResult>,
	connectionId: string,
): Promise<ToolExecutionResult | ToolPark> {
	const digest = createHash("sha256")
		.update(JSON.stringify([connectionId, server, tool, args]))
		.digest("hex");
	const decision = await api.readSignal(McpDecision, MCP_DECISION_KEY, context);
	if (decision === undefined && api.wake === undefined) return ask(server, tool, args, digest, api, context, ctx);

	const item = await take(api, context);
	if (item === undefined) return refused("this approval was already used or is gone. The call may have run before.");
	const refuse = async (note: string, reason: string) => {
		await mark(item, note, api, context, ctx);
		return refused(reason);
	};
	if (decision?.kind !== "value" || api.now() >= item.until)
		return refuse("⌛ Not run: no answer in time", "the owner did not approve it in time.");
	if (!decision.value.allow || decision.value.nonce !== item.nonce)
		return refuse("❌ Not run", "the owner did not approve this call. Do not retry it unless the owner asks.");
	if (item.digest !== digest)
		return refuse("⚠️ Not run: the call or its connection changed", "the connection changed since the owner was asked.");
	context.abortSignal?.throwIfAborted();
	// Not awaited: a slow Telegram must not hold up the approved call.
	void mark(item, "✅ Allowed once", api, context, ctx);
	return run();
}

async function ask(
	server: string,
	tool: string,
	args: Record<string, unknown>,
	digest: string,
	api: ToolExecutionApi,
	context: Context,
	ctx: Ctx,
): Promise<ToolExecutionResult | ToolPark> {
	const chat = await api.snapshot(ChatInfo, api.conversationId, context);
	if (chat === undefined || ctx.telegram.canNotify?.(chat.chatId) !== true)
		return refused("this call needs the owner's approval, and no Telegram chat is bound to this conversation.");
	if (!ctx.telegram.rich) return refused("this call needs the owner's tap, and buttons are off (TELEGRAM_RICH=never).");
	const shown = `server: ${safeJson(server)}\ntool: ${safeJson(tool)}\narguments: ${safeJson(args)}`;
	if (shown.length > MAX_SHOWN_CHARS)
		return refused(
			`the call is too long to show the owner in full (${shown.length} characters, at most ${MAX_SHOWN_CHARS}). Make it smaller.`,
		);
	const warning = WARNINGS.get(server);
	const until = api.now() + parseMinutes({ env: ctx.env, problem: () => undefined }) * 60_000;
	const key = String(api.taskId);
	const item: PendingMcpCall = {
		digest,
		nonce: randomBytes(8).toString("hex"),
		until,
		body: `🔐 **Allow this call once?**\n\n\`\`\`\n${shown}\n\`\`\`${warning === undefined ? "" : `\n\n${warning}`}`,
	};
	await api.commit(async (tx) => {
		const { items } = await tx.doc(McpPending, api.conversationId);
		// Calls cut off before they waited leave their item behind.
		for (const [id, old] of Object.entries(items)) if (old.until <= api.now()) delete items[id];
		items[key] = { ...item };
	}, context);
	const button = (allow: boolean, label: string) =>
		`<tg-button type="callback_data" data="${mcpGateData(api.taskId, item.nonce, allow)}">${label}</tg-button>`;
	const markdown = `${item.body}\n\n<tg-button-row>${button(true, "Allow once")}${button(false, "Deny")}</tg-button-row>`;
	try {
		const options = { ...topic(chat.threadId), rich: true };
		item.messageId = await ctx.telegram.port().sendMessage(chat.chatId, markdown, options);
	} catch (error) {
		ctx.log.warn("mcp_gate_send_failed", { chat: chat.chatId, error: errorSummary(error) });
		await take(api, context);
		return refused("the question could not be sent to Telegram.");
	}
	// Until this commit a tap decides nothing, as its message is not known to be the question.
	await api.commit(async (tx) => {
		(await tx.doc(McpPending, api.conversationId)).items[key] = { ...item };
	}, context);
	return { kind: "sleep", until, signals: [McpDecision.key(MCP_DECISION_KEY)] };
}

/** The tool's `cancel`: a stopped call takes its question back. */
export async function cancelMcpGate(api: ToolExecutionApi, context: Context, ctx: Ctx): Promise<void> {
	const item = await take(api, context);
	if (item !== undefined) await mark(item, "⏹ Stopped, not run", api, context, ctx);
}

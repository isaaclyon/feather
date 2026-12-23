import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, defineSignal, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { bool, obj, str } from "@earendil-works/pi-schema";
import { ChatInfo } from "./docs.ts";
import type { ChannelRuntime } from "./scope.ts";

/** The owner's decision on one MCP call. Kept apart from `ask_approval`, whose answers are only advice to the model. */
export const McpDecision = defineSignal({
	name: "tg.mcp-gate",
	version: 1,
	schema: obj({ allow: bool(), nonce: str() }),
});

export const MCP_DECISION_KEY = "decision";

/**
 * One waiting call: `digest` is the exact call and connection shown to the owner, `nonce` the secret in its buttons,
 * `messageId` the question. Removing the item is what uses the approval up.
 */
export type PendingMcpCall = { digest: string; nonce: string; until: number; body: string; messageId?: number };

export const McpPending = defineDoc<{ items: Record<string, PendingMcpCall> }>({
	kind: "tg.mcp-pending",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: {} }),
});

const PREFIX = "mcp-gate:";
const DATA = /^mcp-gate:(\d{1,15}):([0-9a-f]{16}):(yes|no)$/;

/** At most 45 bytes, under Telegram's 64. */
export function mcpGateData(taskId: TaskId, nonce: string, allow: boolean): string {
	return `${PREFIX}${taskId}:${nonce}:${allow ? "yes" : "no"}`;
}

/** A typed message is no approval: it refuses every call waiting in the conversation, then is answered itself. */
export async function refusePendingMcp(tx: Tx, conversationId: ConversationId): Promise<void> {
	const pending = await tx.doc(McpPending, conversationId);
	const waiting = Object.entries(pending.items).map(([id, { nonce }]) => ({ id: Number(id) as TaskId, nonce }));
	for (const { id, nonce } of waiting) await tx.signal(id, McpDecision, MCP_DECISION_KEY, { allow: false, nonce });
}

/**
 * True when the tap carries gate data, valid or not: it is then never the user's message. It decides a call only from
 * that call's own question. The model can write buttons and guess task ids, but knows neither the nonce nor can it
 * put a button under that message.
 */
export async function mcpGateTap(
	rt: Pick<ChannelRuntime, "harness" | "log">,
	data: string,
	at: { readonly chatId: number; readonly messageId: number; readonly threadId?: number },
): Promise<boolean> {
	if (!data.startsWith(PREFIX)) return false;
	const match = DATA.exec(data);
	const taskId = Number(match?.[1]) as TaskId;
	const result = match === null ? "invalid" : await decide(rt, taskId, match[2] ?? "", match[3] === "yes", at);
	rt.log.info("mcp_gate_tap", { chat: at.chatId, message: at.messageId, result });
	return true;
}

async function decide(
	{ harness }: Pick<ChannelRuntime, "harness">,
	taskId: TaskId,
	nonce: string,
	allow: boolean,
	at: { readonly chatId: number; readonly messageId: number; readonly threadId?: number },
): Promise<string> {
	const task = await harness.getTask(taskId, BG);
	if (task === undefined) return "not_found";
	const chat = await harness.snapshot(ChatInfo, task.conversationId, BG);
	const item = (await harness.snapshot(McpPending, task.conversationId, BG))?.items[String(taskId)];
	const own = chat?.chatId === at.chatId && chat.threadId === at.threadId && item?.messageId === at.messageId;
	if (!own || item.nonce !== nonce) return "foreign";
	return harness.signal(taskId, McpDecision, MCP_DECISION_KEY, { allow, nonce }, BG);
}

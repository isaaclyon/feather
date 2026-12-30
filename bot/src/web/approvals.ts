import { createHash, randomBytes, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
	defineDoc,
	type Harness,
	type TaskId,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolPark,
	type Tx,
} from "@earendil-works/pi-durable";
import { MCP_DECISION_KEY, McpDecision } from "../channel/mcp-gate.ts";
import type { McpApprover } from "../plugins/mcp.ts";
import { MAX_SHOWN_CHARS, safeJson } from "../plugins/mcp-gate.ts";
import { Chats } from "./docs.ts";

const WAIT_MS = 60 * 60_000;
const GOOGLE_WAIT_MS = 5 * 60_000;
/** Calls where the owner's tap on Feather's card also answers Google's question, which shows the same details. */
const ONE_TAP: ReadonlySet<string> = new Set(["calendar.create_event"]);

type Pending = {
	conversationId: number;
	digest: string;
	nonce: string;
	until: number;
	title: string;
	text: string;
	warning?: string;
};

/** Calls waiting for the owner, by the id of the tool task. Removing one is what uses its approval up. */
export const PendingCalls = defineDoc<{ items: Record<string, Pending> }>({
	kind: "feather.web.approvals",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({ items: {} }),
});

/** A question as the app shows it. The model never sees `id`, which holds the nonce. */
export type Approval = { id: string; title: string; text: string; warning?: string };

type Question = Approval & { conversationId: number; finish(allow: boolean): void };

const refused = (reason: string): ToolExecutionResult => ({
	output: [{ type: "text", text: `Not run: ${reason}` }],
	isError: true,
});

async function take(api: ToolExecutionApi, context: Context): Promise<Pending | undefined> {
	return api.commit(async (tx) => {
		const { items } = await tx.doc(PendingCalls);
		const item = items[String(api.taskId)];
		const copy = item === undefined ? undefined : { ...item };
		delete items[String(api.taskId)];
		return copy;
	}, context);
}

/** Buttons in the web app that decide one exact MCP call, once. Anything but a tap on Allow does not run it. */
export class WebApprovals implements McpApprover {
	readonly asks = "asks the owner in the app automatically";
	/** Google's questions, asked while a call is under way. They end with the process, like the call. */
	readonly #questions = new Map<string, Question>();
	/** Approved calls under way whose one question from Google is already answered. */
	readonly #answered = new Set<string>();
	onChange: (conversationId: string) => void = () => {};

	async gate(
		server: string,
		tool: string,
		args: Record<string, unknown>,
		api: ToolExecutionApi,
		context: Context,
		run: () => Promise<ToolExecutionResult>,
		connectionId: string,
	): Promise<ToolExecutionResult | ToolPark> {
		const digest = createHash("sha256")
			.update(JSON.stringify([connectionId, server, tool, args]))
			.digest("hex");
		const decision = await api.readSignal(McpDecision, MCP_DECISION_KEY, context);
		if (decision === undefined && api.wake === undefined) return this.#ask(server, tool, args, digest, api, context);
		const item = await take(api, context);
		if (item === undefined) return refused("this approval was already used or is gone. The call may have run before.");
		if (decision?.kind !== "value" || api.now() >= item.until) return refused("the owner did not approve it in time.");
		if (!decision.value.allow || decision.value.nonce !== item.nonce)
			return refused("the owner did not approve this call. Do not retry it unless the owner asks.");
		if (item.digest !== digest) return refused("the connection changed since the owner was asked.");
		context.abortSignal?.throwIfAborted();
		if (!ONE_TAP.has(`${server}.${tool}`)) return run();
		const key = String(api.taskId);
		this.#answered.add(key);
		try {
			return await run();
		} finally {
			this.#answered.delete(key);
		}
	}

	async #ask(
		server: string,
		tool: string,
		args: Record<string, unknown>,
		digest: string,
		api: ToolExecutionApi,
		context: Context,
	): Promise<ToolExecutionResult | ToolPark> {
		const chat = (await api.snapshot(Chats, context))?.items[String(api.conversationId)];
		if (chat === undefined || chat.archived) return refused("this conversation has no chat to ask the owner in.");
		const text = safeJson(args);
		if (text.length > MAX_SHOWN_CHARS)
			return refused("the call is too long to show the owner in full. Make it shorter.");
		const until = api.now() + WAIT_MS;
		const item: Pending = {
			conversationId: Number(api.conversationId),
			digest,
			nonce: randomBytes(8).toString("hex"),
			until,
			title: `${server}: ${tool}`,
			text,
			...(server === "calendar" ? { warning: "Google may email the guests, even if the call does not say so." } : {}),
		};
		await api.commit(async (tx) => {
			const { items } = await tx.doc(PendingCalls);
			// Calls cut off before they waited leave their item behind.
			for (const [id, old] of Object.entries(items)) if (old.until <= api.now()) delete items[id];
			items[String(api.taskId)] = item;
		}, context);
		return { kind: "sleep", until, signals: [McpDecision.key(MCP_DECISION_KEY)] };
	}

	async cancel(api: ToolExecutionApi, context: Context): Promise<void> {
		await take(api, context);
	}

	async confirm(
		api: ToolExecutionApi,
		_context: Context,
		tool: string,
		text: string,
		signal: AbortSignal,
	): Promise<boolean> {
		// Used up here: a second question about the same call goes to the owner.
		if (ONE_TAP.has(tool) && this.#answered.delete(String(api.taskId))) return !signal.aborted;
		const shown = safeJson(text);
		if (shown.length > MAX_SHOWN_CHARS || signal.aborted) return false;
		const id = `google:${randomUUID()}`;
		const limit = AbortSignal.any([signal, AbortSignal.timeout(GOOGLE_WAIT_MS)]);
		const allow = await new Promise<boolean>((resolve) => {
			const deny = () => finish(false);
			const finish = (yes: boolean) => {
				limit.removeEventListener("abort", deny);
				this.#questions.delete(id);
				resolve(yes);
				this.onChange(String(api.conversationId));
			};
			const title = `Google also asks: ${tool}`;
			this.#questions.set(id, { id, title, text: shown, conversationId: Number(api.conversationId), finish });
			limit.addEventListener("abort", deny, { once: true });
			this.onChange(String(api.conversationId));
		});
		return allow && !signal.aborted;
	}

	/** What waits in a conversation, given the stored calls. */
	list(conversationId: string, stored: Record<string, Pending>, now: number): Approval[] {
		const mine = (item: { conversationId: number }) => String(item.conversationId) === conversationId;
		const calls = Object.entries(stored)
			.filter(([, item]) => mine(item) && item.until > now)
			.map(([id, { nonce, title, text, warning }]) => ({
				id: `${id}:${nonce}`,
				title,
				text,
				...(warning === undefined ? {} : { warning }),
			}));
		const questions = [...this.#questions.values()].filter(mine).map(({ id, title, text }) => ({ id, title, text }));
		return [...calls, ...questions];
	}

	/** The owner's tap. False when the question is gone, or belongs to another conversation. */
	async decide(harness: Harness, conversationId: string, id: string, allow: boolean): Promise<boolean> {
		const question = this.#questions.get(id);
		if (question !== undefined) {
			if (String(question.conversationId) !== conversationId) return false;
			question.finish(allow);
			return true;
		}
		const [taskId = "", nonce = ""] = id.split(":");
		const item = (await harness.snapshot(PendingCalls, BG))?.items[taskId];
		if (item === undefined || item.nonce !== nonce || String(item.conversationId) !== conversationId) return false;
		await harness.signal(Number(taskId) as TaskId, McpDecision, MCP_DECISION_KEY, { allow, nonce }, BG);
		return true;
	}

	/** A typed message is no approval: it refuses every call waiting in the conversation. */
	async refuseAll(tx: Tx, conversationId: string): Promise<void> {
		for (const question of [...this.#questions.values()])
			if (String(question.conversationId) === conversationId) question.finish(false);
		const { items } = await tx.doc(PendingCalls);
		const waiting = Object.entries(items)
			.filter(([, item]) => String(item.conversationId) === conversationId)
			.map(([id, { nonce }]) => ({ id: Number(id) as TaskId, nonce }));
		for (const { id, nonce } of waiting) await tx.signal(id, McpDecision, MCP_DECISION_KEY, { allow: false, nonce });
	}
}

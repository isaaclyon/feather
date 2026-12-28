import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type ConversationId, configure, defineDoc, type ModelRef, type Tx } from "@earendil-works/pi-durable";

export type Chat = {
	title: string;
	/** The owner or a routine named it; otherwise the first message names it. */
	named: boolean;
	kind: "chat" | "routine";
	createdAt: number;
	/** The newest entry the owner has seen. */
	readId: number;
	archived?: boolean;
	archivedAt?: number;
	/** The routine of an archived chat, kept so it can start again. */
	stopped?: Routine;
};

/** Every conversation in the list, by conversation id. */
export const Chats = defineDoc<{ items: Record<string, Chat> }>({
	kind: "feather.web.chats",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({ items: {} }),
});

export type Run = { at: number; ok: boolean; status: string; output: string };
export type Routine = {
	name: string;
	/** What the agent is to do; without it, what the command prints is shown as it is. */
	prompt?: string;
	/** Runs first, without a model call. When it prints nothing, nothing happens. */
	command?: string;
	/** Five cron fields; absent for a routine that runs once. */
	cron?: string;
	tz: string;
	/** Absent once a one-time routine has run. */
	next?: number;
	paused?: boolean;
	/** The last command failed: the agent was told, and is not told again until one succeeds. */
	failing?: boolean;
	/** The newest schedule. A task made for an older one ends when it wakes. */
	rev: number;
	/** The tool call that made it, so a rerun of that call after a restart finds it. */
	madeBy: number;
	runs: Run[];
};

/** Routines by the id of the conversation each one runs in. */
export const Routines = defineDoc<{ items: Record<string, Routine> }>({
	kind: "feather.web.routines",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({ items: {} }),
});

/** Entry kinds: a routine coming due, and what a command printed for the owner. */
export const RUN_ENTRY = "feather.run";
export const OUTPUT_ENTRY = "feather.output";

export type AgentDefaults = {
	readonly model: ModelRef;
	readonly thinkingLevel: ModelThinkingLevel;
	readonly cwd: string;
};

/** Create a conversation and put it in the list, in the caller's commit. */
export async function addChat(
	tx: Tx,
	agent: AgentDefaults,
	chat: Pick<Chat, "title" | "named" | "kind" | "createdAt">,
): Promise<ConversationId> {
	const chats = await tx.doc(Chats);
	const record = await tx.createConversation({ ownership: { kind: "ownerless" } });
	await configure(tx, record.id, agent);
	chats.items[String(record.id)] = { ...chat, readId: 0 };
	return record.id;
}

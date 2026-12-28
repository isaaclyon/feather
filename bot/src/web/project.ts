import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { ConversationView, EntryRecord, InboxItem, LiveState } from "@earendil-works/pi-durable";
import type { Approval } from "./approvals.ts";
import { ASK_TOOL, type Ask } from "./ask.ts";
import { OUTPUT_ENTRY, RUN_ENTRY } from "./docs.ts";
import { QUIET_MARK } from "./routine-tool.ts";

export type ToolRow = { id: string; name: string; target: string; status: "running" | "ok" | "error"; error?: string };
export type WebMessage = {
	id: string;
	/** `run`: a routine came due. `quiet`: it had nothing to tell. `note`: something about the conversation itself. */
	role: "user" | "assistant" | "run" | "quiet" | "note" | "error";
	text: string;
	timestamp?: number;
	tools?: ToolRow[];
	ask?: Ask;
	/** Waiting for the current run to end. */
	queued?: boolean;
	streaming?: boolean;
};
export type Status = "idle" | "working" | "blocked" | "error";
export type Page = { messages: WebMessage[]; status: Status; lastId: number; unreadId: number; compacting: boolean };
/** A page with the calls that wait for the owner's permission. */
export type FullPage = Page & { approvals: Approval[] };

const SHOWN = 200;
const short = (value: unknown, limit = 160): string => {
	const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
	return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
};

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part: { type?: string; text?: string }) => (part.type === "text" && part.text ? [part.text] : []))
		.join("\n\n")
		.trim();
}

function targetOf(args: unknown): string {
	const given = (args ?? {}) as Record<string, unknown>;
	const list = Array.isArray(given.args) ? given.args.join(" ") : undefined;
	return short(given.command ?? given.path ?? given.query ?? list ?? given.name);
}

class Builder {
	readonly messages: WebMessage[] = [];
	readonly #calls = new Map<string, ToolRow>();
	/** The newest entry that should alert the owner. */
	unreadId = 0;

	add(entry: EntryRecord): void {
		const message = entry.model?.[0];
		const timestamp = message?.timestamp;
		const id = String(entry.id);
		const data = (entry.data ?? {}) as { due?: number; at?: number; text?: string };
		if (entry.kind === "pi.user") this.messages.push({ id, role: "user", text: textOf(message?.content), timestamp });
		else if (entry.kind === RUN_ENTRY) this.messages.push({ id, role: "run", text: "", timestamp: data.due });
		else if (entry.kind === OUTPUT_ENTRY) {
			this.messages.push({ id, role: "assistant", text: data.text ?? "", timestamp: data.at });
			this.unreadId = Number(entry.id);
		} else if (entry.kind === "pi.compaction")
			this.messages.push({ id, role: "note", text: "Earlier messages summarized" });
		else if (entry.kind === "pi.assistant") this.answer(id, message as AssistantMessage);
		else if (entry.kind === "pi.tool-result") this.result(message);
	}

	answer(id: string, message: AssistantMessage, streaming = false): void {
		const text = textOf(message.content);
		const { timestamp } = message;
		const base = { id, timestamp, ...(streaming ? { streaming } : {}) };
		if (text.startsWith(QUIET_MARK))
			this.messages.push({ ...base, role: "quiet", text: text.slice(QUIET_MARK.length).trim() });
		else if (text !== "") {
			this.messages.push({ ...base, role: "assistant", text });
			if (!streaming) this.unreadId = Number(id);
		}
		// Arguments that are still streaming are not worth showing.
		if (!streaming) this.#callsOf(id, message);
	}

	#callsOf(id: string, message: AssistantMessage): void {
		for (const part of message.content) if (part.type === "toolCall") this.#call(id, part, message.timestamp);
	}

	#call(id: string, call: { id: string; name: string; arguments: unknown }, timestamp: number): void {
		if (call.name === ASK_TOOL) {
			const ask = call.arguments as Partial<Ask>;
			if (typeof ask.question !== "string" || !Array.isArray(ask.options)) return;
			const options = ask.options.filter((option) => typeof option === "string");
			this.messages.push({
				id: `${id}:ask`,
				role: "assistant",
				text: "",
				timestamp,
				ask: { question: ask.question, options },
			});
			this.unreadId = Number(id);
			return;
		}
		const row: ToolRow = { id: call.id, name: call.name, target: targetOf(call.arguments), status: "running" };
		this.#calls.set(call.id, row);
		let last = this.messages.at(-1);
		if (last === undefined || last.ask !== undefined) {
			last = { id: `${id}:tools`, role: "note", text: "", timestamp };
			this.messages.push(last);
		}
		last.tools ??= [];
		last.tools.push(row);
	}

	result(message: Message | undefined): void {
		if (message?.role !== "toolResult") return;
		const row = this.#calls.get(message.toolCallId);
		if (row === undefined) return;
		row.status = message.isError ? "error" : "ok";
		if (message.isError) row.error = short(textOf(message.content).split("\n", 1)[0]);
	}
}

function statusOf(live: LiveState | undefined, messages: readonly WebMessage[]): Status {
	if (live?.run !== undefined) return "working";
	if (live?.runFailure !== undefined && live.runFailure.reason !== "aborted") return "error";
	return messages.at(-1)?.ask === undefined ? "idle" : "blocked";
}

function queued(items: readonly InboxItem[]): WebMessage[] {
	return items.flatMap((item) =>
		item.mode === "write" || item.entry !== undefined
			? []
			: [{ id: `q${item.id}`, role: "user" as const, text: textOf(item.content), queued: true }],
	);
}

/** What the app shows of a conversation: messages, one line per tool call, and what it is doing. */
export function projectView(view: ConversationView): Page {
	const live = view.docs["pi.live"] as LiveState | undefined;
	const builder = new Builder();
	for (const entry of view.entries) builder.add(entry);
	const partial = live?.generation?.message;
	if (partial !== undefined) builder.answer("live", partial as AssistantMessage, true);
	const status = statusOf(live, builder.messages);
	const { messages } = builder;
	if (status === "error")
		messages.push({ id: "failure", role: "error", text: live?.runFailure?.detail ?? live?.runFailure?.reason ?? "" });
	messages.push(...queued((view.docs["pi.inbox"] as { items?: InboxItem[] } | undefined)?.items ?? []));
	return {
		messages: messages.slice(-SHOWN),
		status,
		lastId: Number(view.entries.at(-1)?.id ?? 0),
		unreadId: builder.unreadId,
		compacting: (live?.compactions?.length ?? 0) > 0,
	};
}

import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, ConversationWatch, ModelRef } from "@earendil-works/pi-durable";
import { formatLocal } from "../plugins/reminders/time.ts";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { type Approval, PendingCalls } from "./approvals.ts";
import type { Ask } from "./ask.ts";
import { addChat, type Chat, Chats, type Routine, Routines } from "./docs.ts";
import type { WebAgent } from "./open.ts";
import { type FullPage, type Page, projectView, type Status } from "./project.ts";
import type { Alert } from "./push.ts";
import { startRoutine } from "./routine-task.ts";
import { scheduleOf } from "./routine-tool.ts";
import { describeSchedule, readSchedule } from "./schedule.ts";
import { archiveChat, BadRequest, badRequest, checked, editRoutine, type RoutineEdit, restoreChat } from "./shelf.ts";

const WINDOW = { min: 200, max: 400 };
const PUBLISH_MS = 150;
export const NEW_CHAT = "New chat";

type AgentChoice = { model?: ModelRef; thinkingLevel?: ModelThinkingLevel };
type Open = { conversation: Conversation; watch: ConversationWatch; page: Page; agent: AgentChoice };
export type ChatRow = {
	id: string;
	title: string;
	kind: Chat["kind"];
	status: Status;
	unread: boolean;
	lastId: number;
	sortTs: number;
	preview: { role: string; text: string } | null;
	model: string | null;
	thinking: string | null;
	routine: (Pick<Routine, "cron" | "next" | "paused" | "prompt" | "command" | "runs"> & { when: string }) | null;
	/** What waits for the owner here, so a list can show it with its buttons. */
	approvals: Approval[];
	ask: Ask | null;
};
export type ArchivedRow = { id: string; title: string; kind: Chat["kind"]; when: string | null };
const ARCHIVED_SHOWN = 100;

export { BadRequest };

/** Watches every conversation and tells listeners, a few times a second at most, which of them changed. */
export class Hub {
	readonly #agent: WebAgent;
	readonly #log: Logger;
	readonly #open = new Map<string, Open>();
	readonly #listeners = new Set<(changed: ReadonlySet<string>) => void>();
	readonly #changed = new Set<string>();
	#chats: Record<string, Chat> = {};
	#routines: Record<string, Routine> = {};
	#calls: Parameters<WebAgent["approvals"]["list"]>[1] = {};
	/** What the owner was last told about in each chat, so nothing is told twice. */
	readonly #told = new Map<string, string>();
	/** How many windows show each chat right now. */
	readonly #viewing = new Map<string, number>();
	onAlert: (alert: Alert) => void = () => {};
	readonly #alertListeners = new Set<(alert: Alert) => void>();
	#timer: NodeJS.Timeout | undefined;
	#syncing: Promise<void> = Promise.resolve();
	#closed = false;

	constructor(agent: WebAgent, log: Logger) {
		this.#agent = agent;
		this.#log = log;
	}

	async start(): Promise<void> {
		const { harness, defaults, now } = this.#agent;
		await harness.commit(async (tx) => {
			await tx.doc(Routines);
			await tx.doc(PendingCalls);
			if (Object.keys((await tx.doc(Chats)).items).length > 0) return;
			await addChat(tx, defaults, { title: "Assistant", named: true, kind: "chat", createdAt: now() });
		}, BG);
		const observer = { advance: () => void this.#sync(), end: () => {} };
		await harness.observeDoc(Chats, observer, BG);
		await harness.observeDoc(Routines, observer, BG);
		await harness.observeDoc(PendingCalls, observer, BG);
		this.#agent.approvals.onChange = (id) => this.#publish(id);
		await this.#sync();
		// What was there before this start is not news.
		for (const row of this.rows()) this.#told.set(row.id, this.#news(row) ?? "");
		harness.resume();
	}

	async stop(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#timer);
		await this.#syncing;
		await Promise.all([...this.#open.values()].map((open) => open.watch.stop()));
	}

	listen(listener: (changed: ReadonlySet<string>) => void): () => void {
		this.#listeners.add(listener);
		return () => void this.#listeners.delete(listener);
	}

	/** Another app that shows these chats, and sends the notifications itself. */
	listenAlerts(listener: (alert: Alert) => void): () => void {
		this.#alertListeners.add(listener);
		return () => void this.#alertListeners.delete(listener);
	}

	/** Read the lists again and watch conversations that are new, such as one a routine was just given. */
	#sync(): Promise<void> {
		this.#syncing = this.#syncing
			.then(() => this.#readLists())
			.catch((error: unknown) => this.#log.warn("web_sync_failed", { error: errorSummary(error) }));
		return this.#syncing;
	}

	async #readLists(): Promise<void> {
		if (this.#closed) return;
		const { harness } = this.#agent;
		this.#chats = structuredClone((await harness.snapshot(Chats, BG))?.items ?? {});
		this.#routines = structuredClone((await harness.snapshot(Routines, BG))?.items ?? {});
		this.#calls = structuredClone((await harness.snapshot(PendingCalls, BG))?.items ?? {});
		for (const [id, chat] of Object.entries(this.#chats)) {
			// Questions are not part of the watched conversation, so look at every open chat again.
			this.#changed.add(id);
			if (chat.archived) {
				await this.#open.get(id)?.watch.stop();
				this.#open.delete(id);
			} else if (!this.#open.has(id)) await this.#watch(id);
		}
		this.#publish();
	}

	async #watch(id: string): Promise<void> {
		const conversation = await this.#agent.harness.conversation(Number(id) as ConversationId, BG);
		if (conversation === undefined) return;
		const watch = await conversation.watch(BG, WINDOW);
		const read = (view: typeof watch.value) => ({
			page: projectView(view),
			agent: (view.docs["pi.agent"] ?? {}) as AgentChoice,
		});
		const open: Open = { conversation, watch, ...read(watch.value) };
		this.#open.set(id, open);
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			Object.assign(open, read(call.value));
			this.#publish(id);
		});
	}

	#publish(id?: string): void {
		if (id !== undefined) this.#changed.add(id);
		this.#timer ??= setTimeout(() => {
			this.#timer = undefined;
			const changed = new Set(this.#changed);
			this.#changed.clear();
			for (const listener of this.#listeners) listener(changed);
			this.#alert();
		}, PUBLISH_MS);
	}

	/** Something the owner should hear about, or undefined. The same news gives the same text. */
	#news(row: ChatRow): string | undefined {
		const waiting = this.#approvals(row.id).at(-1);
		if (waiting !== undefined) return `approval ${waiting.id}`;
		if (row.status === "working") return undefined;
		if (row.status === "error") return `error ${row.lastId}`;
		return row.unread ? `message ${this.#open.get(row.id)?.page.unreadId}` : undefined;
	}

	#alert(): void {
		const rows = this.rows();
		const unread = rows.filter((row) => row.unread).length;
		for (const row of rows) {
			const news = this.#news(row);
			if (news === undefined || this.#told.get(row.id) === news) continue;
			this.#told.set(row.id, news);
			if ((this.#viewing.get(row.id) ?? 0) > 0) continue;
			this.#tell({ title: row.title, body: bodyOf(row), chatId: row.id, unread });
		}
	}

	#tell(alert: Alert): void {
		this.onAlert(alert);
		for (const listener of this.#alertListeners) listener(alert);
	}

	/** A window shows this chat until the returned function is called. */
	view(id: string): () => void {
		const add = (by: number) => this.#viewing.set(id, (this.#viewing.get(id) ?? 0) + by);
		add(1);
		return () => void add(-1);
	}

	#approvals(id: string): Approval[] {
		return this.#agent.approvals.list(id, this.#calls, this.#agent.now());
	}

	async decide(id: string, approval: string, allow: boolean): Promise<void> {
		this.#get(id);
		if (!(await this.#agent.approvals.decide(this.#agent.harness, id, approval, allow)))
			throw new BadRequest("That question is no longer open.");
	}

	rows(): ChatRow[] {
		return [...this.#open].flatMap(([id, open]) => this.#row(id, open)).sort((a, b) => b.sortTs - a.sortTs);
	}

	#row(id: string, { page, agent }: Open): ChatRow[] {
		const chat = this.#chats[id];
		if (chat === undefined) return [];
		const last = page.messages.findLast((message) => message.text !== "" || message.ask !== undefined);
		const approvals = this.#approvals(id);
		const waiting = approvals.at(-1);
		const said = last === undefined ? null : { role: last.role, text: (last.ask?.question ?? last.text).slice(0, 200) };
		return [
			{
				id,
				title: chat.title,
				kind: chat.kind,
				status: waiting === undefined ? page.status : "blocked",
				unread: page.unreadId > chat.readId && page.status !== "working",
				lastId: page.lastId,
				sortTs: page.messages.findLast((message) => message.timestamp !== undefined)?.timestamp ?? chat.createdAt,
				preview: waiting === undefined ? said : { role: "assistant", text: `Asks permission for ${waiting.title}` },
				model: agent.model === undefined ? null : `${agent.model.provider}/${agent.model.modelId}`,
				thinking: agent.thinkingLevel ?? null,
				routine: shown(this.#routines[id]),
				approvals,
				ask: openAsk(page),
			},
		];
	}

	/** Chats and stopped routines that can come back, newest first. */
	archived(): ArchivedRow[] {
		return Object.entries(this.#chats)
			.filter(([, chat]) => chat.archived)
			.sort(([, a], [, b]) => (b.archivedAt ?? b.createdAt) - (a.archivedAt ?? a.createdAt))
			.slice(0, ARCHIVED_SHOWN)
			.map(([id, { title, stopped }]) => ({
				id,
				title,
				kind: stopped === undefined ? "chat" : "routine",
				when: stopped === undefined ? null : describeSchedule(stopped),
			}));
	}

	page(id: string): FullPage {
		return { ...this.#get(id).page, approvals: this.#approvals(id) };
	}

	#get(id: string): Open {
		const open = this.#open.get(id);
		if (open === undefined) throw new BadRequest("That chat does not exist.");
		return open;
	}

	models() {
		const { models, defaults, account } = this.#agent;
		return models.getModels().map((model) => ({
			id: `${model.provider}/${model.id}`,
			account: (model.provider === defaults.model.provider ? account : undefined) ?? model.provider,
			name: model.name,
			thinking: model.reasoning ? getSupportedThinkingLevels(model) : ["off"],
		}));
	}

	async create(title: string): Promise<string> {
		const { harness, defaults, now } = this.#agent;
		const named = title !== "";
		const id = await harness.commit(
			(tx) => addChat(tx, defaults, { title: named ? title : NEW_CHAT, named, kind: "chat", createdAt: now() }),
			BG,
		);
		await this.#sync();
		return String(id);
	}

	async send(id: string, text: string, requestId: string): Promise<void> {
		const { conversation } = this.#get(id);
		await this.#agent.harness.commit((tx) => this.#agent.approvals.refuseAll(tx, id), BG);
		await conversation.submit({ type: "input", content: text, requestId, whenBusy: "steer" }, BG);
		if (this.#chats[id]?.named) return;
		await this.#edit(id, (chat) => {
			if (!chat.named) Object.assign(chat, { title: titleFrom(text), named: true });
		});
	}

	#edit(id: string, change: (chat: Chat) => void): Promise<void> {
		return this.#agent.harness.commit(async (tx) => {
			const chat = (await tx.doc(Chats)).items[id];
			if (chat !== undefined) change(chat);
		}, BG);
	}

	rename(id: string, title: string): Promise<void> {
		this.#get(id);
		return this.#edit(id, (chat) => void Object.assign(chat, { title, named: true }));
	}

	async read(id: string, entry: number): Promise<void> {
		this.#get(id);
		if (entry <= (this.#chats[id]?.readId ?? 0)) return;
		await this.#edit(id, (chat) => {
			chat.readId = Math.max(chat.readId, entry);
		});
	}

	async configure(id: string, change: { model?: string; thinking?: string }): Promise<void> {
		const { conversation, agent } = this.#get(id);
		const wanted = change.model ?? `${agent.model?.provider}/${agent.model?.modelId}`;
		const model = this.#agent.models.getModels().find((each) => `${each.provider}/${each.id}` === wanted);
		if (model === undefined) throw new BadRequest("That model is not available.");
		const asked = (change.thinking ?? agent.thinkingLevel ?? "off") as ModelThinkingLevel;
		const thinkingLevel = clampThinkingLevel(model, asked);
		await conversation.configure({ model: { provider: model.provider, modelId: model.id }, thinkingLevel }, BG);
	}

	async stopRun(id: string): Promise<void> {
		await this.#get(id).conversation.abort(BG);
	}

	async retry(id: string): Promise<void> {
		await this.#get(id).conversation.submit({ type: "continue" }, BG);
	}

	async compact(id: string): Promise<void> {
		await this.#get(id).conversation.compact(undefined, BG);
	}

	/** Take a chat off the list and stop its routine. Both are kept, and `restore` brings them back. */
	async archive(id: string): Promise<void> {
		const { conversation } = this.#get(id);
		await this.#agent.harness.commit((tx) => archiveChat(tx, id, this.#agent.now()), BG);
		await conversation.abort(BG, { background: true });
		await this.#sync();
	}

	async restore(id: string): Promise<void> {
		await this.#agent.harness.commit((tx) => restoreChat(tx, id, this.#agent), BG);
		await this.#sync();
	}

	/** What a schedule in plain words comes to, for the owner to check before saving it. */
	async understand(text: string): Promise<{ cron?: string; at?: string; when: string; next: number }> {
		const { models, defaults, now, tz } = this.#agent;
		const { provider, modelId } = defaults.model;
		const model = models.getModel(provider, modelId);
		if (model === undefined) throw new BadRequest("The model is not available.");
		const found = await readSchedule(models, model, text, formatLocal(now(), tz)).catch((error: unknown) => {
			throw badRequest(error);
		});
		const { cron, next } = checked(() => scheduleOf(found, tz, now()));
		return { ...found, when: describeSchedule({ cron, next, tz }), next };
	}

	async editRoutine(id: string, change: RoutineEdit): Promise<void> {
		this.#get(id);
		await this.#agent.harness.commit((tx) => editRoutine(tx, id, change, this.#agent), BG);
	}

	async routine(id: string, action: string): Promise<void> {
		this.#get(id);
		const { harness, routineTask, now } = this.#agent;
		await harness.commit(async (tx) => {
			const routine = (await tx.doc(Routines)).items[id];
			if (routine === undefined) throw new BadRequest("That routine does not exist.");
			if (action === "pause" || action === "resume") routine.paused = action === "pause";
			else if (action === "run")
				await startRoutine(tx, routineTask, Number(id) as ConversationId, {
					rev: routine.rev,
					due: now(),
					manual: true,
				});
			else throw new BadRequest("Unknown action.");
		}, BG);
	}
}

/** The question the last turn ended with, while it has no answer. */
const openAsk = ({ status, messages }: Page): Ask | null =>
	status === "blocked" ? (messages.at(-1)?.ask ?? null) : null;

const shown = (routine: Routine | undefined): ChatRow["routine"] =>
	routine === undefined ? null : { ...routine, when: describeSchedule(routine) };

const bodyOf = ({ status, preview }: ChatRow): string =>
	plain(status === "error" ? "The assistant stopped with an error." : (preview?.text ?? "New message"));

/** Text for a notification, which shows no Markdown. */
function plain(text: string): string {
	return text
		.replace(/^\s*(#{1,6}|[-*>])\s+/gm, "")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/\*\*|__|`/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function titleFrom(text: string): string {
	const line = text.trim().split("\n", 1)[0] ?? "";
	return line.length <= 48 ? line : `${line.slice(0, 47).trimEnd()}…`;
}

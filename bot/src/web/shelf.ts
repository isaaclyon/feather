import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { errorSummary } from "../runtime/log.ts";
import { type Chat, Chats, type Routine, Routines } from "./docs.ts";
import { nextRun, type RoutineTask, startRoutine } from "./routine-task.ts";
import { scheduleOf } from "./routine-tool.ts";

/** Taking chats and routines off the list, bringing them back, and the owner's changes to a routine. */
export type ShelfDeps = { readonly routineTask: RoutineTask; readonly now: () => number; readonly tz: string };
export type RoutineEdit = { title?: string; prompt?: string; command?: string; cron?: string; at?: string };

/** Something the owner asked for that can't be done, with the reason to show them. */
export class BadRequest extends Error {}

export const badRequest = (error: unknown): BadRequest =>
	new BadRequest(error instanceof Error ? error.message : errorSummary(error));

export function checked<T>(read: () => T): T {
	try {
		return read();
	} catch (error) {
		throw badRequest(error);
	}
}

/** The assistant finds routines by name, so two can't share one. */
function freeName(items: Record<string, Routine>, id: string, name: string): void {
	const same = name.toLowerCase();
	if (Object.entries(items).some(([other, routine]) => other !== id && routine.name.toLowerCase() === same))
		throw new BadRequest(`There is another routine named ${name}. Rename one of them first.`);
}

/** Records in a transaction are proxies, which structuredClone refuses. */
const copy = (routine: Routine): Routine => JSON.parse(JSON.stringify(routine)) as Routine;

/** Its sleeping task finds no routine when it wakes, and ends. */
export async function archiveChat(tx: Tx, id: string, now: number): Promise<void> {
	const { items } = await tx.doc(Routines);
	const chat = (await tx.doc(Chats)).items[id];
	if (chat === undefined) return;
	Object.assign(chat, { archived: true, archivedAt: now });
	const routine = items[id];
	if (routine !== undefined) chat.stopped = copy(routine);
	delete items[id];
}

/** The routine as it starts again. A time that passed while it was stopped is not made up. */
function awake(stopped: Routine, now: number): Routine {
	const { next: planned, ...routine } = copy(stopped);
	const next = routine.cron === undefined ? planned : nextRun(routine, now);
	return { ...routine, rev: routine.rev + 1, ...(next !== undefined && next > now ? { next } : {}) };
}

async function start(tx: Tx, { routineTask }: ShelfDeps, id: string, { rev, next }: Routine): Promise<void> {
	if (next !== undefined) await startRoutine(tx, routineTask, Number(id) as ConversationId, { rev, due: next });
}

export async function restoreChat(tx: Tx, id: string, deps: ShelfDeps): Promise<void> {
	const chat = (await tx.doc(Chats)).items[id];
	if (!chat?.archived) throw new BadRequest("That chat is not archived.");
	const routine = chat.stopped === undefined ? undefined : awake(chat.stopped, deps.now());
	delete chat.archived;
	delete chat.archivedAt;
	delete chat.stopped;
	chat.kind = routine === undefined ? "chat" : "routine";
	if (routine === undefined) return;
	const { items } = await tx.doc(Routines);
	freeName(items, id, routine.name);
	items[id] = routine;
	await start(tx, deps, id, routine);
}

function renameBoth(items: Record<string, Routine>, id: string, routine: Routine, chat: Chat, title: string): void {
	freeName(items, id, title);
	routine.name = title;
	Object.assign(chat, { title, named: true });
}

export async function editRoutine(tx: Tx, id: string, change: RoutineEdit, deps: ShelfDeps): Promise<void> {
	const { title, prompt, command, cron, at } = change;
	const { items } = await tx.doc(Routines);
	const routine = items[id];
	const chat = (await tx.doc(Chats)).items[id];
	if (routine === undefined || chat === undefined) throw new BadRequest("That routine does not exist.");
	if (title !== undefined) renameBoth(items, id, routine, chat, title);
	if (prompt !== undefined) routine.prompt = prompt;
	if (command !== undefined) routine.command = command;
	if (cron === undefined && at === undefined) return;
	const schedule = checked(() => scheduleOf({ cron, at }, deps.tz, deps.now()));
	delete routine.cron;
	Object.assign(routine, schedule, { tz: deps.tz, rev: routine.rev + 1 });
	await start(tx, deps, id, routine);
}

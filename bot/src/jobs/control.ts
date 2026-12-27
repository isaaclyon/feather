import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, Harness, RegistrySnapshot, Tx } from "@earendil-works/pi-durable";
import { ChatInfo, ChatMap, chatKey } from "../channel/docs.ts";
import { admitIn } from "../channel/intake.ts";
import { BY_OWNER } from "../channel/quiet.ts";
import type { DeliverTask } from "../delivery/task.ts";
import { cancelReminderTask, type Reminder, Reminders } from "../plugins/reminders/task.ts";
import { formatLocal } from "../plugins/reminders/time.ts";
import { JOB_TASK, type Job, Jobs, type JobTask, stopJobTask } from "./task.ts";
import { nextTime, reopen } from "./watch.ts";

/** A job or a routine; `ref` is short and never reused, so an old button cannot reach a newer job of the same name. */
export type Scheduled =
	| { readonly kind: "job"; readonly ref: string; readonly name: string; readonly job: Job }
	| { readonly kind: "routine"; readonly ref: string; readonly name: string; readonly routine: Reminder };

export const pausedOf = (item: Scheduled): boolean =>
	(item.kind === "job" ? item.job.paused || item.job.watch?.ended !== undefined : item.routine.paused) === true;
export const nextOf = (item: Scheduled): number => (item.kind === "job" ? item.job.next : item.routine.next);

/** Everything scheduled in a conversation, the soonest first and what is paused last. */
export async function scheduled(harness: Harness, id: ConversationId): Promise<Scheduled[]> {
	const jobs = Object.entries((await harness.snapshot(Jobs, id, BG))?.items ?? {});
	const routines = Object.entries((await harness.snapshot(Reminders, id, BG))?.items ?? {});
	const items: Scheduled[] = [
		...jobs.map(([name, job]) => ({ kind: "job" as const, ref: `j${job.madeBy}`, name, job })),
		...routines.map(([ref, routine]) => ({ kind: "routine" as const, ref, name: ref, routine })),
	];
	return items.sort((a, b) => Number(pausedOf(a)) - Number(pausedOf(b)) || nextOf(a) - nextOf(b));
}

/** How many jobs and routines the chat has in its other topics. */
export async function elsewhere(harness: Harness, chatId: number, here: ConversationId): Promise<number> {
	let count = 0;
	for (const [key, id] of Object.entries((await harness.snapshot(ChatMap, BG))?.chats ?? {})) {
		const ofChat = key === chatKey(chatId) || key.startsWith(`${chatId}:`);
		if (ofChat && id !== here) count += (await scheduled(harness, id as ConversationId)).length;
	}
	return count;
}

/** The stored job or routine, while it is still the one meant. */
async function stored(tx: Tx, id: ConversationId, item: Scheduled): Promise<{ paused?: boolean } | undefined> {
	if (item.kind === "routine") return (await tx.doc(Reminders, id)).items[item.ref];
	const job = (await tx.doc(Jobs, id)).items[item.name];
	return job?.madeBy === item.job.madeBy ? job : undefined;
}

/** Whether it comes again; a routine set for one time cannot be paused. */
export const repeats = (item: Scheduled): boolean => item.kind === "job" || item.routine.every !== undefined;

/** "Keep watching" under an alert, or once its time was up; false when it is gone. */
export function keepWatching(harness: Harness, id: ConversationId, item: Scheduled, now: number): Promise<boolean> {
	return harness.commit(async (tx) => {
		const found = item.kind === "job" ? (await tx.doc(Jobs, id)).items[item.name] : undefined;
		if (found?.watch === undefined || `j${found.madeBy}` !== item.ref) return false;
		reopen(found.watch, now);
		// Its task wakes no later than this, and then waits for it.
		found.next = nextTime(found, now) ?? found.next;
		delete found.paused;
		return true;
	}, BG);
}

/** Pause or resume; false when it is gone or comes only once. */
export async function setPaused(
	harness: Harness,
	id: ConversationId,
	item: Scheduled,
	paused: boolean,
): Promise<boolean> {
	if (!repeats(item)) return false;
	return harness.commit(async (tx) => {
		const found = await stored(tx, id, item);
		if (found === undefined) return false;
		if (paused) found.paused = true;
		else delete found.paused;
		return true;
	}, BG);
}

export type Started = "started" | "busy" | "gone";

/** Run it now, beside its schedule. A job gets a task of its own; a routine wakes the agent. */
export function runNow(
	harness: Harness,
	registry: RegistrySnapshot,
	deliver: DeliverTask,
	id: ConversationId,
	item: Scheduled,
	key: string,
): Promise<Started> {
	return harness.commit(async (tx): Promise<Started> => {
		if (item.kind === "routine") {
			const routine = (await tx.doc(Reminders, id)).items[item.ref];
			if (routine === undefined) return "gone";
			const content = `[routine ${item.ref}, set ${formatLocal(routine.setAt, routine.tz)}, ${BY_OWNER}] ${routine.text}`;
			const chat = await tx.doc(ChatInfo, id);
			await admitIn(tx, id, deliver, { ...chat, whenBusy: "followUp", requestId: `run:${item.ref}:${key}`, content });
			return "started";
		}
		const job = (await tx.doc(Jobs, id)).items[item.name];
		if (job === undefined || job.madeBy !== item.job.madeBy) return "gone";
		if (job.busy !== undefined) return "busy";
		const task = await tx.createTask(
			registry.task(JOB_TASK) as unknown as JobTask,
			{ name: item.name, madeBy: job.madeBy, due: 0, manual: true },
			{ ownership: { kind: "conversation" }, background: true, conversationId: id },
		);
		job.busy = Number(task);
		return "started";
	}, BG);
}

/** Remove it and stop its task, with a run under way. The job's script stays in the workspace. */
export async function removeScheduled(harness: Harness, id: ConversationId, item: Scheduled): Promise<void> {
	if (item.kind === "routine") {
		await cancelReminderTask(harness, id, item.ref, BG);
		await harness.commit(async (tx) => {
			delete (await tx.doc(Reminders, id)).items[item.ref];
		}, BG);
		return;
	}
	await harness.commit(async (tx) => {
		const { items } = await tx.doc(Jobs, id);
		if (items[item.name]?.madeBy === item.job.madeBy) delete items[item.name];
	}, BG);
	await stopJobTask(harness, id, item.job.madeBy, BG);
}

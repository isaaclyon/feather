import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { haltDelivery } from "../../delivery/halt.ts";
import { DELIVER_TASK } from "../../delivery/task.ts";
import type { DeliverInput, DeliverState } from "../../delivery/types.ts";
import { isBadRequest, telegramErrorSummary } from "../../telegram/errors.ts";
import { ChatMap, Intake } from "../docs.ts";
import { recordKey } from "../intake.ts";
import { type ChannelRuntime, type MessageScope, reply } from "../scope.ts";
import { freshContext, newReply } from "./new.ts";

/** Telegram's limit for one call. */
const BATCH = 100;
/** How far back message ids are tried. */
const REACH = 2000;
/** Single messages Telegram may refuse before the rest counts as too old. */
const REFUSALS = 3;
/** How long an answer that is going out may take to finish its current message. */
const HALT_MS = 5000;

type Cleared = "all" | "limit" | "refused" | "failed";
export const CLEARED: Readonly<Record<Cleared, string>> = {
	all: "Chat cleared.",
	limit: "Recent messages cleared.",
	refused: "Some messages are still here: a bot can only delete those from the last 48 hours.",
	failed: "Telegram did not delete everything. Send /clear again in a moment.",
};
export const TOPICS_KEPT = "Messages are not deleted in a chat with topics: a bot cannot tell which topic they are in.";

/**
 * /clear: /new, and the chat's recent messages are deleted. The stored transcript stays. A notice is sent first and
 * everything before it goes, so also what the old run posted after the command: its last answer, its steps message.
 */
export async function runClear(scope: MessageScope): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const { rt, chatId, messageId } = scope;
	const fresh = newReply(await freshContext(scope));
	if (await hasTopics(scope)) return reply(scope, `${fresh}\n${TOPICS_KEPT}`);
	const { sent, known } = await stopDeliveries(scope);
	const notice = await sendNotice(rt, chatId);
	const end = Math.min(notice ?? messageId + 1, await nextMessage(scope));
	const back = await deleteBack(rt, chatId, end - 1);
	// Parts of the old answer that arrived after a message the user has sent since.
	const late = sent.filter((id) => id > end).slice(0, BATCH);
	const rest = late.length === 0 || (await deleteBatch(rt, chatId, late)) === "deleted";
	const text = `${CLEARED[known && rest ? back : "failed"]} ${fresh}`;
	if (notice === undefined) return reply({ rt, chatId }, text);
	await rt.port.editMessageText(chatId, notice, text, {}).catch((error: unknown) => {
		rt.log.warn("clear_notice_failed", { chat: chatId, ...telegramErrorSummary(error) });
	});
}

async function sendNotice(rt: ChannelRuntime, chatId: number): Promise<number | undefined> {
	try {
		return await rt.port.sendMessage(chatId, "Clearing…", { silent: true });
	} catch (error) {
		rt.log.warn("clear_notice_failed", { chat: chatId, ...telegramErrorSummary(error) });
		return undefined;
	}
}

/** Newest message ids by chat, noted as they arrive: `Intake` learns of a photo or voice message after its download. */
const arrived = new WeakMap<ChannelRuntime, Map<number, number[]>>();

export function noteArrival(rt: ChannelRuntime, chatId: number, messageId: number): void {
	const chats = arrived.get(rt) ?? new Map<number, number[]>();
	arrived.set(rt, chats.set(chatId, [...(chats.get(chatId) ?? []), messageId].slice(-BATCH)));
}

/** The first message the user sent after the command: it and its answer stay. */
async function nextMessage({ rt, conversation, chatId, messageId }: MessageScope): Promise<number> {
	const keys = (await rt.harness.snapshot(Intake, conversation.id, BG))?.keys ?? [];
	const prefix = `tg:${chatId}:`;
	const ids = keys.filter((key) => key.startsWith(prefix)).map((key) => Number(key.slice(prefix.length).split(":")[0]));
	return Math.min(
		...[...ids, ...(arrived.get(rt)?.get(chatId) ?? [])].filter((id) => id > messageId),
		Number.POSITIVE_INFINITY,
	);
}

/**
 * An answer from before the command may still be going out, one message after another: stop it, so the rest does not
 * land in the cleared chat. Returns the messages it sent and whether they are all known.
 */
async function stopDeliveries({ rt, conversation, messageId }: MessageScope) {
	const query = { conversationId: conversation.id, kind: DELIVER_TASK, order: "descending" as const };
	const page = await rt.harness.commit((tx) => tx.scanTasks(query, 100), BG);
	const before = page.items.filter((task) => {
		if (task.state.status === "terminal") return false;
		const asked = (task.input as DeliverInput).messageId;
		// Not the answer to a message sent after the command, nor a routine that has just started.
		return asked === undefined ? (task.state.checkpoint as DeliverState).phase === "send" : asked < messageId;
	});
	const stopped = await Promise.all(before.map((task) => stopDelivery(rt, task.id)));
	return {
		sent: stopped.flatMap((each) => each.sent),
		known: stopped.every((each) => each.known),
	};
}

/** Lets the message being sent arrive, so its id is known; a delivery that takes too long is cut off. */
async function stopDelivery(rt: ChannelRuntime, id: TaskId): Promise<{ sent: readonly number[]; known: boolean }> {
	const halt = haltDelivery(id);
	try {
		await Promise.race([rt.harness.waitForTask(id, BG), sleep(HALT_MS, undefined, { ref: false })]);
		const task = await rt.harness.getTask(id, BG);
		if (task !== undefined && task.state.status !== "terminal") {
			const state = task.state.checkpoint as DeliverState;
			await rt.harness.abortTask(id, BG);
			await rt.harness.waitForTask(id, BG);
			if (halt.sent() === undefined && state.phase === "send")
				return { sent: state.messageIds, known: state.inFlight === undefined };
		}
		return { sent: halt.sent() ?? [], known: true };
	} finally {
		halt.release();
	}
}

/** Topics share the chat's message ids, so deleting by id would reach into the others. */
async function hasTopics({ rt, chatId, threadId }: MessageScope): Promise<boolean> {
	if (threadId !== undefined) return true;
	const chats = (await rt.harness.snapshot(ChatMap, BG))?.chats ?? {};
	return Object.keys(chats).some((key) => key.startsWith(`${chatId}:`));
}

/**
 * Delete messages from `newest` back. A bot cannot list a chat, but ids count up and missing ones are skipped. One
 * message Telegram refuses can refuse its whole batch, so a refused batch is halved until the message is found.
 * `limit`: all that was tried is gone, but the chat may go back further.
 */
export async function deleteBack(
	rt: Pick<ChannelRuntime, "port" | "log">,
	chatId: number,
	newest: number,
): Promise<Cleared> {
	const last = Math.max(1, newest - REACH + 1);
	let next = newest;
	let size = BATCH;
	let refused = 0;
	while (next >= last && refused < REFUSALS) {
		const count = Math.min(size, next - last + 1);
		const ids = Array.from({ length: count }, (_, i) => next - i);
		const result = await deleteBatch(rt, chatId, ids);
		if (result === "failed") return "failed";
		if (result === "refused" && count > 1) {
			size = Math.floor(count / 2);
			continue;
		}
		next -= count;
		if (result === "refused") {
			refused += 1;
			size = BATCH;
		}
	}
	return outcome(refused, last);
}

function outcome(refused: number, last: number): Cleared {
	if (refused > 0) return "refused";
	return last > 1 ? "limit" : "all";
}

async function deleteBatch(rt: Pick<ChannelRuntime, "port" | "log">, chatId: number, ids: readonly number[]) {
	try {
		await rt.port.deleteMessages(chatId, ids);
		return "deleted";
	} catch (error) {
		if (isBadRequest(error)) return "refused";
		rt.log.warn("clear_failed", { chat: chatId, ...telegramErrorSummary(error) });
		return "failed";
	}
}

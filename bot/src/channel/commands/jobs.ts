import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Conversation, TaskId } from "@earendil-works/pi-durable";
import { truncate } from "../../format/escape.ts";
import {
	elsewhere,
	keepWatching,
	nextOf,
	pausedOf,
	removeScheduled,
	repeats,
	runNow,
	type Scheduled,
	scheduled,
	setPaused,
} from "../../jobs/control.ts";
import type { Job, Run } from "../../jobs/task.ts";
import { keepButton, type Watch } from "../../jobs/watch.ts";
import type { Every } from "../../plugins/reminders/time.ts";
import { formatLocal } from "../../plugins/reminders/time.ts";
import { errorSummary } from "../../runtime/log.ts";
import { TelegramApiError, telegramErrorSummary } from "../../telegram/errors.ts";
import { type ChatAddress, topic } from "../docs.ts";
import { recordKey } from "../intake.ts";
import { type Button, type Format, PLAIN, RICH, RICH_VIEW, render, type View } from "../menu.ts";
import { type ChannelRuntime, type MessageScope, reply } from "../scope.ts";

const PER_PAGE = 8;
const RUNS_SHOWN = 5;
/** How often a menu looks whether the run it shows has ended. */
const FOLLOW_MS = 500;
const LABEL_CHARS = 30;
const TITLE_CHARS = 60;
const VERBS = ["show", "run", "pause", "resume", "delete", "remove", "keep"] as const;
type Verb = (typeof VERBS)[number];
const TAP = /^tg-jobs:(list|show|run|pause|resume|delete|remove|keep):(\w+)$/;
const TYPED = /^(?:(run|pause|resume|delete|keep)\s+)?(\S+)$/;

type Place = { readonly rt: ChannelRuntime; readonly conversation: Conversation; readonly chatId: number };
type MessageAddress = ChatAddress & { readonly messageId: number };

const oneLine = (text: string, max: number): string => truncate(text.replace(/\s+/g, " ").trim(), max);
const titleOf = (item: Scheduled): string =>
	item.kind === "job" ? item.name : oneLine(item.routine.text, TITLE_CHARS);
const zoneOf = (item: Scheduled): string => (item.kind === "job" ? item.job.tz : item.routine.tz);
const busyOf = (item: Scheduled): boolean => item.kind === "job" && item.job.busy !== undefined;

function watchMark(job: Job, watch: Watch): string {
	if (watch.ended !== undefined) return watch.ended.why === "found" ? "🎯" : "⌛";
	if (job.paused) return "⏸";
	return watch.misses > 0 ? "⚠️" : "👀";
}

function mark(item: Scheduled): string {
	if (busyOf(item)) return "⏳";
	if (item.kind === "job" && item.job.watch !== undefined) return watchMark(item.job, item.job.watch);
	if (pausedOf(item)) return "⏸";
	if (item.kind === "routine") return "🔁";
	const last = item.job.runs.at(-1);
	return last === undefined ? "🆕" : last.ok ? "✅" : "⚠️";
}

function when(item: Scheduled): string {
	if (busyOf(item)) return "running now";
	const ended = item.kind === "job" ? item.job.watch?.ended : undefined;
	if (ended !== undefined) return ended.why === "found" ? "found, no longer watching" : "ended";
	return pausedOf(item) ? "paused" : `next ${formatLocal(nextOf(item), zoneOf(item))}`;
}

function listView(items: readonly Scheduled[], others: number, wanted: number, f: Format, note?: string): View {
	const pages = Math.max(1, Math.ceil(items.length / PER_PAGE));
	const page = Math.min(Math.max(0, wanted), pages - 1);
	const shown = items.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
	const head = items.length === 0 ? "Nothing is scheduled here." : `${f.bold("Jobs and routines")}`;
	const text = [
		...(note === undefined ? [] : [note]),
		pages > 1 ? `${head} (${page + 1} of ${pages})` : head,
		...(shown.length === 0
			? []
			: [shown.map((item) => `- ${mark(item)} ${f.bold(titleOf(item))}: ${when(item)}`).join("\n")]),
		...(others === 0 ? [] : [`${others} more in other topics of this chat. Send /jobs there to see them.`]),
	].join("\n\n");
	const rows: Button[][] = shown.map((item) => [
		{
			label: `${mark(item)} ${oneLine(titleOf(item), LABEL_CHARS)}`,
			data: `tg-jobs:show:${item.ref}`,
			typed: `/jobs ${item.name}`,
		},
	]);
	const turn = (label: string, to: number): Button => ({
		label,
		data: `tg-jobs:list:${to}`,
		typed: `/jobs page ${to + 1}`,
	});
	const turns = [
		...(page > 0 ? [turn("‹ Earlier", page - 1)] : []),
		...(page < pages - 1 ? [turn("Later ›", page + 1)] : []),
	];
	return { text, rows: turns.length === 0 ? rows : [...rows, turns] };
}

const everyText = (every: Every | undefined): string =>
	every === undefined ? "once" : typeof every === "number" ? `every ${every} minutes` : every;

const runLine = (run: Run, tz: string): string => `- ${run.ok ? "✅" : "⚠️"} ${formatLocal(run.at, tz)}: `;

function watchLines(job: Job, watch: Watch, f: Format): string[] {
	const { last, misses } = watch;
	return [
		`Looking for: ${f.text(watch.what)}`,
		...(last === undefined ? [] : [`Last read ${formatLocal(last.at, job.tz)}: ${f.text(last.now)}`]),
		...(misses === 0 ? [] : [`⚠️ It could not read the page the last ${misses === 1 ? "time" : `${misses} times`}.`]),
		`Schedule: ${f.text(job.cron)}, until ${formatLocal(watch.until, job.tz)}.`,
		f.link(watch.link),
	];
}

function jobLines(job: Job, f: Format): string[] {
	const goes = job.notify === "owner" ? "straight to you" : "to the assistant";
	const last = job.runs.at(-1);
	if (job.watch !== undefined) return watchLines(job, job.watch, f);
	return [
		`Schedule: ${f.text(job.cron)}${job.once ? ", until it first prints something" : ""}. What it prints goes ${goes}.`,
		f.block(job.command),
		...(last === undefined ? ["It has not run yet."] : ["Last runs, the newest first:"]),
		...(last === undefined
			? []
			: [
					job.runs
						.slice(-RUNS_SHOWN)
						.reverse()
						.map((run) => `${runLine(run, job.tz)}${f.text(run.status)}${run.output === "" ? ", printed nothing" : ""}`)
						.join("\n"),
				]),
		...(last === undefined || last.output === "" ? [] : ["The last one printed:", f.block(last.output)]),
	];
}

function itemView(item: Scheduled, f: Format, note?: string): View {
	const button = (label: string, verb: Verb, style?: string): Button => ({
		label,
		data: `tg-jobs:${verb}:${item.ref}`,
		typed: `/jobs ${verb} ${item.name}`,
		...(style === undefined ? {} : { style }),
	});
	const details =
		item.kind === "job"
			? jobLines(item.job, f)
			: [`Repeats: ${everyText(item.routine.every)}. The assistant does this itself:`, f.block(item.routine.text)];
	const paused = pausedOf(item);
	const over = item.kind === "job" && item.job.watch?.ended !== undefined;
	return {
		text: [
			...(note === undefined ? [] : [note]),
			`${mark(item)} ${f.bold(titleOf(item))}: ${when(item)}`,
			...details,
		].join("\n\n"),
		rows: [
			[
				busyOf(item) ? button("🔄 Refresh", "show") : button("▶️ Run now", "run"),
				...(over
					? [keepButton(item.ref, item.name)]
					: repeats(item)
						? [paused ? button("Resume", "resume") : button("⏸ Pause", "pause")]
						: []),
			],
			[button("Delete", "delete"), { label: "‹ All", data: "tg-jobs:list:0", typed: "/jobs" }],
		],
	};
}

function confirmView(item: Scheduled, f: Format): View {
	const kept = item.kind === "job" ? " Its script stays in the workspace." : "";
	return {
		text: `Delete ${f.bold(titleOf(item))}?${kept}`,
		rows: [
			[
				{ label: "Yes, delete", data: `tg-jobs:remove:${item.ref}`, typed: "", style: "danger" },
				{ label: "Keep", data: `tg-jobs:show:${item.ref}`, typed: "" },
			],
		],
	};
}

/** What to show; `item` is the job or routine it is about, as it was when drawn. */
type Screen = { readonly draw: (f: Format) => View; readonly item?: Scheduled };

async function list({ rt, conversation, chatId }: Place, page = 0, note?: string): Promise<Screen> {
	const items = await scheduled(rt.harness, conversation.id);
	const others = await elsewhere(rt.harness, chatId, conversation.id);
	return { draw: (f) => listView(items, others, page, f, note) };
}

async function find(place: Place, wanted: string): Promise<Scheduled | undefined> {
	const items = await scheduled(place.rt.harness, place.conversation.id);
	return items.find((item) => item.ref === wanted) ?? items.find((item) => item.name === wanted);
}

const REFUSED = { busy: "It is already running.", gone: "That one is no longer there." };

async function show(place: Place, ref: string, note?: string): Promise<Screen> {
	const item = await find(place, ref);
	if (item === undefined) return list(place, 0, REFUSED.gone);
	return { draw: (f) => itemView(item, f, note), item };
}

async function change(place: Place, verb: "pause" | "resume" | "keep", item: Scheduled): Promise<Screen> {
	const { rt, conversation } = place;
	if (verb === "keep") {
		const kept = await keepWatching(rt.harness, conversation.id, item, rt.now().getTime());
		return show(place, item.ref, kept ? "Watching again. I'll tell you when it changes." : "That is not a watch.");
	}
	const done = await setPaused(rt.harness, conversation.id, item, verb === "pause");
	return show(place, item.ref, done ? undefined : "A routine that comes once cannot be paused.");
}

/** Do what was tapped or typed and say what to show. */
async function act(place: Place, verb: Verb, item: Scheduled, key: string): Promise<Screen> {
	const { rt, conversation } = place;
	const id = conversation.id;
	if (verb !== "show" && verb !== "delete") rt.log.info("jobs_command", { verb, ref: item.ref, conversation: id });
	switch (verb) {
		case "run": {
			const result = await runNow(rt.harness, rt.registry(), rt.deliver, id, item, key);
			if (result !== "started") return show(place, item.ref, REFUSED[result]);
			const note = item.kind === "routine" ? "Started: the assistant answers in this chat." : undefined;
			return show(place, item.ref, note);
		}
		case "pause":
		case "resume":
		case "keep":
			return change(place, verb, item);
		case "delete":
			return { draw: (f) => confirmView(item, f) };
		case "remove":
			await removeScheduled(rt.harness, id, item);
			return list(place, 0, "Deleted.");
		default:
			return show(place, item.ref);
	}
}

/** The run each menu message follows, until the owner moves on to something else there. In memory only. */
const showing = new WeakMap<ChannelRuntime, Map<string, object>>();

function screens(rt: ChannelRuntime): Map<string, object> {
	const known = showing.get(rt) ?? new Map<string, object>();
	showing.set(rt, known);
	return known;
}

async function edit(rt: ChannelRuntime, address: MessageAddress, { draw }: Screen): Promise<void> {
	const text = render(draw(rt.rich ? RICH : PLAIN), rt.rich);
	await rt.port
		.editMessageText(address.chatId, address.messageId, text, rt.rich ? RICH_VIEW : {})
		.catch((error: unknown) => {
			rt.log.warn("jobs_menu_edit_failed", { chat: address.chatId, ...telegramErrorSummary(error) });
		});
}

/** After a run that left no job behind: did it end by itself, or was the job removed meanwhile? */
async function ended({ rt }: Place, job: Job, task: number): Promise<string> {
	const { state } = await rt.harness.waitForTask(task as TaskId, BG);
	const done = job.once && state.outcome.status === "completed";
	return done ? "It ran and found what it was for, so it is done and gone." : "It was removed while it ran.";
}

/** Wait for a run to end; false when the menu stopped showing it first. */
async function runOver(place: Place, ref: string, busy: number, current: () => boolean): Promise<boolean> {
	while (current()) {
		const item = await find(place, ref);
		if (item?.kind !== "job" || item.job.busy !== busy) return true;
		await new Promise((resolve) => setTimeout(resolve, FOLLOW_MS).unref());
	}
	return false;
}

/**
 * A menu that shows a running job shows the result once that run ends, whoever started it, unless the owner moved on.
 * Not tracked: a shutdown must not wait for a script. After a restart, the Refresh button does it.
 */
function follow(place: Place, address: MessageAddress, { item }: Screen): void {
	if (item?.kind !== "job" || item.job.busy === undefined) return;
	const { rt } = place;
	const { ref, job } = item;
	const { busy } = item.job;
	const key = `${address.chatId}:${address.messageId}`;
	const token = {};
	screens(rt).set(key, token);
	const current = () => screens(rt).get(key) === token;
	const finished = async () => {
		if (!(await runOver(place, ref, busy, current))) return;
		const left = await find(place, ref);
		const next = left === undefined ? await list(place, 0, await ended(place, job, busy)) : await show(place, ref);
		if (!current()) return;
		screens(rt).delete(key);
		await edit(rt, address, next);
		follow(place, address, next);
	};
	void finished().catch((error: unknown) => {
		rt.log.debug("jobs_follow_ended", { chat: address.chatId, error: errorSummary(error) });
	});
}

/** With buttons; when Telegram refuses the rich message, as commands to type. */
async function send(scope: MessageScope, { draw }: Screen): Promise<number | undefined> {
	const { rt, chatId } = scope;
	if (rt.rich) {
		try {
			const options = { ...topic(scope.threadId), replyTo: scope.messageId, ...RICH_VIEW };
			return await rt.port.sendMessage(chatId, render(draw(RICH), true), options);
		} catch (error) {
			rt.log.warn("jobs_menu_failed", { chat: chatId, ...telegramErrorSummary(error) });
			if (!(error instanceof TelegramApiError)) return undefined;
		}
	}
	await reply(scope, render(draw(PLAIN), false));
	return undefined;
}

/** /jobs: what is scheduled here. /jobs <name>, /jobs run|pause|resume|delete <name>: one of them, without a tap. */
export async function runJobs(scope: MessageScope, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const wanted = args.trim();
	const page = /^page (\d{1,3})$/.exec(wanted)?.[1];
	if (wanted === "" || page !== undefined) {
		await send(scope, await list(scope, Number(page ?? 1) - 1));
		return;
	}
	const [, verb = "show", name = ""] = TYPED.exec(wanted) ?? [];
	const item = name === "" ? undefined : await find(scope, name);
	if (item === undefined) return reply(scope, `There is no job or routine "${truncate(wanted, 60)}". Send /jobs.`);
	// Typing the whole command is the confirmation; there is no button to press where messages are plain.
	const screen = await act(scope, verb === "delete" ? "remove" : (verb as Verb), item, scope.key);
	const messageId = await send(scope, screen);
	if (messageId !== undefined) follow(scope, { ...scope, messageId }, screen);
}

/** A button of the menu, or false when the tap is something else. A redelivered tap does nothing twice. */
export async function jobsTap(
	rt: ChannelRuntime,
	data: string,
	address: MessageAddress,
	queryId: string,
): Promise<boolean> {
	const [, verb, ref = ""] = TAP.exec(data) ?? [];
	if (verb === undefined) return false;
	const conversation = await rt.directory.get(address.chatId, BG, address.threadId);
	const key = `tg:${address.chatId}:cq:${queryId}`;
	if (!(await recordKey(conversation, key, BG))) return true;
	const place = { rt, conversation, chatId: address.chatId };
	screens(rt).delete(`${address.chatId}:${address.messageId}`);
	if (verb === "list") {
		await edit(rt, address, await list(place, Number(ref) || 0));
		return true;
	}
	const item = await find(place, ref);
	if (item === undefined) {
		await edit(rt, address, await list(place, 0, REFUSED.gone));
		return true;
	}
	const screen = await act(place, verb as Verb, item, key);
	await edit(rt, address, screen);
	follow(place, address, screen);
	return true;
}

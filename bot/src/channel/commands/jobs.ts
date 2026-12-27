import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Conversation, TaskId } from "@earendil-works/pi-durable";
import { escapeAttribute, escapeHtml, truncate } from "../../format/escape.ts";
import {
	elsewhere,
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
import type { Every } from "../../plugins/reminders/time.ts";
import { formatLocal } from "../../plugins/reminders/time.ts";
import { TelegramApiError, telegramErrorSummary } from "../../telegram/errors.ts";
import { type ChatAddress, topic } from "../docs.ts";
import { recordKey } from "../intake.ts";
import { type ChannelRuntime, type MessageScope, reply } from "../scope.ts";

const PER_PAGE = 8;
const RUNS_SHOWN = 5;
const LABEL_CHARS = 30;
const TITLE_CHARS = 60;
const VERBS = ["show", "run", "pause", "resume", "delete", "remove"] as const;
type Verb = (typeof VERBS)[number];
const TAP = /^tg-jobs:(list|show|run|pause|resume|delete|remove):(\w+)$/;
const TYPED = /^(?:(run|pause|resume|delete)\s+)?(\S+)$/;

/** How a view writes text it did not make up: escaped in rich messages, as it is in plain ones. */
type Format = { text(value: string): string; bold(value: string): string; block(value: string): string };
type Button = { readonly label: string; readonly data: string; readonly typed: string; readonly style?: string };
type View = { readonly text: string; readonly rows: readonly (readonly Button[])[] };
type Place = { readonly rt: ChannelRuntime; readonly conversation: Conversation; readonly chatId: number };
type MessageAddress = ChatAddress & { readonly messageId: number };

const escapeText = (value: string): string => escapeHtml(value).replace(/[\\`*_[\]|~$]/g, "\\$&");
const RICH: Format = {
	text: escapeText,
	bold: (value) => `<b>${escapeText(value)}</b>`,
	block: (value) => {
		const longest = Math.max(2, ...[...value.matchAll(/`+/g)].map(([ticks]) => ticks.length));
		const fence = "`".repeat(longest + 1);
		return `${fence}\n${value}\n${fence}`;
	},
};
const PLAIN: Format = { text: (value) => value, bold: (value) => value, block: (value) => value };

const oneLine = (text: string, max: number): string => truncate(text.replace(/\s+/g, " ").trim(), max);
const titleOf = (item: Scheduled): string =>
	item.kind === "job" ? item.name : oneLine(item.routine.text, TITLE_CHARS);
const zoneOf = (item: Scheduled): string => (item.kind === "job" ? item.job.tz : item.routine.tz);
const busyOf = (item: Scheduled): boolean => item.kind === "job" && item.job.busy !== undefined;

function mark(item: Scheduled): string {
	if (busyOf(item)) return "⏳";
	if (pausedOf(item)) return "⏸";
	if (item.kind === "routine") return "🔁";
	const last = item.job.runs.at(-1);
	return last === undefined ? "🆕" : last.ok ? "✅" : "⚠️";
}

function when(item: Scheduled): string {
	if (busyOf(item)) return "running now";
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

function jobLines(job: Job, f: Format): string[] {
	const goes = job.notify === "owner" ? "straight to you" : "to the assistant";
	const last = job.runs.at(-1);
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
	return {
		text: [
			...(note === undefined ? [] : [note]),
			`${mark(item)} ${f.bold(titleOf(item))}: ${when(item)}`,
			...details,
		].join("\n\n"),
		rows: [
			[
				...(busyOf(item) ? [] : [button("▶️ Run now", "run")]),
				...(repeats(item) ? [paused ? button("Resume", "resume") : button("⏸ Pause", "pause")] : []),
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

function render(view: View, rich: boolean): string {
	const rows = view.rows.filter((row) => row.length > 0);
	if (!rich) return [view.text, rows.flatMap((row) => row.map((each) => each.typed)).join("\n")].join("\n\n").trim();
	const tag = ({ label, data, style }: Button) =>
		`<tg-button type="callback_data" data="${escapeAttribute(data)}"${style === undefined ? "" : ` style="${style}"`}>${escapeHtml(label)}</tg-button>`;
	return [view.text, ...rows.map((row) => `<tg-button-row>${row.map(tag).join("")}</tg-button-row>`)].join("\n\n");
}

type Draw = (f: Format) => View;

async function list({ rt, conversation, chatId }: Place, page = 0, note?: string): Promise<Draw> {
	const items = await scheduled(rt.harness, conversation.id);
	const others = await elsewhere(rt.harness, chatId, conversation.id);
	return (f) => listView(items, others, page, f, note);
}

async function find(place: Place, wanted: string): Promise<Scheduled | undefined> {
	const items = await scheduled(place.rt.harness, place.conversation.id);
	return items.find((item) => item.ref === wanted) ?? items.find((item) => item.name === wanted);
}

async function show(place: Place, ref: string, note?: string): Promise<Draw> {
	const item = await find(place, ref);
	if (item === undefined) return list(place, 0, note ?? "That one is no longer there.");
	return (f) => itemView(item, f, note);
}

const REFUSED = { busy: "It is already running.", gone: "That one is no longer there." };

/** Do what was tapped or typed and say what to show; `task` is a run to wait for. */
async function act(place: Place, verb: Verb, item: Scheduled, key: string): Promise<{ draw: Draw; task?: TaskId }> {
	const { rt, conversation } = place;
	const id = conversation.id;
	if (verb !== "show" && verb !== "delete") rt.log.info("jobs_command", { verb, ref: item.ref, conversation: id });
	switch (verb) {
		case "run": {
			const started = await runNow(rt.harness, rt.registry(), rt.deliver, id, item, key);
			if (started.result !== "started") return { draw: await show(place, item.ref, REFUSED[started.result]) };
			if (started.task !== undefined) return { draw: await show(place, item.ref), task: started.task };
			return { draw: await show(place, item.ref, "Started: the assistant answers in this chat.") };
		}
		case "pause":
		case "resume": {
			const done = await setPaused(rt.harness, id, item, verb === "pause");
			return { draw: await show(place, item.ref, done ? undefined : "A routine that comes once cannot be paused.") };
		}
		case "delete":
			return { draw: (f) => confirmView(item, f) };
		case "remove":
			await removeScheduled(rt.harness, id, item);
			return { draw: await list(place, 0, "Deleted.") };
		default:
			return { draw: await show(place, item.ref) };
	}
}

/** What each menu message shows, so a finished run does not replace what the owner moved on to. In memory only. */
const showing = new WeakMap<ChannelRuntime, Map<string, string>>();

function screens(rt: ChannelRuntime): Map<string, string> {
	const known = showing.get(rt) ?? new Map<string, string>();
	showing.set(rt, known);
	return known;
}

async function edit(rt: ChannelRuntime, address: MessageAddress, draw: Draw): Promise<void> {
	const text = render(draw(rt.rich ? RICH : PLAIN), rt.rich);
	await rt.port
		.editMessageText(address.chatId, address.messageId, text, rt.rich ? { rich: true } : {})
		.catch((error: unknown) => {
			rt.log.warn("jobs_menu_edit_failed", { chat: address.chatId, ...telegramErrorSummary(error) });
		});
}

/** Show the result once the run ends. Not tracked: a shutdown must not wait for a script. */
function follow(place: Place, address: MessageAddress, ref: string, task: TaskId): void {
	const { rt } = place;
	const screen = `${address.chatId}:${address.messageId}`;
	const token = `run:${ref}:${task}`;
	screens(rt).set(screen, token);
	const finished = async () => {
		await rt.harness.waitForTask(task, BG);
		if (screens(rt).get(screen) !== token) return;
		screens(rt).delete(screen);
		const left = await find(place, ref);
		await edit(
			rt,
			address,
			left ? (f) => itemView(left, f) : await list(place, 0, "It ran. Its work is done, so it is gone."),
		);
	};
	void finished().catch((error: unknown) => {
		rt.log.debug("jobs_follow_ended", { chat: address.chatId, error: String(error) });
	});
}

/** With buttons; when Telegram refuses the rich message, as commands to type. */
async function send(scope: MessageScope, draw: Draw): Promise<number | undefined> {
	const { rt, chatId } = scope;
	if (rt.rich) {
		try {
			const options = { ...topic(scope.threadId), replyTo: scope.messageId, rich: true };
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
	const { draw, task } = await act(scope, verb === "delete" ? "remove" : (verb as Verb), item, scope.key);
	const messageId = await send(scope, draw);
	if (task !== undefined && messageId !== undefined) follow(scope, { ...scope, messageId }, item.ref, task);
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
	const { draw, task } = await act(place, verb as Verb, item, key);
	await edit(rt, address, draw);
	if (task !== undefined) follow(place, address, item.ref, task);
	return true;
}

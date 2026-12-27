import type { Button, Format, View } from "../channel/menu.ts";
import { truncate } from "../format/escape.ts";
import { formatLocal } from "../plugins/reminders/time.ts";
import { nextCron, parseCron } from "./cron.ts";

const DAY = 86_400_000;
const NOW_CHARS = 500;
const MIN_GAP_MINUTES = 10;
/** Failures in a row before anyone is told: a page that does not load once is nothing to act on. */
export const MISSES_TOLD = 3;
/** A finished watch stays this long, so "Keep watching" still works. */
export const KEPT_MS = 7 * DAY;
export const EXTRA_DAYS = 14;

/** What makes a job a watch: it reads one thing, tells the owner once when it is there, and ends by itself. */
export type Watch = {
	/** In the owner's words, e.g. "a 60-minute opening at Fika before 5 January". */
	what: string;
	link: string;
	until: number;
	/** The script was shown to recognize a hit. */
	proven: boolean;
	/** Failed runs since the last good one. */
	misses: number;
	last?: { at: number; now: string };
	/** What the owner was told last, not told again until it changes. */
	told?: string;
	ended?: { at: number; why: "found" | "expired" };
};
export type Reading = { readonly found: boolean; readonly now: string; readonly link?: string };
/** A message to the owner, written by the bot and stored until it is sent. */
export type Notice = {
	kind: "started" | "found" | "expired";
	/** With `expired`: nothing was there, still the hit already told, or nobody could look at the end. */
	why?: "absent" | "told" | "unread" | "paused";
	ref: string;
	name: string;
	tz: string;
	what: string;
	link: string;
	until: number;
	proven: boolean;
	now?: string;
	at?: number;
};

const oneLine = (text: string): string => truncate(text.replace(/\s+/g, " ").trim(), NOW_CHARS);

/** A web address, or undefined. */
export function webLink(text: unknown): string | undefined {
	if (typeof text !== "string" || text.length > 1000 || !URL.canParse(text)) return undefined;
	const url = new URL(text);
	return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
}

/** The last line a watch script prints: {"found": true|false, "now": "what it read", "link": "optional"}. */
export function parseReading(stdout: string): Reading | undefined {
	let value: unknown;
	try {
		value = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
	} catch {
		return undefined;
	}
	const { found, now, link } = (value ?? {}) as Record<string, unknown>;
	if (typeof found !== "boolean" || typeof now !== "string" || now.trim() === "") return undefined;
	const url = webLink(link);
	return { found, now: oneLine(now), ...(url === undefined ? {} : { link: url }) };
}

/** The script's own link, when it stays on the watched site: what a page says must not send the owner elsewhere. */
export function linkOf(watch: Pick<Watch, "link">, reading: Reading): string {
	const same = reading.link !== undefined && new URL(reading.link).origin === new URL(watch.link).origin;
	return same && reading.link !== undefined ? reading.link : watch.link;
}

/** The status of a run that never started, because other watches kept the browser: neither a miss nor a reading. */
export const CROWDED = "exit code 75";
export const CROWDED_RETRY_MS = 5 * 60_000;

/** One at a time, since each may start a browser. */
export const oneAtATime = (command: string): string =>
	[
		"if command -v flock >/dev/null; then",
		"exec 9>/tmp/feather-watch.lock",
		'flock -w 300 9 || { echo "other watches kept the browser busy" >&2; exit 75; }',
		"fi",
		`(\n${command}\n) 9>&-`,
		"code=$?; [ $code -ne 75 ] || code=1; exit $code",
	].join("\n");

/** Refuse a schedule that would bother the site. */
export function checkPace(cron: string, now: number, tz: string): void {
	const parsed = parseCron(cron);
	let at = nextCron(parsed, now, tz);
	for (let i = 0; i < 24 && at !== undefined; i++) {
		const next = nextCron(parsed, at, tz);
		if (next !== undefined && next - at < MIN_GAP_MINUTES * 60_000)
			throw new Error(`check at most every ${MIN_GAP_MINUTES} minutes`);
		at = next;
	}
}

export const daysFrom = (now: number, days: number): number => now + days * DAY;

type Timed = { readonly cron: string; readonly tz: string; readonly watch?: Watch };

/** When a job's task is to look up again: a watch also on its last day, and when it is to be forgotten. */
export function nextTime({ cron, tz, watch }: Timed, now: number): number | undefined {
	const times = [nextCron(parseCron(cron), now, tz), watch?.until, watch?.ended && watch.ended.at + KEPT_MS];
	const ahead = times.filter((time) => time !== undefined && time > now) as number[];
	return ahead.length === 0 ? undefined : Math.min(...ahead);
}

/** "Keep watching": until the date it had, or two more weeks when that is over */
export function reopen(watch: Watch, now: number): void {
	delete watch.ended;
	watch.misses = 0;
	if (watch.until <= now) watch.until = daysFrom(now, EXTRA_DAYS);
}

export function keepButton(ref: string, name: string): Button {
	return { label: "👀 Keep watching", data: `tg-jobs:keep:${ref}`, typed: `/jobs keep ${name}` };
}

export function noticeView(notice: Notice, f: Format): View {
	const { kind, ref, name, tz, until, now } = notice;
	const heads = { started: "👀 Watching for", found: "🎯 Found", expired: "⌛ Stopped watching for" };
	const read = now === undefined ? "I never managed to read the page." : f.text(now);
	const bodies = {
		started: [
			`Right now: ${read}`,
			`I'll message you when it's there, and stop on ${formatLocal(until, tz)}.`,
			...(notice.proven ? [] : ["I couldn't test what a hit looks like, so check it yourself now and then."]),
		],
		found: [read, "I've stopped watching."],
		expired: [
			{
				absent: "Its time is up and it didn't show up.",
				told: "Its time is up. It still reads the same as when I told you.",
				unread: "Its time is up, and I couldn't read the page at the end, so take a look yourself.",
				paused: "Its time is up. It was paused, so I hadn't been checking.",
			}[notice.why ?? "absent"],
			now === undefined ? read : `Last read ${formatLocal(notice.at ?? until, tz)}: ${read}`,
		],
	};
	const details: Button = { label: "Details", data: `tg-jobs:show:${ref}`, typed: `/jobs ${name}` };
	const stop: Button = { label: "Stop", data: `tg-jobs:delete:${ref}`, typed: `/jobs delete ${name}` };
	return {
		text: [`${heads[kind]} ${f.bold(notice.what)}`, ...bodies[kind], f.link(notice.link)].join("\n\n"),
		rows: [kind === "started" ? [details, stop] : [keepButton(ref, name)]],
	};
}

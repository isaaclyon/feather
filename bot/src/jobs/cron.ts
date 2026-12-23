import { type Local, sameLocal, zonedParts, zonedToUtc } from "../plugins/reminders/time.ts";

type Field = { readonly name: string; readonly min: number; readonly max: number; readonly names?: readonly string[] };
const FIELDS: readonly Field[] = [
	{ name: "minute", min: 0, max: 59 },
	{ name: "hour", min: 0, max: 23 },
	{ name: "day of month", min: 1, max: 31 },
	{
		name: "month",
		min: 1,
		max: 12,
		names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
	},
	{ name: "day of week", min: 0, max: 7, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] },
];
/** Long enough to reach the next 29 February. */
const MAX_DAYS = 8 * 366;

export type Cron = {
	readonly minutes: readonly number[];
	readonly hours: readonly number[];
	readonly days: ReadonlySet<number>;
	readonly months: ReadonlySet<number>;
	readonly weekdays: ReadonlySet<number>;
	/** Standard cron: when both day fields are restricted, either may match. */
	readonly eitherDay: boolean;
};

function numberOf(text: string, field: Field): number {
	const named = field.names?.indexOf(text.toLowerCase()) ?? -1;
	const value = named >= 0 ? named + field.min : /^\d{1,2}$/.test(text) ? Number(text) : Number.NaN;
	if (!(value >= field.min && value <= field.max)) throw new Error(`cron ${field.name}: ${JSON.stringify(text)}`);
	return value;
}

function part(text: string, field: Field): number[] {
	const [range = "", step, ...rest] = text.split("/");
	const by = step === undefined ? 1 : Number(step);
	if (rest.length > 0 || !Number.isInteger(by) || by < 1)
		throw new Error(`cron ${field.name}: ${JSON.stringify(text)}`);
	const [from = "", to, ...more] = range.split("-");
	if (more.length > 0) throw new Error(`cron ${field.name}: ${JSON.stringify(text)}`);
	const first = from === "*" ? field.min : numberOf(from, field);
	const open = from === "*" || step !== undefined;
	const last = to !== undefined ? numberOf(to, field) : open ? field.max : first;
	if (last < first) throw new Error(`cron ${field.name}: ${JSON.stringify(text)} runs backwards`);
	return Array.from({ length: Math.floor((last - first) / by) + 1 }, (_, i) => first + i * by);
}

/** The usual five fields: numbers, `*`, lists, ranges, steps, and month and weekday names. Throws for the model. */
export function parseCron(text: string): Cron {
	const fields = text.trim().split(/\s+/);
	if (fields.length !== FIELDS.length)
		throw new Error(`cron needs five fields (minute hour day month weekday), not ${JSON.stringify(text)}`);
	const values = FIELDS.map((field, i) =>
		[...new Set((fields[i] ?? "").split(",").flatMap((each) => part(each, field)))].sort((a, b) => a - b),
	);
	const [minutes = [], hours = [], days = [], months = [], weekdays = []] = values;
	return {
		minutes,
		hours,
		days: new Set(days),
		months: new Set(months),
		weekdays: new Set(weekdays.map((day) => day % 7)),
		eitherDay: !fields[2]?.startsWith("*") && !fields[4]?.startsWith("*"),
	};
}

function dayFits(cron: Cron, date: Date): boolean {
	if (!cron.months.has(date.getUTCMonth() + 1)) return false;
	const day = cron.days.has(date.getUTCDate());
	const weekday = cron.weekdays.has(date.getUTCDay());
	return cron.eitherDay ? day || weekday : day && weekday;
}

/** The first time after `after`, in the wall clock of `tz`; undefined when there is none (30 February). */
export function nextCron(cron: Cron, after: number, tz: string): number | undefined {
	const start = zonedParts(after, tz);
	for (let i = 0; i <= MAX_DAYS; i++) {
		const date = new Date(Date.UTC(start.y, start.m - 1, start.d + i));
		if (!dayFits(cron, date)) continue;
		const day = { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
		const found = firstOn(cron, day, after, tz);
		if (found !== undefined) return found;
	}
	return undefined;
}

function firstOn(cron: Cron, day: Pick<Local, "y" | "m" | "d">, after: number, tz: string): number | undefined {
	for (const hh of cron.hours) {
		for (const mm of cron.minutes) {
			const local = { ...day, hh, mm };
			const ms = zonedToUtc(local, tz);
			// A time inside a spring-forward gap runs right after it only when it is the day's last chance.
			if (ms > after && sameLocal(zonedParts(ms, tz), local)) return ms;
		}
	}
	const gap = afterGap({ ...day, hh: cron.hours.at(-1) ?? 0, mm: cron.minutes.at(-1) ?? 0 }, tz);
	return gap > after ? gap : undefined;
}

/** `zonedToUtc` puts a time that does not exist on either side of the gap, depending on the zone; this is after it. */
function afterGap(local: Local, tz: string): number {
	const ms = zonedToUtc(local, tz);
	const got = zonedParts(ms, tz);
	const early = local.hh * 60 + local.mm - (got.hh * 60 + got.mm);
	return early > 0 && early <= 120 ? ms + early * 60_000 : ms;
}

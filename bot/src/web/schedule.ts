import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { parseCron } from "../jobs/cron.ts";
import type { Routine } from "./docs.ts";
import { textOf } from "./project.ts";

const DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

const list = (words: readonly string[]): string =>
	words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
const clock = (hour: number, minute: number): string =>
	`${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
const ordinal = (n: number): string => {
	const end = n % 100 > 10 && n % 100 < 14 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
	return `${n}${end}`;
};
/** The step of values that repeat evenly around `size`, such as 0, 30 in an hour. */
const stepOf = (values: readonly number[], size: number): number | undefined => {
	const step = size / values.length;
	return Number.isInteger(step) && values.every((value, i) => value === i * step) ? step : undefined;
};

type Times = { text: string; often: boolean };

/** Several times an hour, all day or between two hours. */
function byMinutes(minutes: readonly number[], hours: readonly number[]): Times | undefined {
	const step = stepOf(minutes, 60);
	if (step === undefined) return undefined;
	const pace = step === 1 ? "Every minute" : `Every ${step} minutes`;
	if (hours.length === 24) return { text: pace, often: true };
	const [from = 0] = hours;
	const to = hours.at(-1) ?? 0;
	if (to - from !== hours.length - 1) return undefined;
	return { text: `${pace} from ${clock(from, 0)} to ${clock(to, 60 - step)}`, often: true };
}

function byHours(minute: number, hours: readonly number[]): Times | undefined {
	const step = stepOf(hours, 24);
	if (step === undefined) return undefined;
	const pace = step === 1 ? "Every hour" : `Every ${step} hours`;
	return { text: minute === 0 ? pace : `${pace}, ${minute} minutes past`, often: true };
}

function timesOf(minutes: readonly number[], hours: readonly number[]): Times | undefined {
	const [minute = 0, second] = minutes;
	if (second !== undefined) return byMinutes(minutes, hours);
	if (hours.length > 4) return byHours(minute, hours);
	return { text: `at ${list(hours.map((hour) => clock(hour, minute)))}`, often: false };
}

function daysOf(cron: ReturnType<typeof parseCron>): string | undefined {
	if (cron.months.size < 12 || cron.eitherDay) return undefined;
	const weekdays = [...cron.weekdays].sort((a, b) => a - b);
	if (cron.days.size < 31) {
		if (weekdays.length < 7 || cron.days.size > 3) return undefined;
		return `Monthly on the ${list([...cron.days].map(ordinal))}`;
	}
	if (weekdays.length === 7) return "Every day";
	if (weekdays.join() === "1,2,3,4,5") return "Weekdays";
	if (weekdays.join() === "0,6") return "Weekends";
	return list(weekdays.map((day) => DAYS[day] ?? ""));
}

/** A schedule in words, always worked out from what is stored. One that is hard to say is shown as it is. */
export function describeSchedule({ cron, next, tz }: Pick<Routine, "cron" | "next" | "tz">): string {
	if (cron === undefined)
		return next === undefined
			? "Once"
			: `Once, ${new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeStyle: "short", timeZone: tz }).format(next)}`;
	const parsed = parseCron(cron);
	const times = timesOf(parsed.minutes, parsed.hours);
	const days = daysOf(parsed);
	if (times === undefined || days === undefined) return `On the schedule ${cron}`;
	if (!times.often) return `${days} ${times.text}`;
	return days === "Every day" ? times.text : `${times.text}, ${days.startsWith("Week") ? days.toLowerCase() : days}`;
}

const PROMPT = `Turn the schedule the user describes into JSON, and answer with that JSON alone.
Repeating: {"cron": "<minute hour day-of-month month day-of-week>"}, five fields of standard cron in the user's local time.
Once: {"at": "YYYY-MM-DDTHH:MM"}, local time.
When it is not a schedule, or five cron fields can not express it: {"error": "<one short sentence for the user, who does not know what cron is>"}.
Without a time of day, use 9:00.`;

/** Read a schedule written in plain words. Nothing is saved: the owner sees what was understood first. */
export async function readSchedule(
	models: Pick<Models, "completeSimple">,
	model: Model<Api>,
	text: string,
	now: string,
): Promise<{ cron?: string; at?: string }> {
	if (text.trim().split(/\s+/).length === 5) {
		try {
			parseCron(text);
			return { cron: text.trim() };
		} catch {
			// Five words, not five fields.
		}
	}
	const answer = await models.completeSimple(
		model,
		{
			systemPrompt: PROMPT,
			messages: [{ role: "user", content: `Now: ${now}\nSchedule: ${text}`, timestamp: Date.now() }],
		},
		{ signal: AbortSignal.timeout(30_000) },
	);
	if (answer.stopReason === "error") throw new Error(answer.errorMessage ?? "the model did not answer");
	const json = /\{[^{}]*\}/.exec(textOf(answer.content))?.[0];
	const value = (json === undefined ? {} : JSON.parse(json)) as Record<string, unknown>;
	if (typeof value.cron === "string") return { cron: value.cron };
	if (typeof value.at === "string") return { at: value.at };
	throw new Error(typeof value.error === "string" ? value.error : "I could not read that as a schedule.");
}

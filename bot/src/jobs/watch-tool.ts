import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { nextCron, parseCron } from "./cron.ts";
import type { Job, Notice, RunCommand } from "./task.ts";
import { checkPace, daysFrom, oneAtATime, parseReading, type Reading, webLink } from "./watch.ts";

export const WATCH_GUIDE = [
	'When the owner wants to hear when something appears or changes on a website (an opening, a price, "tell me when…"), use watch, not job. The bot runs your script on a schedule, writes the alert itself, stops after the first hit and ends on its last day.',
	"Write the script in /workspace/scripts/<name>/check.mjs and run it by hand until it is right. It uses a browser of its own that is signed in nowhere:",
	[
		'import { watch } from "feather-watch";',
		"await watch(async ({ open, press, text, page, args }) => {",
		'  await open("https://…");            // an error page fails the check',
		'  await press("Continue");            // click by label',
		'  const price = Number((await text("#price")).replace(/[^\\d.]/g, ""));',
		"  return { found: price < Number(args[0]), now: `$${price}` };",
		"});",
	].join("\n"),
	"now says what it read, in words the owner understands, also when nothing is found. Tell apart 'the page says no' (found: false) from 'I could not tell' (throw): before returning false, make sure the page shows what it shows when there is nothing. await page() gives the Playwright page for anything else. It only looks: never book, buy, submit or fill in personal data.",
	"Take the condition as an argument, so proof can run the same script with one that is true today, e.g. a very high price or any date. Leave proof out only when no condition is true today.",
	"Some sites block it (OpenTable and Resy do), and it cannot see pages behind a login. Then say so and offer a routine that looks with the browser tool a few times a day.",
	"Checks are at most every 10 minutes; every 30 to 60 is enough for most things. Use job to list, log or remove watches.",
].join("\n");

export const WATCH_PARAMETERS = obj({
	name: str({ pattern: "^[a-z0-9][a-z0-9-]{0,39}$", description: "short name, e.g. fika-60" }),
	what: str({
		minLength: 3,
		maxLength: 150,
		description: "what to look for, in the owner's words, to follow 'Watching for', e.g. a MacBook Air under $900",
	}),
	command: str({ minLength: 1, maxLength: 2000, description: "bash command that checks once, run in /workspace" }),
	proof: opt(
		str({
			minLength: 1,
			maxLength: 2000,
			description: "the same script with a condition that is true today, to show that it recognizes a hit",
		}),
	),
	link: str({ maxLength: 1000, description: "the page the owner opens to act on a hit" }),
	cron: str({ description: "five fields, owner's local time, e.g. */30 7-22 * * *" }),
	days: opt(int({ minimum: 1, maximum: 90, description: "days until it ends by itself; default 30" })),
});
export type WatchArgs = Static<typeof WATCH_PARAMETERS>;

type Options = { readonly run: RunCommand; readonly now: () => number; readonly tz: string };
type Create = (name: string, job: Job, notice: Notice) => Promise<number>;

async function readOnce(what: string, command: string, options: Options, context: Context): Promise<Reading> {
	const { ok, status, stdout, stderr } = await options.run(oneAtATime(command), context);
	const reading = ok ? parseReading(stdout) : undefined;
	if (reading !== undefined) return reading;
	const said =
		[stdout, stderr]
			.filter((text) => text !== "")
			.join("\n")
			.slice(0, 4000) || "(no output)";
	const why = ok ? 'its last line is not {"found": true or false, "now": "what it read"}' : status;
	throw new Error(`Nothing is watched yet. The ${what} failed: ${why}. Fix it and try again.\n\n${said}`);
}

/** Start a watch, but only once the script has read the page now and, where possible, recognized a hit. */
export async function startWatch(
	args: WatchArgs,
	api: ToolExecutionApi,
	context: Context,
	options: Options,
	create: Create,
): Promise<string> {
	const { tz } = options;
	const link = webLink(args.link);
	if (link === undefined) throw new Error("link must be a web address");
	checkPace(args.cron, options.now(), tz);
	const proof = args.proof === undefined ? undefined : await readOnce("proof", args.proof, options, context);
	if (proof?.found === false)
		throw new Error(`Nothing is watched yet. The proof must find something, but read: ${proof.now}`);
	const reading = await readOnce("check", args.command, options, context);
	if (reading.found)
		return `Not watched, because it is there already. Tell the owner now: ${reading.now} (${reading.link ?? link})`;
	const now = options.now();
	const until = daysFrom(now, args.days ?? 30);
	const next = nextCron(parseCron(args.cron), now, tz);
	if (next === undefined || next > until) throw new Error("the cron never comes before the watch ends");
	const madeBy = Number(api.taskId);
	const { name, command, cron } = args;
	const what = args.what.replace(/\s+/g, " ").trim();
	const proven = proof !== undefined;
	const last = { at: now, now: reading.now };
	const watch = { what, link, until, proven, misses: 0, last };
	const job: Job = { command, cron, tz, notify: "owner", once: false, next, madeBy, failing: false, runs: [], watch };
	const notice: Notice = { kind: "started", ref: `j${madeBy}`, name, tz, what, link, until, proven, now: reading.now };
	await create(name, job, notice);
	return `Watching. The owner has been sent what it is, what it reads now (${reading.now}) and when it ends, so do not repeat that; answer in a few words.`;
}

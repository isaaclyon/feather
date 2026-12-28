import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineExtension,
	defineTool,
	type Extension,
	section,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { parseCron } from "../jobs/cron.ts";
import { formatLocal, parseAt } from "../plugins/reminders/time.ts";
import { type AgentDefaults, addChat, Chats, type Routine, Routines } from "./docs.ts";
import { nextRun, type RoutineTask, startRoutine } from "./routine-task.ts";

const MAX_ROUTINES = 50;
export const QUIET_MARK = "🔇";

const PARAMETERS = obj({
	op: oneOf(["add", "update", "list", "log", "pause", "resume", "remove"], { description: "what to do" }),
	name: opt(
		str({ minLength: 1, maxLength: 60, description: "all but list: short name the owner sees, e.g. Morning brief" }),
	),
	prompt: opt(
		str({
			minLength: 1,
			maxLength: 4000,
			description: "what you are to do when it runs, complete enough to follow weeks later",
		}),
	),
	command: opt(
		str({
			minLength: 1,
			maxLength: 2000,
			description: "bash command to run first, in the working directory, without a model call",
		}),
	),
	cron: opt(str({ description: "repeating: five fields, owner's local time, e.g. 0 8 * * mon-fri" })),
	at: opt(str({ description: "once: local date-time such as 2026-10-15T09:00" })),
});
type Args = Static<typeof PARAMETERS>;
type Options = {
	readonly agent: AgentDefaults;
	readonly tz: string;
	readonly now: () => number;
	readonly task: () => RoutineTask;
};

const GUIDE = [
	"routine schedules work, repeating (cron) or once (at). Each routine has a conversation of its own in the owner's chat list: its runs and answers appear there, never in the conversation where it was set up. Say so when you add one, with the time the tool returns.",
	"With only a prompt, you are woken with it. With only a command, what it prints goes to the owner as it is, and printing nothing means nothing happens. With both, the command decides whether you are woken: use that to check cheaply and judge only when there is something.",
	"You do not see this conversation when a routine runs, so its prompt must hold everything it needs. Try a command by hand before scheduling it.",
	`A message starting with [routine …] is one of these coming due, not the owner. If there is nothing worth telling, answer with ${QUIET_MARK} and a short reason: the owner is not alerted. Otherwise never start an answer with ${QUIET_MARK}.`,
].join("\n");

function find(items: Record<string, Routine>, name: string | undefined): [string, Routine] {
	if (name === undefined) throw new Error("this op needs name");
	const found = Object.entries(items).find(([, routine]) => routine.name.toLowerCase() === name.trim().toLowerCase());
	if (found === undefined) throw new Error(`there is no routine named ${JSON.stringify(name)}`);
	return found;
}

/** The first run, and the cron fields when it repeats. */
export function scheduleOf(args: Pick<Args, "cron" | "at">, tz: string, now: number): { cron?: string; next: number } {
	if ((args.cron === undefined) === (args.at === undefined)) throw new Error("give exactly one of cron or at");
	if (args.cron !== undefined) {
		parseCron(args.cron);
		const next = nextRun({ cron: args.cron, tz }, now);
		if (next === undefined) throw new Error("that cron schedule never comes due");
		return { cron: args.cron, next };
	}
	const next = parseAt(args.at ?? "", tz);
	if (next <= now) throw new Error(`${formatLocal(next, tz)} is in the past; now is ${formatLocal(now, tz)}`);
	return { next };
}

const when = (routine: Routine): string =>
	routine.next === undefined ? "has run" : `next ${formatLocal(routine.next, routine.tz)}`;
const describe = (routine: Routine): string =>
	`${routine.name}: ${routine.paused ? "paused" : when(routine)}${routine.cron === undefined ? "" : ` (cron ${routine.cron})`}`;

async function add(tx: Tx, args: Args, taskId: number, options: Options): Promise<string> {
	const { items } = await tx.doc(Routines);
	const again = Object.values(items).find((routine) => routine.madeBy === taskId);
	if (again !== undefined) return `Added ${describe(again)}`;
	const name = args.name?.trim();
	if (!name) throw new Error("add needs name");
	if (args.prompt === undefined && args.command === undefined) throw new Error("add needs prompt, command or both");
	const active = Object.values(items);
	if (active.some((routine) => routine.name.toLowerCase() === name.toLowerCase()))
		throw new Error("a routine with that name exists; update it or pick another name");
	if (active.length >= MAX_ROUTINES) throw new Error(`there are ${MAX_ROUTINES} routines; remove one first`);
	const now = options.now();
	const routine: Routine = {
		name,
		...(args.prompt === undefined ? {} : { prompt: args.prompt }),
		...(args.command === undefined ? {} : { command: args.command }),
		...scheduleOf(args, options.tz, now),
		tz: options.tz,
		rev: 1,
		madeBy: taskId,
		runs: [],
	};
	const id = await addChat(tx, options.agent, { title: name, named: true, kind: "routine", createdAt: now });
	items[String(id)] = routine;
	await startRoutine(tx, options.task(), id, { rev: 1, due: routine.next ?? now });
	return `Added ${describe(routine)}. It runs in its own conversation, "${name}".`;
}

async function update(tx: Tx, args: Args, options: Options): Promise<string> {
	const [id, routine] = find((await tx.doc(Routines)).items, args.name);
	if (args.prompt !== undefined) routine.prompt = args.prompt;
	if (args.command !== undefined) routine.command = args.command;
	if (args.cron === undefined && args.at === undefined) return `Updated ${describe(routine)}`;
	delete routine.cron;
	Object.assign(routine, scheduleOf(args, options.tz, options.now()), { tz: options.tz, rev: routine.rev + 1 });
	const due = routine.next ?? options.now();
	const text = `Updated ${describe(routine)}`;
	await startRoutine(tx, options.task(), Number(id) as ConversationId, { rev: routine.rev, due });
	return text;
}

async function remove(tx: Tx, args: Args): Promise<string> {
	const { items } = await tx.doc(Routines);
	const [id, routine] = find(items, args.name);
	const { name } = routine;
	delete items[id];
	// What it said stays readable, as an ordinary chat.
	const chat = (await tx.doc(Chats)).items[id];
	if (chat !== undefined) chat.kind = "chat";
	return `Removed ${name}. Its conversation stays in the list.`;
}

async function change(tx: Tx, args: Args, taskId: number, options: Options): Promise<string> {
	if (args.op === "add") return add(tx, args, taskId, options);
	if (args.op === "update") return update(tx, args, options);
	if (args.op === "remove") return remove(tx, args);
	const { items } = await tx.doc(Routines);
	if (args.op === "list") return Object.values(items).map(describe).join("\n") || "There are no routines.";
	const [, routine] = find(items, args.name);
	if (args.op === "log")
		return (
			routine.runs.map((r) => `${formatLocal(r.at, routine.tz)} ${r.status}\n${r.output}`).join("\n\n") ||
			"Its command has not run yet."
		);
	routine.paused = args.op === "pause";
	return describe(routine);
}

export function createRoutineExtension(options: Options): Extension {
	const execute = async (args: Args, api: ToolExecutionApi, context: Context) => {
		const text = await api.commit((tx) => change(tx, args, Number(api.taskId), options), context);
		return { output: [{ type: "text" as const, text }] };
	};
	return defineExtension({
		name: "routines",
		tasks: [options.task()],
		tools: [
			defineTool({
				name: "routine",
				description: "Add, change, list, pause or remove scheduled work. Each routine runs in its own conversation.",
				parameters: PARAMETERS,
				// Only `add` could repeat itself, and it finds what it made.
				replay: "safe",
				execute,
			}),
		],
		sections: [
			section("routines", async (input, context) => {
				const own = (await input.read.snapshot(Routines, context))?.items[String(input.conversationId)];
				const today = `Today is ${formatLocal(options.now(), options.tz).slice(0, 14)}, time zone ${options.tz}.`;
				const here =
					own === undefined
						? []
						: [
								`This conversation belongs to the routine "${own.name}". When the owner asks for a change here ("shorter", "at 9 instead"), update that routine so it lasts.`,
							];
				return [today, GUIDE, ...here].join("\n");
			}),
		],
	});
}

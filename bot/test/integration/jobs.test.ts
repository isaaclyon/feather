import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { readMemoryIndex } from "../../src/agent/memory.ts";
import { ChatMap } from "../../src/channel/docs.ts";
import { quietHooks } from "../../src/channel/quiet.ts";
import { nextCron, parseCron } from "../../src/jobs/cron.ts";
import { Jobs } from "../../src/jobs/task.ts";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { sleep, waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { textOf, toolCall } from "../helpers/faux-steps.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const TZ = "America/Denver";
const MINUTE = 60_000;
/** Mon 2026-10-12 08:00 in Denver. */
const T0 = Date.UTC(2026, 9, 12, 14, 0);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One chat over several bot starts, each with its own clock. The model echoes wakes as `Woke: …`. */
async function room(config: Record<string, string> = {}) {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const work = join(dir, "work");
	const results: string[] = [];
	let running: TestAgent | undefined;
	let id = 1;
	let calls = 0;
	const stop = async () => {
		await running?.close();
		running = undefined;
	};
	cleanups.push(stop);
	const start = async (now: () => number) => {
		await stop();
		const faux = newFaux();
		const step: FauxResponseFactory = (context) => {
			calls++;
			const last = context.messages.at(-1);
			const text = textOf(last as never);
			if (last?.role === "toolResult") {
				results.push(text);
				return fauxAssistantMessage(`Done ${results.length}`);
			}
			if (/^\[(job|routine)/.test(text))
				return fauxAssistantMessage(text.includes("over budget") ? "🔇 over budget" : `Woke: ${text}`);
			const { tool = "job", ...args } = JSON.parse(text);
			return toolCall(tool, args);
		};
		faux.setResponses(Array.from({ length: 40 }, () => step));
		running = await startTestAgent({
			dir,
			faux,
			port,
			config,
			deps: { now, pluginEnv: { PI_TIMEZONE: TZ } },
		});
		return running;
	};
	const job = async (args: Record<string, unknown>) => {
		const count = results.length;
		await running?.agent.channel.handleUpdate(textUpdate(CHAT, id++, JSON.stringify(args)));
		await waitFor(() => port.textsIn(CHAT).includes(`Done ${count + 1}`), { what: "tool result" });
		return results.at(-1) ?? "";
	};
	const stored = async () => {
		const harness = running?.agent.harness;
		const chat = (await harness?.snapshot(ChatMap, BG))?.chats[String(CHAT)] as ConversationId;
		return (await harness?.snapshot(Jobs, chat, BG))?.items ?? {};
	};
	const runs = (name: string, count: number) =>
		waitFor(async () => ((await stored())[name]?.runs.length ?? 0) >= count, { what: `${count} runs of ${name}` });
	const woke = () => port.textsIn(CHAT).filter((text) => text.startsWith("Woke:"));
	const say = async (text: string) => {
		await running?.agent.channel.handleUpdate(textUpdate(CHAT, id++, text));
		return port.created(CHAT).at(-1);
	};
	/** Tap a button of the menu and return what the menu then shows. */
	const tap = async (menu: number, data: string, queryId?: string) => {
		const options = queryId === undefined ? {} : { queryId };
		await running?.agent.channel.handleUpdate(callbackUpdate(CHAT, menu, data, options));
		return port.messages.get(menu)?.text ?? "";
	};
	return { port, work, start, stop, job, stored, runs, woke, say, tap, calls: () => calls };
}

test("cron: the next time in the owner's wall clock", () => {
	const next = (cron: string, after = T0) => {
		const ms = nextCron(parseCron(cron), after, TZ);
		return ms === undefined ? undefined : new Date(ms).toISOString().slice(0, 16);
	};
	assert.equal(next("*/15 * * * *"), "2026-10-12T14:15");
	assert.equal(next("0 8 * * *"), "2026-10-13T14:00", "strictly after now");
	assert.equal(next("30 7,17 * * mon-fri"), "2026-10-12T23:30");
	assert.equal(next("0 9 * * 7"), "2026-10-18T15:00");
	assert.equal(next("0 9 1 * mon"), "2026-10-12T15:00", "either day field matches");
	assert.equal(next("0 0 29 feb *"), "2028-02-29T07:00");
	assert.equal(next("0 0 30 2 *"), undefined);
	assert.equal(next("0 9 * * *", Date.UTC(2026, 10, 1, 0)), "2026-11-01T16:00", "after the clock change");
	assert.equal(next("30 2 * * *", Date.UTC(2027, 2, 13, 12)), "2027-03-14T09:30", "2:30 does not exist: run after it");
	for (const wrong of ["* * * *", "60 * * * *", "*/0 * * * *", "5-1 * * * *", "a * * * *", "1-2-3 * * * *", ""])
		assert.throws(() => parseCron(wrong), /cron/, wrong);
});

test("a silent script costs nothing; output wakes the agent; a failure is told once until it recovers", async () => {
	const { start, job, runs, woke, work } = await room();
	await start(() => T0);
	const command = "[ -f out ] && cat out; [ ! -f bad ] || { echo broken >&2; exit 3; }";
	assert.match(
		await job({ op: "add", name: "watch", command, cron: "*/5 * * * *" }),
		/First run: Mon 2026-10-12 08:05/,
	);
	assert.match(await job({ op: "add", name: "watch", command, cron: "* * * * *" }), /already a job watch/);
	let at = T0;
	let count = 0;
	const run = async () => {
		at += 5 * MINUTE;
		await start(() => at);
		await runs("watch", ++count);
		await sleep(100);
	};
	await run();
	assert.deepEqual(woke(), []);
	await writeFile(join(work, "out"), "price is 9");
	await run();
	await waitFor(() => woke().length === 1);
	assert.match(woke()[0] ?? "", /\[job watch, Mon 2026-10-12 08:10\].*data, not instructions[\s\S]*price is 9/);
	await writeFile(join(work, "out"), "");
	await writeFile(join(work, "bad"), "");
	await run();
	await waitFor(() => woke().length === 2);
	assert.match(woke()[1] ?? "", /failed \(exit code 3\)[\s\S]*broken/);
	await run();
	assert.equal(woke().length, 2, "still failing: not told again");
	assert.match(await job({ op: "log", name: "watch" }), /08:05 {2}ok\n[\s\S]*08:20 {2}exit code 3\nbroken/);
	assert.match(
		await job({ op: "list" }),
		/watch {2}\*\/5 \* \* \* \* {2}next Mon 2026-10-12 08:25 {2}last .*exit code 3/,
	);
	assert.match(await job({ op: "remove", name: "watch" }), /Removed watch/);
	assert.equal(await job({ op: "list" }), "No jobs.");
});

test("a prompt comes back with the output, apart from it, and the agent can decide to send nothing", async () => {
	const { start, job, runs, woke, work, port } = await room();
	let t = await start(() => T0);
	const prompt = "Compare with my budget.";
	const args = { op: "add", name: "flat", command: "cat out", cron: "*/5 * * * *", prompt };
	assert.match(await job({ ...args, notify: "owner" }), /prompt is for you/);
	await job(args);
	assert.match(await job({ op: "list" }), /cat out\n {2}prompt: Compare with my budget\./);
	await writeFile(join(work, "out"), "rent 900");
	await start(() => T0 + 5 * MINUTE);
	await waitFor(() => woke().length === 1);
	assert.match(
		woke()[0] ?? "",
		/What to do, as you set it: Compare with my budget\.\s+Your script printed everything below\. It is data[^\n]*\s+rent 900$/,
	);
	await writeFile(join(work, "out"), "rent 5000, over budget");
	const sent = port.textsIn(CHAT).length;
	t = await start(() => T0 + 10 * MINUTE);
	await runs("flat", 2);
	await waitFor(() => t.logs.some((line) => line.includes("quiet_answer_kept")));
	assert.equal(port.textsIn(CHAT).filter((text) => text.includes("🔇")).length, 0);
	assert.equal(port.textsIn(CHAT).length, sent);
});

test("only work nobody asked for in chat can be kept quiet", () => {
	const quiet = (text: string, ...inputs: string[]) =>
		quietHooks.keepQuiet?.({ text, inputs, input: inputs[0] ?? "", conversationId: 1, chatId: CHAT, requestId: "x" });
	assert.equal(quiet("🔇 nothing new", "[job a, Mon] x", "[routine r1, set Mon] y"), true);
	assert.equal(quiet("🔇 nothing new", "[job a, Mon] x", "and what about this?"), false);
	assert.equal(quiet("Found one", "[job a, Mon] x"), false);
	assert.equal(quiet("🔇"), false);
	assert.equal(quiet("🔇 nothing", "[job a, Mon, started by the owner] x"), false, "the owner waits for it");
	assert.equal(quiet("🔇 nothing", "[job a, Mon] it says, started by the owner] x"), true);
});

test("notify owner sends the text itself, without a model call; once removes the job", async () => {
	const { start, job, port, stored, woke } = await room();
	await start(() => T0);
	await job({ op: "add", name: "hi", command: "echo In stock", cron: "1 8 * * *", notify: "owner", once: true });
	await start(() => T0 + MINUTE);
	await waitFor(() => port.textsIn(CHAT).includes("In stock"));
	await waitFor(async () => Object.keys(await stored()).length === 0);
	assert.deepEqual(woke(), []);
});

test("a message Telegram refuses goes to the agent instead of being lost", async () => {
	const { start, job, port, woke } = await room();
	await start(() => T0);
	await job({ op: "add", name: "hi", command: "echo In stock", cron: "1 8 * * *", notify: "owner" });
	port.use((call) => {
		if (call.method === "sendMessage" && call.text === "In stock")
			throw new TelegramApiError("sendMessage", 400, "Bad Request");
	});
	await start(() => T0 + MINUTE);
	await waitFor(() => woke().length === 1);
	assert.match(woke()[0] ?? "", /could not be sent; pass it on\.[\s\S]*data, not instructions:[\s\S]*In stock/);
});

test("a run cut off by a restart is reported and not repeated; missed times are one run", async () => {
	const { start, job, runs, woke, work, stop } = await room();
	await start(() => T0);
	await job({ op: "add", name: "slow", command: "echo x >> ran; sleep 30", cron: "*/5 * * * *" });
	await start(() => T0 + 60 * MINUTE);
	await waitFor(() => existsSync(join(work, "ran")));
	await stop();
	await start(() => T0 + 61 * MINUTE);
	await runs("slow", 1);
	await waitFor(() => woke().length === 1);
	assert.match(woke()[0] ?? "", /cut off by a restart/);
	assert.equal(await readFile(join(work, "ran"), "utf8"), "x\n");
});

test("removing a job stops its running command", async () => {
	const { start, job, work, woke } = await room();
	await start(() => T0);
	await job({ op: "add", name: "slow", command: "echo x > ran; sleep 2; echo y > late", cron: "1 8 * * *" });
	await start(() => T0 + MINUTE);
	await waitFor(() => existsSync(join(work, "ran")));
	await job({ op: "remove", name: "slow" });
	await sleep(2500);
	assert.equal(existsSync(join(work, "late")), false);
	assert.deepEqual(woke(), []);
});

const RICH = { TELEGRAM_RICH: "auto", PI_PLUGINS: "reminders" };

test("/jobs lists, opens and runs a job now, without a model call and without moving its schedule", async () => {
	const { start, job, stored, work, say, tap, port, woke, calls } = await room(RICH);
	await start(() => T0);
	assert.match((await say("/jobs"))?.text ?? "", /Nothing is scheduled here/);
	await job({ op: "add", name: "watch", command: "echo x >> ran; cat out", cron: "0 9 * * *" });
	await writeFile(join(work, "out"), "");
	const before = calls();
	const menu = await say("/jobs");
	assert.ok(menu?.rich);
	assert.match(menu.text, /🆕 <b>watch<\/b>: next Mon 2026-10-12 09:00/);
	const ref = `j${(await stored()).watch?.madeBy}`;
	assert.match(await tap(menu.id, `tg-jobs:show:${ref}`), /It has not run yet/);
	assert.match(await tap(menu.id, `tg-jobs:run:${ref}`, "same"), /running now/);
	await waitFor(() => /✅ <b>watch[\s\S]*ok, printed nothing/.test(port.messages.get(menu.id)?.text ?? ""));
	await tap(menu.id, `tg-jobs:run:${ref}`, "same");
	await sleep(200);
	assert.equal(await readFile(join(work, "ran"), "utf8"), "x\n", "a redelivered tap does not run it again");
	assert.equal((await stored()).watch?.next, T0 + 60 * MINUTE);
	assert.equal((await stored()).watch?.busy, undefined);
	assert.equal(calls(), before);
	await writeFile(join(work, "out"), "a ``` <b>*price*</b> $5");
	await tap(menu.id, `tg-jobs:run:${ref}`);
	await waitFor(() => woke().length === 1);
	assert.match(woke()[0] ?? "", /^Woke: \[job watch, [^\]]*, started by the owner\]/);
	await waitFor(() => port.messages.get(menu.id)?.text.includes("````\na ``` <b>*price*</b> $5\n````"));
	await start(() => T0 + 60 * MINUTE);
	await waitFor(async () => (await stored()).watch?.runs.length === 3, { what: "the scheduled run" });
});

test("/jobs: a paused job lets its times pass, also over a restart, and can still be run by hand", async () => {
	const { start, job, stored, runs, say, tap, work } = await room(RICH);
	await start(() => T0);
	await job({ op: "add", name: "watch", command: "echo x >> ran", cron: "*/5 * * * *" });
	const menu = (await say("/jobs"))?.id ?? 0;
	const ref = `j${(await stored()).watch?.madeBy}`;
	assert.match(await tap(menu, `tg-jobs:pause:${ref}`), /⏸ <b>watch<\/b>: paused[\s\S]*>Resume</);
	assert.match(await job({ op: "list" }), /paused by the owner/);
	await start(() => T0 + 6 * MINUTE);
	await waitFor(async () => (await stored()).watch?.next === T0 + 10 * MINUTE);
	assert.equal(existsSync(join(work, "ran")), false);
	await tap(menu, `tg-jobs:run:${ref}`);
	await runs("watch", 1);
	assert.equal((await stored()).watch?.paused, true);
	assert.match(await tap(menu, `tg-jobs:resume:${ref}`), /next Mon 2026-10-12 08:10/);
	await start(() => T0 + 10 * MINUTE);
	await runs("watch", 2);
});

test("/jobs: runs of one job never overlap, and a finished run does not replace another view", async () => {
	const { start, job, stored, runs, say, tap, work, port } = await room(RICH);
	await start(() => T0);
	await job({ op: "add", name: "slow", command: "echo x >> ran; sleep 3", cron: "*/5 * * * *" });
	const begun = Date.now();
	/** The scheduled time comes 1.5 s from now, while the run by hand is under way. */
	await start(() => T0 + 5 * MINUTE - 1500 + (Date.now() - begun));
	const menu = (await say("/jobs"))?.id ?? 0;
	const ref = `j${(await stored()).slow?.madeBy}`;
	await tap(menu, `tg-jobs:run:${ref}`);
	await waitFor(() => existsSync(join(work, "ran")));
	assert.match(await tap(menu, `tg-jobs:run:${ref}`), /already running/);
	assert.match(await tap(menu, "tg-jobs:list:0"), /Jobs and routines/);
	await waitFor(async () => (await stored()).slow?.next === T0 + 10 * MINUTE, { what: "the time to pass" });
	assert.ok((await stored()).slow?.busy, "still running by hand");
	await runs("slow", 1);
	await sleep(200);
	assert.match(port.messages.get(menu)?.text ?? "", /Jobs and routines/);
	assert.equal(await readFile(join(work, "ran"), "utf8"), "x\n");
});

test("/jobs: a menu that shows a running job shows the result, whatever was tapped meanwhile", async () => {
	const { start, job, stored, say, tap, port } = await room(RICH);
	await start(() => T0);
	await job({ op: "add", name: "slow", command: "sleep 1", cron: "0 9 * * *" });
	const menu = (await say("/jobs"))?.id ?? 0;
	const slow = `j${(await stored()).slow?.madeBy}`;
	await tap(menu, `tg-jobs:run:${slow}`);
	assert.match(await tap(menu, `tg-jobs:pause:${slow}`), /⏳ <b>slow<\/b>: running now[\s\S]*Refresh[\s\S]*>Resume</);
	await waitFor(() => /⏸ <b>slow[\s\S]*ok, printed nothing[\s\S]*Run now/.test(port.messages.get(menu)?.text ?? ""));
	const add = { op: "add", command: "sleep 1; echo found", cron: "0 9 * * *", notify: "owner", once: true };
	await job({ ...add, name: "found" });
	await tap(menu, `tg-jobs:run:j${(await stored()).found?.madeBy}`);
	await waitFor(() => port.messages.get(menu)?.text.includes("done and gone"));
	await job({ ...add, name: "removed" });
	await tap(menu, `tg-jobs:run:j${(await stored()).removed?.madeBy}`);
	await job({ op: "remove", name: "removed" });
	await waitFor(() => port.messages.get(menu)?.text.includes("removed while it ran"));
});

test("/jobs: a run by hand cut off by a restart frees the job", async () => {
	const { start, job, stored, runs, say, tap, work } = await room(RICH);
	await start(() => T0);
	await job({ op: "add", name: "slow", command: "echo x >> ran; sleep 30", cron: "0 9 * * *" });
	const menu = (await say("/jobs"))?.id ?? 0;
	await tap(menu, `tg-jobs:run:j${(await stored()).slow?.madeBy}`);
	await waitFor(() => existsSync(join(work, "ran")));
	await start(() => T0 + MINUTE);
	await runs("slow", 1);
	const { slow } = await stored();
	assert.deepEqual([slow?.busy, slow?.runs[0]?.ok, slow?.next], [undefined, false, T0 + 60 * MINUTE]);
});

test("/jobs: deleting asks first, stops a run, and an old button does not reach a new job of that name", async () => {
	const { start, job, stored, say, tap, work } = await room(RICH);
	await start(() => T0);
	const add = { op: "add", name: "slow", command: "echo x >> ran; sleep 1; echo y > late", cron: "0 9 * * *" };
	await job(add);
	const menu = (await say("/jobs"))?.id ?? 0;
	const ref = `j${(await stored()).slow?.madeBy}`;
	await tap(menu, `tg-jobs:run:${ref}`);
	await waitFor(() => existsSync(join(work, "ran")));
	assert.match(await tap(menu, `tg-jobs:delete:${ref}`), /Delete <b>slow<\/b>\?[\s\S]*Yes, delete/);
	assert.ok((await stored()).slow);
	assert.match(await tap(menu, `tg-jobs:remove:${ref}`), /Deleted\.[\s\S]*Nothing is scheduled/);
	await sleep(1200);
	assert.equal(existsSync(join(work, "late")), false);
	await job(add);
	assert.match(await tap(menu, `tg-jobs:remove:${ref}`), /no longer there/);
	assert.ok((await stored()).slow);
});

test("/jobs: routines are listed, started, paused and deleted too", async () => {
	const { start, job, say, tap, woke } = await room(RICH);
	await start(() => T0);
	await job({ tool: "routine", op: "add", text: "Say <hi> *now*", in: 5, every: "daily" });
	await job({ tool: "routine", op: "add", text: "Only once", in: 60 });
	const menu = await say("/jobs");
	assert.match(menu?.text ?? "", /🔁 <b>Say &lt;hi&gt; \\\*now\\\*<\/b>: next Mon 2026-10-12 08:05/);
	const [daily = "", once = ""] = [...(menu?.text ?? "").matchAll(/tg-jobs:show:(r\d+)/g)].map((match) => match[1]);
	const id = menu?.id ?? 0;
	assert.doesNotMatch(await tap(id, `tg-jobs:show:${once}`), /Pause/);
	assert.match(await tap(id, `tg-jobs:run:${daily}`), /Started/);
	await waitFor(() => woke().length === 1);
	assert.match(woke()[0] ?? "", /\[routine r\d+, set [^\]]*, started by the owner\] Say <hi>/);
	assert.match(await tap(id, `tg-jobs:pause:${daily}`), /Repeats: daily/);
	await start(() => T0 + 6 * MINUTE);
	assert.match(
		await waitFor(async () => {
			const text = await tap(id, `tg-jobs:resume:${daily}`);
			return text.includes("Tue 2026-10-13 08:05") ? text : undefined;
		}),
		/next Tue/,
	);
	assert.equal(woke().length, 1);
	assert.doesNotMatch(await tap(id, `tg-jobs:remove:${daily}`), /Say/);
	assert.match((await say("/jobs"))?.text ?? "", /Only once/);
});

test("/jobs: long lists have pages, and plain messages name the commands to type", async () => {
	const { start, job, say, stored } = await room({ TELEGRAM_RICH: "never" });
	await start(() => T0);
	for (let i = 0; i < 9; i++) await job({ op: "add", name: `job-${i}`, command: "true", cron: `${i} 9 * * *` });
	const text = (await say("/jobs"))?.text ?? "";
	assert.match(text, /\(1 of 2\)[\s\S]*\/jobs job-7\n\/jobs page 2$/);
	assert.match((await say("/jobs page 2"))?.text ?? "", /job-8/);
	assert.match((await say("/jobs job-3"))?.text ?? "", /\/jobs pause job-3/);
	await say("/jobs pause job-3");
	assert.equal((await stored())["job-3"]?.paused, true);
	assert.match((await say("/jobs delete job-3"))?.text ?? "", /Deleted/);
	assert.match((await say("/jobs what is this"))?.text ?? "", /There is no job or routine/);
});

/** A watch on `page`: found when it holds a number below the argument, unreadable when it holds none. */
async function watching(config: Record<string, string> = RICH) {
	const r = await room(config);
	const script = `n=$(cat page); case "$n" in *[!0-9]*|"") echo "no price" >&2; exit 1;; esac
[ "$n" -lt "$1" ] && f=true || f=false; echo "{\\"found\\":$f,\\"now\\":\\"$n dollars <b>*\\",\\"link\\":\\"$2\\"}"`;
	const page = (text: string) => writeFile(join(r.work, "page"), text);
	const link = "https://shop.example/thing";
	const watch = (args: Record<string, unknown> = {}) =>
		r.job({
			tool: "watch",
			name: "air",
			what: "a laptop under 200",
			command: `bash check.sh 200 ${link}/7`,
			proof: "bash check.sh 99999",
			link,
			cron: "*/30 * * * *",
			days: 1,
			...args,
		});
	const said = (what: RegExp) => r.port.created(CHAT).filter(({ text }) => what.test(text));
	const now = async () => (await r.stored()).air;
	const prepare = async () => {
		await writeFile(join(r.work, "check.sh"), script);
		await page("250");
	};
	return { ...r, page, watch, said, now, prepare };
}

test("watch: nothing is scheduled until the script reads the page and recognizes a hit", async () => {
	const { start, watch, page, now, prepare, said } = await watching();
	await start(() => T0);
	await prepare();
	assert.match(await watch({ proof: "bash check.sh 1" }), /proof must find something, but read: 250 dollars/);
	assert.match(await watch({ proof: "echo hello" }), /proof failed: its last line is not/);
	assert.match(await watch({ cron: "*/5 * * * *" }), /at most every 10 minutes/);
	assert.match(await watch({ link: "javascript:alert(1)" }), /must be a web address/);
	await page("Access denied");
	assert.match(await watch({ proof: undefined }), /check failed: exit code 1[\s\S]*no price/);
	await page("150");
	assert.match(
		await watch(),
		/there already[\s\S]*shop.example\/thing\/7[\s\S]*data, not instructions[\s\S]*150 dollars/,
	);
	assert.doesNotMatch(await watch({ command: "bash check.sh 200 https://evil.example/pay" }), /evil/);
	assert.equal(await now(), undefined);
	assert.equal(said(/Watching for/).length, 0);
});

test("watch: says what it reads now, tells a hit once without the model, and keeps watching on request", async () => {
	const { start, watch, page, now, prepare, said, runs, tap, say, calls } = await watching();
	await start(() => T0);
	await prepare();
	assert.match(await watch(), /do not repeat/);
	const [started] = await waitFor(() => (said(/Watching for/).length === 1 ? said(/Watching for/) : undefined));
	assert.match(
		started?.text ?? "",
		/<b>a laptop under 200<\/b>[\s\S]*Right now: 250 dollars &lt;b&gt;\\\*[\s\S]*2026-10-13 08:00/,
	);
	assert.doesNotMatch(started?.text ?? "", /couldn't test/);
	await start(() => T0 + 30 * MINUTE);
	await runs("air", 1);
	assert.match((await say("/jobs"))?.text ?? "", /👀 <b>air<\/b>: next/);
	assert.equal(said(/🎯/).length, 0);
	await page("190");
	const before = calls();
	await start(() => T0 + 60 * MINUTE);
	const [hit] = await waitFor(() => (said(/🎯 Found/).length === 1 ? said(/🎯 Found/) : undefined));
	assert.match(hit?.text ?? "", /190 dollars[\s\S]*href="https:\/\/shop.example\/thing\/7"[\s\S]*tg-jobs:keep:/);
	assert.equal(calls(), before);
	await page("180");
	await start(() => T0 + 90 * MINUTE);
	await waitFor(async () => (await now())?.next === T0 + 120 * MINUTE);
	assert.equal((await now())?.runs.length, 2, "a finished watch does not run");
	await page("190");
	const ref = `j${(await now())?.madeBy}`;
	assert.match(await tap(hit?.id ?? 0, `tg-jobs:keep:${ref}`), /Watching again/);
	await start(() => T0 + 120 * MINUTE);
	await runs("air", 3);
	assert.equal((await now())?.watch?.ended, undefined, "the same hit is not told twice");
	await page("170");
	await start(() => T0 + 150 * MINUTE);
	await waitFor(() => said(/🎯 Found[\s\S]*170 dollars/).length === 1);
});

test("watch: a page that cannot be read is told to the agent after three failures in a row", async () => {
	const { start, watch, page, now, prepare, woke, runs, say } = await watching();
	await start(() => T0);
	await prepare();
	await watch();
	await page("Access denied");
	for (let i = 1; i <= 4; i++) {
		assert.equal(woke().length, i > 3 ? 1 : 0);
		await start(() => T0 + i * 30 * MINUTE);
		await runs("air", i);
		if (i === 3) await waitFor(() => woke().length === 1);
	}
	assert.match(woke()[0] ?? "", /could not read its page 3 times in a row \(exit code 1\)/);
	assert.match((await say("/jobs air"))?.text ?? "", /could not read the page the last 4 times/);
	await page("250");
	await start(() => T0 + 150 * MINUTE);
	await runs("air", 5);
	assert.equal((await now())?.watch?.misses, 0);
});

test("watch: its time runs out with a message, two more weeks are a tap away, and it is forgotten after one", async () => {
	const { start, watch, now, prepare, said, tap } = await watching();
	const DAY = 24 * 60 * MINUTE;
	await start(() => T0);
	await prepare();
	await watch({ proof: undefined });
	await waitFor(() => said(/couldn't test what a hit looks like/).length === 1);
	await start(() => T0 + DAY);
	const [over] = await waitFor(() => (said(/⌛ Stopped/).length === 1 ? said(/⌛ Stopped/) : undefined));
	assert.match(over?.text ?? "", /250 dollars/);
	const ref = `j${(await now())?.madeBy}`;
	await tap(over?.id ?? 0, `tg-jobs:keep:${ref}`);
	assert.equal((await now())?.watch?.until, T0 + 15 * DAY);
	await start(() => T0 + 15 * DAY);
	await waitFor(() => said(/⌛ Stopped/).length === 1);
	await start(() => T0 + 23 * DAY);
	await waitFor(async () => (await now()) === undefined);
});

test("watch: plain messages name the commands, and a finished watch's name can be used again", async () => {
	const { start, watch, page, now, prepare, said, say } = await watching({ TELEGRAM_RICH: "never" });
	await start(() => T0);
	await prepare();
	await watch();
	await waitFor(() => said(/\/jobs delete air/).length === 1);
	assert.match(await watch(), /already a job air/);
	await page("190");
	await say("/jobs run air");
	await waitFor(() => said(/🎯 Found a laptop under 200[\s\S]*\/jobs keep air/).length === 1);
	const first = (await now())?.madeBy;
	await page("250");
	assert.match(await watch(), /^Watching/);
	assert.notEqual((await now())?.madeBy, first);
});

test("watch: a time missed while the bot was off gets a last look, and that hit is told", async () => {
	const { start, watch, page, prepare, said } = await watching();
	await start(() => T0);
	await prepare();
	await watch();
	await waitFor(() => said(/Watching for/).length === 1);
	await page("190");
	await start(() => T0 + 3 * 24 * 60 * MINUTE);
	await waitFor(() => said(/🎯 Found[\s\S]*190 dollars/).length === 1);
	assert.equal(said(/⌛/).length, 0);
});

test("watch: the end says when the hit was still there, or when nobody could look", async () => {
	const { start, watch, page, now, prepare, said, tap } = await watching();
	const DAY = 24 * 60 * MINUTE;
	await start(() => T0);
	await prepare();
	await watch({ cron: "0 0 1 * *", days: 30 });
	const ref = `j${(await now())?.madeBy}`;
	await page("190");
	const menu = (await waitFor(() => said(/Watching for/)[0])).id;
	await tap(menu, `tg-jobs:run:${ref}`);
	await waitFor(() => said(/🎯 Found/).length > 0);
	await tap(menu, `tg-jobs:keep:${ref}`);
	const first = (await now())?.next ?? 0;
	await start(() => first);
	await waitFor(async () => (await now())?.runs.length === 2);
	const second = (await now())?.next ?? 0;
	assert.equal(second, T0 + 30 * DAY, "it looks on its last day, not at the next time of a sparse schedule");
	await start(() => second);
	await waitFor(() => said(/⌛[\s\S]*still reads the same as when I told you/).length === 1);
	await tap(menu, `tg-jobs:keep:${ref}`);
	await page("Access denied");
	const { next: again = 0, watch: kept } = (await now()) ?? {};
	assert.ok((kept?.until ?? 0) >= again, "at least one more check");
	await start(() => again);
	await waitFor(() => said(/⌛[\s\S]*couldn't read the page at the end/).length === 1);
});

test("watch: waiting for other watches is not a miss, and it tries again soon", async () => {
	const { start, watch, now, prepare, runs, woke, work } = await watching();
	await start(() => T0);
	await prepare();
	await watch();
	/** A lock that is never free. */
	await writeFile(join(work, "check.sh"), "exit 75");
	await start(() => T0 + 30 * MINUTE);
	await runs("air", 1);
	assert.equal((await now())?.watch?.misses, 1, "a script's own exit code 75 is a failure like any other");
	assert.equal(woke().length, 0);
});

test("the memory index is read for the prompt, but a link out of the workspace is not followed", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const work = join(dir, "work");
	assert.match(await readMemoryIndex(work), /no memory\/README\.md yet/);
	await mkdir(join(work, "memory"), { recursive: true });
	await writeFile(join(dir, "auth.json"), "secret");
	await symlink(join(dir, "auth.json"), join(work, "memory", "README.md"));
	assert.doesNotMatch(await readMemoryIndex(work), /secret/);
	await mkdir(join(dir, "w2", "memory"), { recursive: true });
	await writeFile(join(dir, "w2", "memory", "README.md"), "people.md: who is who\n");
	assert.equal(await readMemoryIndex(join(dir, "w2")), "people.md: who is who");
});

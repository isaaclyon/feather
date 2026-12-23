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
import { textUpdate } from "../helpers/updates.ts";

const TZ = "America/Denver";
const MINUTE = 60_000;
/** Mon 2026-10-12 08:00 in Denver. */
const T0 = Date.UTC(2026, 9, 12, 14, 0);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One chat over several bot starts, each with its own clock. The model echoes wakes as `Woke: …`. */
async function room() {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const work = join(dir, "work");
	const results: string[] = [];
	let running: TestAgent | undefined;
	let id = 1;
	const stop = async () => {
		await running?.close();
		running = undefined;
	};
	cleanups.push(stop);
	const start = async (now: () => number) => {
		await stop();
		const faux = newFaux();
		const step: FauxResponseFactory = (context) => {
			const last = context.messages.at(-1);
			const text = textOf(last as never);
			if (last?.role === "toolResult") {
				results.push(text);
				return fauxAssistantMessage(`Done ${results.length}`);
			}
			if (text.startsWith("[job"))
				return fauxAssistantMessage(text.includes("over budget") ? "🔇 over budget" : `Woke: ${text}`);
			return toolCall("job", JSON.parse(text));
		};
		faux.setResponses(Array.from({ length: 40 }, () => step));
		running = await startTestAgent({
			dir,
			faux,
			port,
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
	return { port, work, start, stop, job, stored, runs, woke };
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
	assert.match(woke()[0] ?? "", /could not be sent; pass it on:\s+In stock/);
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

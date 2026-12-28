import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describeSchedule } from "../../src/web/schedule.ts";
import { newFaux, tempDir } from "../helpers/agent.ts";
import { startWeb, until } from "./start.ts";

test("a schedule is described in words, or shown as it is", () => {
	const say = (cron: string) => describeSchedule({ cron, tz: "UTC" });
	assert.equal(say("0 7 * * mon-fri"), "Weekdays at 7:00 AM");
	assert.equal(say("30 18 * * 0"), "Sundays at 6:30 PM");
	assert.equal(say("0 9 * * *"), "Every day at 9:00 AM");
	assert.equal(say("0 8,20 * * 1,4"), "Mondays and Thursdays at 8:00 AM and 8:00 PM");
	assert.equal(say("*/30 * * * *"), "Every 30 minutes");
	assert.equal(say("*/15 9-17 * * 1-5"), "Every 15 minutes from 9:00 AM to 5:45 PM, weekdays");
	assert.equal(say("0 */2 * * *"), "Every 2 hours");
	assert.equal(say("0 9 1 * *"), "Monthly on the 1st at 9:00 AM");
	for (const odd of ["0 9 */4 * *", "0 9 1 1 *", "0 9 13 * 5", "5,17 * * * *", "0 1,2,3,5,8 * * *"])
		assert.equal(say(odd), `On the schedule ${odd}`);
	assert.match(describeSchedule({ next: Date.UTC(2027, 2, 6, 9), tz: "UTC" }), /^Once, .*2027.*9/);
});

test("a stopped routine keeps its settings and schedule, and starts again; edits reschedule it", async (t) => {
	const { dir, cleanup } = await tempDir();
	const faux = newFaux();
	let clock = Date.UTC(2027, 0, 4, 6);
	const web = await startWeb(dir, faux, () => clock);
	t.after(async () => {
		await web.close();
		await cleanup();
	});
	const add = { op: "add", name: "Brief", prompt: "Say what matters", cron: "0 7 * * *" };
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("routine", add)], { stopReason: "toolUse" }),
		fauxAssistantMessage("Added."),
		fauxAssistantMessage('{"cron": "30 8 * * 1-5"}'),
		fauxAssistantMessage('{"error": "That is not a time."}'),
	]);
	const row = (title: string) => web.hub.rows().find((each) => each.title === title);
	await web.say(web.hub.rows()[0]?.id ?? "", "a brief at 7");
	const { id } = await until(() => row("Brief"));
	assert.equal(row("Brief")?.routine?.when, "Every day at 7:00 AM");
	await until(() => web.hub.rows().every((each) => each.status === "idle"));

	assert.equal((await web.post(`/api/chats/${id}/archive`)).status, 200);
	await until(() => row("Brief") === undefined);
	assert.deepEqual(web.hub.archived(), [{ id, title: "Brief", kind: "routine", when: "Every day at 7:00 AM" }]);

	// It misses its run while stopped, and does not make it up.
	const calls = faux.state.callCount;
	clock = Date.UTC(2027, 0, 5, 12);
	assert.equal((await web.post(`/api/chats/${id}/restore`)).status, 200);
	assert.equal((await until(() => row("Brief"))).routine?.next, Date.UTC(2027, 0, 6, 7));
	assert.deepEqual(web.hub.archived(), []);
	assert.equal(faux.state.callCount, calls);
	assert.equal((await web.post(`/api/chats/${id}/restore`)).status, 400);

	const read = await web.post("/api/when", { when: "weekday mornings, half past eight" });
	const found = (await read.json()) as { cron: string; when: string; next: number };
	assert.deepEqual(found, { cron: "30 8 * * 1-5", when: "Weekdays at 8:30 AM", next: Date.UTC(2027, 0, 6, 8, 30) });
	assert.equal(row("Brief")?.routine?.when, "Every day at 7:00 AM");
	const unclear = await web.post("/api/when", { when: "purple" });
	assert.equal(unclear.status, 400);
	assert.deepEqual(await unclear.json(), { error: "That is not a time." });

	const edit = { title: "Morning brief", prompt: "Two lines at most", cron: found.cron };
	assert.equal((await web.post(`/api/chats/${id}/edit`, edit)).status, 200);
	const { routine } = await until(() => row("Morning brief"));
	assert.equal(routine?.prompt, "Two lines at most");
	assert.equal(routine?.next, found.next);
	assert.equal((await web.post(`/api/chats/${id}/edit`, { cron: "61 * * * *" })).status, 400);
});

test("a routine can't come back under a name that is taken, and an archived chat comes back whole", async (t) => {
	const { dir, cleanup } = await tempDir();
	const faux = newFaux();
	const web = await startWeb(dir, faux);
	t.after(async () => {
		await web.close();
		await cleanup();
	});
	const add = { op: "add", name: "Brief", prompt: "x", cron: "0 7 * * *" };
	const use = () => fauxAssistantMessage([fauxToolCall("routine", add)], { stopReason: "toolUse" });
	faux.setResponses([use(), fauxAssistantMessage("Added."), use(), fauxAssistantMessage("Added.")]);
	const first = web.hub.rows()[0]?.id ?? "";
	const briefs = () => web.hub.rows().filter((row) => row.title === "Brief");
	await web.say(first, "one");
	const old = (await until(() => briefs()[0])).id;
	await until(() => web.hub.page(first).status === "idle");
	await web.post(`/api/chats/${old}/archive`);
	await until(() => briefs().length === 0);
	await web.say(first, "two");
	await until(() => briefs()[0]);
	const taken = await web.post(`/api/chats/${old}/restore`);
	assert.equal(taken.status, 400);
	assert.match(((await taken.json()) as { error: string }).error, /another routine named Brief/);
	assert.equal(web.hub.archived()[0]?.kind, "routine");

	await until(() => web.hub.page(first).status === "idle");
	const before = web.hub.page(first).messages.length;
	await web.post(`/api/chats/${first}/archive`);
	assert.throws(() => web.hub.page(first));
	await web.post(`/api/chats/${first}/restore`);
	assert.equal(web.hub.page(first).messages.length, before);
});

test("the list carries an open question, and another app hears the alerts", async (t) => {
	const { dir, cleanup } = await tempDir();
	const faux = newFaux();
	const web = await startWeb(dir, faux);
	t.after(async () => {
		await web.close();
		await cleanup();
	});
	const ask = { question: "Which one?", options: ["Lasagna", "Short ribs"] };
	faux.setResponses([fauxAssistantMessage([fauxToolCall("ask", ask)], { stopReason: "toolUse" })]);
	const res = await fetch(`${web.base}/api/alerts`, { headers: { cookie: "feather_key=test-key" } });
	const reader = res.body?.pipeThrough(new TextDecoderStream()).getReader();
	const { id = "" } = web.hub.rows()[0] ?? {};
	await web.say(id, "dinner");
	const row = await until(() => web.hub.rows().find((each) => each.ask !== null));
	assert.deepEqual(row.ask, ask);
	let heard = "";
	while (!heard.includes("event: alert")) heard += (await reader?.read())?.value ?? "";
	assert.match(heard, /"body":"Which one\?"/);
	assert.equal((await fetch(`${web.base}/api/alerts`)).status, 401);
});

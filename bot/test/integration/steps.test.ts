import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { type FauxProviderHandle, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { LiveState } from "@earendil-works/pi-durable";
import { endLine, StepLog, stopTarget } from "../../src/delivery/steps.ts";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

process.env.PI_INDICATOR_STYLE = "steps";
const RICH = { TELEGRAM_RICH: "auto" };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(faux: FauxProviderHandle, port = new FakeTelegram()) {
	const { dir, cleanup } = await tempDir();
	const t = await startTestAgent({ dir, faux, port, config: RICH });
	cleanups.push(cleanup, () => t.close());
	return { t, port, dir };
}

const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
const noArgs = async () => undefined;
const texts = (port: FakeTelegram) => port.created(CHAT).map((m) => m.text);
const live = (calls: [string, string, object][]) =>
	({
		tools: [{ callId: "s", name: "codemode", status: "running" }],
		nestedTools: calls.map(([callId, name, args]) => ({ callId, name, arguments: args, status: "running" })),
	}) as unknown as LiveState;

test("steps: newest first, repeats on one line, older ones only counted, each call once", async () => {
	const log = new StepLog();
	const calls: [string, string, object][] = [1, 2, 3, 4, 5, 6].map((n) => [`s/${n}`, "bash", { command: `c${n}` }]);
	await log.update(live(calls), noArgs);
	calls.push(["s/7", "browser", { args: ["click", "@e1"] }], ["s/8", "browser", { args: ["click", "@e2"] }]);
	await log.update(live(calls), noArgs);
	const shown = "🌐 Clicking on the page ×2\n⚙️ bash: c6\n⚙️ bash: c5\n⚙️ bash: c4\n⚙️ bash: c3\n+ 2 earlier steps";
	assert.equal(log.render(), shown);
	const restored = new StepLog(log.state(1, 0));
	await restored.update(live(calls), noArgs);
	assert.equal(restored.render(), shown, "a restart counts nothing twice");
	assert.equal(new StepLog().count, 0);
});

test("steps: a script alone is no step; the end line; the Stop button's data", async () => {
	const log = new StepLog();
	await log.update(live([]), noArgs);
	assert.equal(log.count, 0);
	assert.equal(endLine("done", 20, 100_000), "✓ 20 steps · 1m 40s");
	assert.equal(endLine("stopped", 1, 200), "⏹ Stopped after 1 step · 1s");
	assert.equal(stopTarget("run:stop:12"), 12);
	assert.equal(stopTarget("run:stop:x"), undefined);
	assert.equal(stopTarget("Yes"), undefined);
});

test("steps: one silent message edited in place, then one line; the answer is a new message", async () => {
	const faux = newFaux();
	faux.setResponses([bash("sleep 0.3; echo one"), bash("sleep 0.3; echo two"), fauxAssistantMessage("All done")]);
	const { t, port } = await setup(faux);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
	await waitFor(() => texts(port).includes("All done"));
	const [steps, answer] = port.created(CHAT);
	assert.match(steps?.text ?? "", /^✓ 2 steps · \d+s$/);
	assert.equal(answer?.replyTo, 1);
	assert.equal(port.created(CHAT).length, 2);
	assert.equal(port.count("sendDraft"), 0);
	const sent = port.calls.find((call) => call.method === "sendMessage");
	assert.equal(sent?.options?.silent, true);
	assert.match(sent?.options?.button?.data ?? "", /^run:stop:\d+$/);
	assert.ok(port.calls.some((call) => call.text === "⚙️ bash: sleep 0.3; echo two\n⚙️ bash: sleep 0.3; echo one"));
	assert.equal(port.calls.findLast((call) => call.method === "editMessageText")?.options?.button, undefined);
});

test("steps: an answer without tools has no steps message", async () => {
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage("Hi")]);
	const { t, port } = await setup(faux);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "hello"));
	await waitFor(() => t.logs.some((line) => line.includes("info delivered")));
	assert.deepEqual(texts(port), ["Hi"]);
	assert.equal(port.count("sendDraft"), 0);
});

test("steps: the Stop button ends the run; a late tap does nothing", async () => {
	const faux = newFaux();
	faux.setResponses([bash("sleep 30"), fauxAssistantMessage("never")]);
	const { t, port } = await setup(faux);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
	const steps = await waitFor(() => port.created(CHAT)[0]);
	const data = port.calls.find((call) => call.method === "sendMessage")?.options?.button?.data ?? "";
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, steps.id, data));
	await waitFor(() => texts(port).includes("Stopped.") && steps.text.startsWith("⏹ Stopped after 1 step"));
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, steps.id, data));
	assert.ok(t.logs.some((line) => line.includes("draft_stop_idle_ignored")));
	assert.equal(port.answeredQueries.length, 2);
	assert.equal(faux.state.callCount, 1, "a tap is never the user's next message");
});

test("steps: a refused last edit is made again after the answer", async () => {
	const faux = newFaux();
	faux.setResponses([bash("echo hi"), fauxAssistantMessage("Answer")]);
	const port = new FakeTelegram();
	port.use((call) => {
		if (call.method === "editMessageText" && call.text?.startsWith("✓") && call.options?.fast === true)
			throw new TelegramApiError("editMessageText", 429, "Too Many Requests", 1);
	});
	const { t } = await setup(faux, port);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
	await waitFor(() => t.logs.some((line) => line.includes("info delivered")));
	assert.match(texts(port)[0] ?? "", /^✓ 1 step · /);
	assert.equal(texts(port)[1], "Answer");
});

test("steps: a restart keeps the same message", async () => {
	const port = new FakeTelegram();
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const slow = newFaux({ tokensPerSecond: 20 });
	slow.setResponses([bash("echo hi"), fauxAssistantMessage("word ".repeat(600))]);
	const first = await startTestAgent({ dir, faux: slow, port, config: RICH });
	await first.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
	await waitFor(() => port.created(CHAT).length === 1 && slow.state.callCount === 2);
	await first.close();
	assert.equal(texts(port)[0], "⚙️ bash: echo hi", "closing does not end the list");
	const fast = newFaux();
	fast.setResponses([fauxAssistantMessage("Resumed")]);
	const second = await startTestAgent({ dir, faux: fast, port, config: RICH });
	cleanups.push(() => second.close());
	await waitFor(() => texts(port).includes("Resumed"));
	assert.match(texts(port)[0] ?? "", /^✓ 1 step · /);
	assert.equal(port.created(CHAT).length, 2);
});

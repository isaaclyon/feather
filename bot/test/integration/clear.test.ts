import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { CLEARED, deleteBack, TOPICS_KEPT } from "../../src/channel/commands/clear.ts";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { sleep, waitFor } from "../helpers/env.ts";
import { blockUntilAborted, FakeTelegram } from "../helpers/fake-telegram.ts";
import { photoUpdate, textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(answers: string[]) {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const faux = newFaux();
	const seen: string[] = [];
	faux.setResponses(
		answers.map((answer) => (context: unknown) => {
			seen.push(JSON.stringify(context));
			return fauxAssistantMessage(answer);
		}),
	);
	const t = await startTestAgent({ dir, faux, port });
	cleanups.push(cleanup, () => t.close());
	return { t, port, seen };
}

/** A Telegram that refuses a call naming one of `refused`; returns the ids it deleted. */
function refusing(refused: (id: number) => boolean) {
	const port = new FakeTelegram();
	const deleted: number[] = [];
	port.use((call) => {
		const ids = (call.text ?? "").split(",").map(Number);
		assert.ok(ids.length <= 100);
		if (ids.some(refused)) throw new TelegramApiError("deleteMessages", 400, "Bad Request: can't be deleted");
		deleted.push(...ids);
	});
	return { rt: { port, log: { warn() {} } as never }, port, deleted };
}

test("/clear deletes the chat's messages and starts a fresh context; a redelivery does nothing", async () => {
	const { t, port, seen } = await setup(["noted", "fresh"]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "remember 42"));
	await waitFor(() => port.textsIn(CHAT).includes("noted"));
	const clear = textUpdate(CHAT, 2, "/clear");
	await t.agent.channel.handleUpdate(clear);
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith(CLEARED.all)));
	assert.equal(port.created(CHAT).length, 1, "only the confirmation is left");
	assert.equal(port.created(CHAT)[0]?.replyTo, undefined);
	const calls = port.count("deleteMessages");
	assert.equal(calls, 10);
	await t.agent.channel.handleUpdate(clear);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "what was it?"));
	await waitFor(() => port.textsIn(CHAT).includes("fresh"));
	assert.ok(!(seen[1] ?? "").includes("remember 42"));
	assert.equal(port.count("deleteMessages"), calls);
});

test("/clear in a chat with topics deletes nothing", async () => {
	const { t, port } = await setup(["in topic"]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "hi", { threadId: 7 }));
	await waitFor(() => port.textsIn(CHAT).includes("in topic"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1500, "/clear"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes(TOPICS_KEPT)));
	assert.equal(port.count("deleteMessages"), 0);
	assert.ok(port.textsIn(CHAT).includes("in topic"));
});

test("deleteBack: everything newer than the 48 hours goes, in few calls", async () => {
	const { rt, port, deleted } = refusing((id) => id <= 337);
	assert.equal(await deleteBack(rt, CHAT, 1000), "refused");
	assert.deepEqual(
		deleted,
		Array.from({ length: 1000 - 337 }, (_, i) => 1000 - i),
	);
	assert.ok(port.count("deleteMessages") < 40);
});

test("deleteBack: one message Telegram refuses does not keep the older ones", async () => {
	const { rt, deleted } = refusing((id) => id === 250);
	assert.equal(await deleteBack(rt, CHAT, 300), "refused");
	assert.equal(deleted.length, 299);
});

test("deleteBack: another failure stops it", async () => {
	const port = new FakeTelegram();
	port.use(() => {
		throw new TelegramApiError("deleteMessages", 429, "Too Many Requests", 60);
	});
	assert.equal(await deleteBack({ port, log: { warn() {} } as never }, CHAT, 300), "failed");
	assert.equal(port.count("deleteMessages"), 1);
});

test("deleteBack: a chat that may go back further is not called cleared", async () => {
	const { rt, deleted } = refusing(() => false);
	assert.equal(await deleteBack(rt, CHAT, 5000), "limit");
	assert.equal(deleted.length, 2000);
});

const LONG = Array.from({ length: 50 }, (_, i) => `Block ${i} ${"z".repeat(200)}`).join("\n\n");

/** Runs /clear while the second message of a long answer is being sent; `hold` is what Telegram does with that one. */
async function clearMidAnswer(hold: (signal: AbortSignal | undefined) => Promise<void>) {
	const { t, port } = await setup([LONG, "fresh"]);
	let sends = 0;
	port.use((call, signal) => {
		if (call.method !== "sendMessage" || !call.text?.includes("Block")) return;
		sends += 1;
		if (sends === 2) return hold(signal);
	});
	// The fake's own ids start at 1000, so all of the answer is newer than the command here.
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
	await waitFor(() => sends === 2);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/clear"));
	await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("New context")), { timeoutMs: 15_000 });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "hi"));
	await waitFor(() => port.textsIn(CHAT).includes("fresh"));
	assert.equal(sends, 2, "the rest of the answer is not sent");
	return port.textsIn(CHAT);
}

test("/clear lets the message being sent arrive, deletes it too, and stops the rest of the answer", async () => {
	const texts = await clearMidAnswer(() => sleep(300));
	assert.equal(texts.length, 2, "the confirmation and the new answer");
	assert.ok(texts[0]?.startsWith(CLEARED.all));
});

test("/clear cuts off a send that hangs, and says that something may be left", async () => {
	const texts = await clearMidAnswer(blockUntilAborted);
	assert.equal(texts.length, 2);
	assert.ok(texts[0]?.startsWith(CLEARED.failed));
});

test("/clear deletes a steps message newer than the command, but not what the user sent since", async () => {
	process.env.PI_INDICATOR_STYLE = "steps";
	try {
		const { dir, cleanup } = await tempDir();
		const port = new FakeTelegram();
		const faux = newFaux();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("second"),
		]);
		const t = await startTestAgent({ dir, faux, port, config: { TELEGRAM_RICH: "auto" } });
		cleanups.push(cleanup, () => t.close());
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
		const steps = await waitFor(() => port.created(CHAT)[0]);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		port.use((call) => (call.text === "Clearing…" ? held : undefined));
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/clear"));
		await waitFor(() => port.calls.some((call) => call.text === "Clearing…"));
		// The user's next message has an id between the steps message and the notice.
		const next = steps.id + 1;
		await t.agent.channel.handleUpdate(textUpdate(CHAT, next, "next"));
		await waitFor(() => port.textsIn(CHAT).includes("second"));
		release();
		await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith(CLEARED.all)));
		assert.equal(port.messages.has(steps.id), false);
		assert.ok(port.textsIn(CHAT).includes("second"));
		const deleted = port.calls
			.filter((call) => call.method === "deleteMessages")
			.flatMap((call) => call.text?.split(","));
		assert.ok(!deleted.includes(String(next)));
	} finally {
		delete process.env.PI_INDICATOR_STYLE;
	}
});

test("/clear keeps a photo sent after it that is still downloading", async () => {
	const { t, port } = await setup(["first", "nice photo"]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
	const first = await waitFor(() => port.created(CHAT)[0]);
	await waitFor(() => t.logs.some((line) => line.includes("info delivered")));
	let notice = () => {};
	let download = () => {};
	const noticeHeld = new Promise<void>((resolve) => {
		notice = resolve;
	});
	const downloadHeld = new Promise<void>((resolve) => {
		download = resolve;
	});
	port.files.set("p", new Uint8Array([1, 2, 3]));
	port.use((call) => {
		if (call.text === "Clearing…") return noticeHeld;
		if (call.method === "getFile") return downloadHeld;
	});
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/clear"));
	await waitFor(() => port.calls.some((call) => call.text === "Clearing…"));
	// An id the fake has not given out: between the first answer and the notice in a real chat.
	await port.sendMessage(CHAT, "stands for the photo", {});
	const photo = t.agent.channel.handleUpdate(photoUpdate(CHAT, first.id + 1, "p", 3));
	await waitFor(() => port.count("getFile") === 1);
	notice();
	await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith(CLEARED.all)));
	download();
	await photo;
	assert.ok(port.messages.has(first.id + 1));
	assert.equal(port.messages.has(first.id), false);
});

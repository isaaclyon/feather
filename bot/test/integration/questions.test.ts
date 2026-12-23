import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Buttons, ChatMap } from "../../src/channel/docs.ts";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { blockUntilAborted, FakeTelegram } from "../helpers/fake-telegram.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const RICH = { TELEGRAM_RICH: "auto" };
const button = (data: string) => `<tg-button type="callback_data" data="${data}">${data}</tg-button>`;
const DAY = `Two things.\n\nWhich day?\n\n${button("Friday")}\n\n${button("Saturday")}`;
const LONG = `How long?\n\n<tg-button-row>${button("1 h")}${button("2 h")}</tg-button-row>`;
const WHERE = `Where?\n\n${button("Here")}\n\n${button("There")}`;
const ANSWER = [DAY, LONG, WHERE].join("\n\n");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const deliveries = (t: TestAgent) => t.logs.filter((line) => line.includes("info delivered"));
const delivered = (t: TestAgent) => waitFor(() => deliveries(t).length > 0, { what: "delivered" });
const isRich = (call: { method: string; options?: { rich?: boolean } }) =>
	call.method === "sendMessage" && call.options?.rich === true;

async function remembered(t: TestAgent): Promise<Record<string, string>> {
	const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
	return { ...(await t.agent.harness.snapshot(Buttons, id as never, BG))?.messages };
}

test("questions: each is its own message with its own buttons; a rate limit resends only the refused one", async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	let refusals = 1;
	port.use((call) => {
		if (isRich(call) && call.text === LONG && refusals-- > 0)
			throw new TelegramApiError("sendRichMessage", 429, "Too Many Requests", 1);
	});
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage(ANSWER), fauxAssistantMessage("Noted.")]);
	const t = await startTestAgent({ dir, faux, port, config: RICH });
	cleanups.push(cleanup, () => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 10, "plan it"));
	await delivered(t);
	const sent = port.created(CHAT);
	assert.deepEqual(
		sent.map((m) => [m.text, m.rich, m.replyTo]),
		[
			[DAY, true, 10],
			[LONG, true, undefined],
			[WHERE, true, undefined],
		],
	);
	assert.deepEqual(await remembered(t), Object.fromEntries(sent.map((m) => [String(m.id), m.text])));

	const [day, long, where] = sent.map((m) => m.id);
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, long as number, "2 h"));
	await waitFor(() => port.messages.get(long as number)?.text.includes("✅ 2 h"), { what: "marked" });
	await waitFor(async () => (await remembered(t))[String(long)]?.includes("✅ 2 h"), { what: "mark remembered" });
	assert.equal(port.messages.get(day as number)?.text, DAY);
	assert.equal(port.messages.get(where as number)?.text, WHERE);
});

test("questions: when Telegram refuses the second one, it and the rest go out as HTML labels", async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	port.use((call) => {
		if (isRich(call) && call.text === LONG) throw new TelegramApiError("sendRichMessage", 400, "Bad Request: no");
	});
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage(ANSWER)]);
	const t = await startTestAgent({ dir, faux, port, config: RICH });
	cleanups.push(cleanup, () => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 10, "plan it"));
	await delivered(t);
	const [day, rest, ...others] = port.created(CHAT);
	assert.equal(others.length, 0);
	assert.equal(day?.text, DAY);
	assert.equal(rest?.html, true);
	assert.match(rest?.text ?? "", /^How long\?\s+\[1 h\] \[2 h\]\s+Where\?\s+\[Here\]\s+\[There\]$/);
	assert.deepEqual(await remembered(t), { [String(day?.id)]: DAY });
});

test("questions: closed while the second is in flight, reopened: the first is not repeated and the third follows", async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	let blocked = false;
	const unhook = port.use((call, signal) => {
		if (!isRich(call) || call.text !== LONG) return;
		blocked = true;
		return blockUntilAborted(signal);
	});
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage(ANSWER)]);
	const first = await startTestAgent({ dir, faux, port, config: RICH });
	await first.agent.channel.handleUpdate(textUpdate(CHAT, 10, "plan it"));
	await waitFor(() => blocked, { what: "second question in flight" });
	await first.close();
	unhook();
	const second = await startTestAgent({ dir, faux: newFaux(), port, config: RICH });
	cleanups.push(() => second.close());
	await delivered(second);
	const sent = port.created(CHAT);
	// An uncertain later message is skipped, never sent twice: the delivery's rule for every chunk after the first.
	assert.deepEqual(
		sent.map((m) => m.text),
		[DAY, WHERE],
	);
	assert.ok(second.logs.some((line) => line.includes("delivery_unknown") && line.includes("chunk=1")));
	assert.deepEqual(await remembered(second), Object.fromEntries(sent.map((m) => [String(m.id), m.text])));
});

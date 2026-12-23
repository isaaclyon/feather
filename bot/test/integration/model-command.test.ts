import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { COMMANDS } from "../../src/channel/commands/list.ts";
import { ChatMap } from "../../src/channel/docs.ts";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const faux = () =>
	newFaux({
		models: [
			{ id: "faux-1", name: "Faux One", reasoning: false },
			{ id: "deep-5-5", name: "Deep 5.5", reasoning: true },
			{ id: "deep-5-6", name: "Deep 5.6", reasoning: true },
			{ id: "deep-4-5", name: "Deep 4.5", reasoning: true },
			{ id: "deep-4-5-20250101", name: "Deep dated", reasoning: true },
		],
	});

async function setup(config: Record<string, string> = {}) {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const port = new FakeTelegram();
	const provider = faux();
	const open = async () => {
		const t = await startTestAgent({ dir, faux: provider, port, config });
		let closed = false;
		const close = async () => {
			if (!closed) await t.close();
			closed = true;
		};
		cleanups.push(close);
		return { ...t, close };
	};
	return { port, provider, open };
}

async function agentOf(t: TestAgent) {
	const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
	const agent = await (await t.agent.harness.conversation(id as never, BG))?.agent(BG);
	return [agent?.model?.modelId, agent?.thinkingLevel];
}

test("/model and /thinking switch by name, and the choice survives /new and a restart", async () => {
	const { port, provider, open } = await setup();
	let t = await open();
	let id = 1;
	const say = async (text: string) => {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, id++, text));
		return port.textsIn(CHAT).at(-1) ?? "";
	};
	assert.match(await say("/model deep 5.6"), /Now using Deep 5\.6, thinking off/);
	assert.match(await say("/thinking HIGH"), /thinking high/);
	assert.match(await say("/thinking loads"), /supports: off, .*high/);
	assert.match(await say("/model nothing"), /No available model matches "nothing"/);
	await say("/new");
	assert.deepEqual(await agentOf(t), ["deep-5-6", "high"]);
	await t.close();
	t = await open();
	assert.deepEqual(await agentOf(t), ["deep-5-6", "high"]);
	const used: string[] = [];
	provider.setResponses([
		(_context, _options, _state, model) => {
			used.push(model.id);
			return fauxAssistantMessage("answered");
		},
	]);
	await say("hi");
	await waitFor(() => port.textsIn(CHAT).includes("answered"));
	assert.deepEqual(used, ["deep-5-6"]);
	assert.match(await say("/model faux-1"), /Faux One, thinking off/, "no thinking on this model");
	await say("/model deep-5-5");
	assert.deepEqual(await agentOf(t), ["deep-5-5", "high"], "the asked level returns");
	await say("/model default");
	await say("/thinking default");
	assert.deepEqual(await agentOf(t), ["faux-1", "off"]);
});

test("the choice wins over the fallback chain", async () => {
	const { port, provider, open } = await setup({ PI_FALLBACK_MODELS: "faux/deep-5-5@low" });
	const t = await open();
	const used: string[] = [];
	provider.setResponses([
		(_context, _options, _state, model) => {
			used.push(model.id);
			return fauxAssistantMessage("answered");
		},
	]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model deep-5-6"));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "hi"));
	await waitFor(() => port.textsIn(CHAT).includes("answered"));
	assert.deepEqual(used, ["deep-5-6"]);
});

test("the menus have buttons; a tap switches, marks the choice and is not sent to the model", async () => {
	const { port, provider, open } = await setup({ TELEGRAM_RICH: "auto" });
	const t = await open();
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model"));
	const menu = port.created(CHAT).at(-1);
	assert.ok(menu?.rich);
	assert.match(menu.text, />✓ Faux One</);
	assert.match(menu.text, /data="tg-model:faux\/deep-5-6">Deep 5\.6</);
	assert.doesNotMatch(menu.text, /Deep 4\.5|Deep dated/, "only the newest two of a family");
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, menu.id, "tg-model:faux/deep-5-6"));
	assert.match(port.messages.get(menu.id)?.text ?? "", />✓ Deep 5\.6</);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/thinking"));
	const levels = port.created(CHAT).at(-1);
	assert.match(levels?.text ?? "", />✓ off</);
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, levels?.id ?? 0, "tg-thinking:medium"));
	assert.match(port.messages.get(levels?.id ?? 0)?.text ?? "", />✓ medium</);
	assert.deepEqual(await agentOf(t), ["deep-5-6", "medium"]);
	assert.equal(provider.state.callCount, 0);
	assert.ok(["model", "thinking"].every((name) => COMMANDS.some((each) => each.command === name)));
});

test("a refused rich menu is sent as commands to type", async () => {
	const { port, open } = await setup({ TELEGRAM_RICH: "auto" });
	const t = await open();
	port.use((call) => {
		if (call.options?.rich === true) throw new TelegramApiError("sendRichMessage", 400, "Bad Request: RICH_INVALID");
	});
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model"));
	assert.match(port.textsIn(CHAT).at(-1) ?? "", /\/model faux\/faux-1 ✓/);
});

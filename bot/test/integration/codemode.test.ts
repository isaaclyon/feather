import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ChatMap } from "../../src/channel/docs.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastToolResult, toolCall } from "../helpers/faux-steps.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Run one script as the model would; `result` is what the model gets back. */
async function run(code: string, config: Record<string, string> = {}) {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const faux = newFaux();
	const port = new FakeTelegram();
	const seen: { result?: string } = {};
	faux.setResponses([
		toolCall("codemode", { code }),
		(context) => {
			seen.result = JSON.stringify(lastToolResult(context.messages)?.content);
			return fauxAssistantMessage("finished");
		},
	]);
	const t = await startTestAgent({ dir, faux, port, config });
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
	const done = () => waitFor(() => port.textsIn(CHAT).includes("finished"), { what: "finished" });
	return { t, port, seen, done, work: join(dir, "work") };
}

test("a script calls the workspace tools; only its output reaches the model, beside the normal tools", async () => {
	const { t, seen, done, work } = await run(`
		await tools.write({ path: "a.txt", content: "hidden-from-the-model" });
		const results = await Promise.all([1, 2, 3].map((n) => tools.bash({ command: "echo $((" + n + " * 7))" })));
		const text = await tools.read({ path: "a.txt" });
		console.log(results.map((r) => r.output.trim()).join("-"), String(text).length > 0);
	`);
	await done();
	assert.match(seen.result ?? "", /7-14-21 true/);
	assert.doesNotMatch(seen.result ?? "", /hidden-from-the-model/);
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "hidden-from-the-model");
	const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
	const agent = await (await t.agent.harness.conversation(id as never, BG))?.agent(BG);
	const offered = agent?.tools.map((tool) => tool.name) ?? [];
	for (const name of ["codemode", "read", "write", "edit", "bash"]) assert.ok(offered.includes(name), name);
});

test("a script has no way out except the tools", async () => {
	const { seen, done } = await run(
		`console.log([typeof process, typeof require, typeof fetch, typeof models].join(","));`,
	);
	await done();
	assert.match(seen.result ?? "", /undefined,undefined,undefined,undefined/);
});

test("ask_approval inside a script waits for the owner's tap", async () => {
	const { t, port, seen, done } = await run(
		`const answer = await tools.ask_approval({ question: "Delete it?" }); console.log("owner said", answer);`,
		{ PI_PLUGINS: "approval", TELEGRAM_RICH: "auto" },
	);
	const gate = await waitFor(() => port.created(CHAT).find((m) => m.text.includes("Delete it?")));
	assert.equal(seen.result, undefined, "nothing continues before the tap");
	const data = /data="([^"]+)"/.exec(gate.text)?.[1] ?? "";
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, gate.id, data));
	await done();
	assert.match(seen.result ?? "", /owner said.*approved/i);
});

test("a script that reads an image is told to call read directly", async () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
	const { seen, done, t } = await run(`
		await tools.bash({ command: "echo ${png} | base64 -d > a.png" });
		console.log(JSON.stringify(await tools.read({ path: "a.png" })));
	`);
	await done();
	assert.match(seen.result ?? "", /call read directly, outside a script/);
	assert.ok(!t.logs.some((line) => line.includes("structuredOutput")));
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PLAIN } from "../../src/channel/menu.ts";
import { CROWDED, linkOf, oneAtATime, parseReading, webLink } from "../../src/jobs/watch.ts";
import { startWatch } from "../../src/jobs/watch-tool.ts";
import { createGrammyPort } from "../../src/telegram/grammy-port.ts";

test("a reading is the last line, and anything unclear is not one", () => {
	assert.deepEqual(parseReading('log\n{"found":false,"now":" full \\n today "}\n'), {
		found: false,
		now: "full today",
	});
	for (const bad of [
		"",
		"null",
		"[]",
		"found",
		'{"found":"no","now":"x"}',
		'{"found":true}',
		'{"found":true,"now":" "}',
	])
		assert.equal(parseReading(bad), undefined, bad);
	assert.equal(parseReading('{"found":true,"now":"x","link":"javascript:1"}')?.link, undefined);
});

test("a script's link is used only on the watched site", () => {
	const watch = { link: "https://a.example/x" };
	assert.equal(linkOf(watch, { found: true, now: "", link: "https://a.example/y" }), "https://a.example/y");
	assert.equal(linkOf(watch, { found: true, now: "", link: "https://a.example.evil/y" }), watch.link);
	assert.equal(linkOf(watch, { found: true, now: "" }), watch.link);
	assert.equal(webLink("file:///etc/passwd"), undefined);
});

test("a call repeated after a restart reports the watch it stored, without running anything", async () => {
	const none = () => assert.fail("nothing is to run or be stored");
	const args = { name: "air", what: "a laptop", command: "x", link: "https://a.example/", cron: "0 * * * *" };
	const said = await startWatch(
		args,
		{ taskId: 7 } as never,
		{} as never,
		{ run: none, now: () => 0, tz: "UTC" },
		{ mine: async (madeBy) => ({ madeBy, watch: { last: { at: 0, now: "250 dollars" } } }) as never, create: none },
	);
	assert.match(said, /^Watching[\s\S]*250 dollars/);
});

test("only a lock that was not free counts as crowded", () => {
	const code = (command: string, path = process.env.PATH) =>
		`exit code ${spawnSync("/bin/bash", ["-c", oneAtATime(command)], { env: { PATH: path } }).status}`;
	assert.equal(code("exit 0"), "exit code 0");
	assert.equal(code("exit 3"), "exit code 3");
	assert.equal(code("exit 75"), "exit code 1");
	const dir = mkdtempSync(join(tmpdir(), "flock-"));
	writeFileSync(join(dir, "flock"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	assert.equal(code("exit 0", `${dir}:${process.env.PATH}`), CROWDED);
	rmSync(dir, { recursive: true });
});

test("text from a website does not become a link, a mention or a command", async () => {
	const text = PLAIN.text("$849 see https://evil.example/pay or @evilbot /jobs");
	assert.doesNotMatch(text, /https:\/\/|evil\.example|@evilbot|\/jobs/);
	assert.equal(text.replaceAll("\u2060", ""), "$849 see https://evil.example/pay or @evilbot /jobs");
	const sent: Record<string, unknown>[] = [];
	const api = {
		sendRichMessage: async (_chat: number, content: Record<string, unknown>) => ({ message_id: sent.push(content) }),
		editMessageText: async (_chat: number, _id: number, content: Record<string, unknown>) => void sent.push(content),
	};
	const port = createGrammyPort({ token: "1:a", apiRoot: "http://localhost", api: api as never });
	await port.sendMessage(1, "x", { rich: true, literal: true });
	await port.editMessageText(1, 1, "x", { rich: true, literal: true });
	await port.sendMessage(1, "x", { rich: true });
	assert.deepEqual(
		sent.map((each) => each.skip_entity_detection),
		[true, true, undefined],
	);
});

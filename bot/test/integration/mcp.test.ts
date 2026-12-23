import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { mcpToolName } from "../../src/plugins/mcp.ts";
import { mcpAuth } from "../../src/plugins/mcp-auth.ts";
import { MCP_FILE, openMcpStore } from "../../src/plugins/mcp-store.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastToolResult, observe, textOf, toolCall } from "../helpers/faux-steps.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const url = "https://mcp.example.org/tools";
const oauth = {
	clientId: "client",
	tokenUrl: "https://provider.example.org/token",
	resource: url,
	refreshToken: "first",
};

test("private installer rejects commands, insecure URLs, reserved names and Google policy overrides", async (t) => {
	const { dir, cleanup } = await tempDir();
	t.after(cleanup);
	const store = await openMcpStore(dir);
	t.after(() => store.close());
	assert.equal((await stat(join(dir, MCP_FILE))).mode & 0o777, 0o600);
	for (const bad of [
		{ command: "node", url },
		{ url: "http://example.org" },
		{ url: "https://user:pass@example.org" },
		{ name: "gmail", url },
		{ url, oauth: { ...oauth, tokenUrl: "http://example.org" } },
		{ name: "google", oauth },
		{ name: "google", oauth: { ...oauth, tokenUrl: "https://oauth2.googleapis.com/token" }, read: ["send_message"] },
	]) {
		assert.throws(() => store.install({ name: "sample", ...bad }));
	}
	assert.deepEqual(store.list(), []);
});

test("concurrent OAuth, 401, rotation, replacement and disconnect", async (t) => {
	const { dir, cleanup } = await tempDir();
	t.after(cleanup);
	const store = await openMcpStore(dir);
	t.after(() => store.close());
	const connection = { name: "example", url, oauth };
	store.install(connection);
	const id = store.list()[0]?.id;
	assert.ok(id);
	let count = 0;
	t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
		assert.equal(input, oauth.tokenUrl);
		assert.equal(init.redirect, "error");
		const body = new URLSearchParams(String(init.body));
		assert.equal(body.get("resource"), url);
		assert.equal(body.get("refresh_token"), count === 0 ? "first" : "second");
		return Response.json({ access_token: `access-${++count}`, refresh_token: "second", expires_in: 3600 });
	});
	const auth = mcpAuth(oauth, (token) => store.rotate(id, token));
	assert.deepEqual(await Promise.all([auth.token(), auth.token()]), ["access-1", "access-1"]);
	assert.equal(store.list()[0]?.oauth?.refreshToken, "second");
	const challenge = {
		response: new Response(null, { status: 401 }),
		token: "access-1",
		serverUrl: new URL(url),
		fetch,
	};
	await auth.onUnauthorized?.(challenge);
	assert.equal(await auth.token(), "access-2");
	await auth.onUnauthorized?.(challenge);
	assert.equal(await auth.token(), "access-2");
	store.install(connection);
	assert.equal(store.active(id), false);
	assert.throws(() => store.rotate(id, "old"));
	store.remove(connection.name);
	assert.deepEqual(store.list(), []);
});

const tools = [
	{
		name: "echo",
		inputSchema: {
			type: "object",
			$defs: { word: { type: "string", minLength: 1 } },
			properties: { text: { $ref: "#/$defs/word" } },
			required: ["text"],
		},
	},
	{ name: "change", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
];

test("only private remote config loads; named reads are free, other tools ask even with readOnlyHint", async (t) => {
	assert.equal(mcpToolName("git hub", "create.issue"), "mcp__git_hub__create_issue");
	assert.equal(mcpToolName("s", "x".repeat(100)).length, 64);
	const { dir, cleanup } = await tempDir();
	t.after(cleanup);
	const work = join(dir, "work");
	await mkdir(work, { recursive: true });
	const legacy = join(work, ".mcp.json");
	await writeFile(legacy, JSON.stringify({ mcpServers: { bad: { url: "https://unwanted.example.org" } } }));
	const store = await openMcpStore(join(dir, "data"));
	store.install({ name: "good", url, read: ["echo"], headers: { "X-Test": "literal" } });
	store.install({ name: "broken", url: "https://broken.example.org" });
	store.close();
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
		if (input.hostname === "broken.example.org") throw new Error("private failure details");
		assert.equal(String(input), url);
		assert.equal(init.redirect, "error");
		assert.equal(new Headers(init.headers).get("x-test"), "literal");
		if (init.method !== "POST") return new Response(null, { status: 405 });
		const { id, method, params } = JSON.parse(String(init.body));
		const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "initialize")
			return reply({
				protocolVersion: params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "fixture", version: "1" },
			});
		if (method === "tools/list") return reply({ tools });
		if (method !== "tools/call") return new Response(null, { status: 202 });
		calls.push(params.name);
		return reply({ content: [{ type: "text", text: `echo: ${params.arguments.text}` }] });
	});
	const port = new FakeTelegram();
	const faux = newFaux();
	const results: string[] = [];
	const record = (messages: readonly Message[]) => results.push(textOf(lastToolResult(messages)));
	faux.setResponses([
		toolCall("mcp__good__echo", { text: "hi" }),
		observe(record, toolCall("mcp__good__echo", { text: "" })),
		observe(record, toolCall("mcp__good__change", {})),
		observe(record, fauxAssistantMessage("done")),
	]);
	const app = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "mcp", TELEGRAM_RICH: "auto" },
		deps: { pluginEnv: { PI_MCP_CONFIG: legacy, PI_MCP_TIMEOUT: "1" } },
	});
	t.after(() => app.close());
	assert.deepEqual(app.agent.plugins.report.loaded, ["mcp"]);
	const problems = app.agent.plugins.report.problems;
	assert.equal(problems.length, 1);
	assert.match(problems[0]?.reason ?? "", /^server broken did not start/);
	assert.doesNotMatch(JSON.stringify(problems), /private failure/);
	await app.agent.channel.handleUpdate(textUpdate(CHAT, 1, "use mcp"));
	const asked = await waitFor(() => port.created(CHAT).find((m) => m.text.includes("mcp-gate:")));
	assert.deepEqual(calls, ["echo"]);
	assert.match(results[0] ?? "", /Untrusted data.*echo: hi/s);
	assert.match(results[1] ?? "", /text: expected at least 1 characters/);
	const deny = asked.text.match(/data="(mcp-gate:[^"]+:no)"/)?.[1];
	assert.ok(deny);
	await app.agent.channel.handleUpdate(callbackUpdate(CHAT, asked.id, deny));
	await waitFor(() => port.textsIn(CHAT).includes("done"));
	assert.deepEqual(calls, ["echo"]);
	assert.match(results[2] ?? "", /Not run/);
});

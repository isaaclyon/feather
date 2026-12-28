import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { openMcpStore } from "../../src/plugins/mcp-store.ts";
import { silentLogger } from "../../src/runtime/log.ts";
import { type ChatRow, Hub } from "../../src/web/hub.ts";
import { ModelLogin } from "../../src/web/model-login.ts";
import { openWebAgent } from "../../src/web/open.ts";
import type { Page } from "../../src/web/project.ts";
import { type Alert, Push } from "../../src/web/push.ts";
import { createWebServer } from "../../src/web/server.ts";
import { newFaux, tempDir } from "../helpers/agent.ts";
import { lastUserText } from "../helpers/faux-steps.ts";

const KEY = "test-key";
const PROXY = "proxy-path";
type Faux = ReturnType<typeof newFaux>;

async function startWeb(dir: string, faux: Faux, now: () => number = Date.now) {
	const models = createModels();
	models.setProvider(faux.provider);
	const agent = await openWebAgent(
		{
			provider: "faux",
			modelId: "faux-1",
			thinkingLevel: "off",
			workdir: join(dir, "work"),
			dataDir: join(dir, "data"),
			authFile: join(dir, "data", "auth.json"),
			contextCap: 150_000,
			tz: "UTC",
			localShell: true,
			env: { PATH: process.env.PATH, HOME: dir },
		},
		{ log: silentLogger, models, now },
	);
	const hub = new Hub(agent, silentLogger);
	await hub.start();
	const alerts: Alert[] = [];
	hub.onAlert = (alert) => void alerts.push(alert);
	const server = createWebServer({
		hub,
		access: { key: KEY, proxyKey: PROXY, users: ["me@example.com"], devices: ["100.64.0.1"] },
		webDir: "web",
		log: silentLogger,
		push: await Push.open(join(dir, "data"), "mailto:me@example.com", silentLogger),
		modelLogin: new ModelLogin(agent.models, "faux"),
		connections: agent.connections,
		problems: agent.problems,
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const post = (path: string, body: unknown = {}, cookie = `feather_key=${KEY}`) =>
		fetch(base + path, {
			method: "POST",
			headers: { "Content-Type": "application/json", cookie },
			body: JSON.stringify(body),
		});
	const say = async (id: string, text: string, requestId: string = crypto.randomUUID()) => {
		const res = await post(`/api/chats/${id}/messages`, { text, requestId });
		assert.equal(res.status, 200, await res.text());
	};
	return {
		alerts,
		hub,
		base,
		post,
		say,
		close: async () => {
			server.close();
			server.closeAllConnections();
			await hub.stop();
			await agent.close();
		},
	};
}

async function until<T>(read: () => T | undefined | false): Promise<T> {
	const end = Date.now() + 10_000;
	for (;;) {
		const value = read();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for: ${read}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

const texts = (page: Page) => page.messages.map((message) => `${message.role}: ${message.text}`);
const named = (hub: Hub, title: string): ChatRow | undefined => hub.rows().find((row) => row.title === title);
const firstId = (hub: Hub): string => hub.rows()[0]?.id ?? "";

test("the API needs the key; the app itself holds nothing private", async (t) => {
	const { dir, cleanup } = await tempDir();
	const web = await startWeb(dir, newFaux());
	t.after(async () => {
		await web.close();
		await cleanup();
	});
	assert.equal((await fetch(`${web.base}/`)).status, 200);
	assert.equal((await fetch(`${web.base}/..%2fpackage.json`)).status, 404);
	assert.equal((await fetch(`${web.base}/api/events`)).status, 401);
	assert.equal((await web.post("/api/chats", {}, "")).status, 401);
	assert.equal((await web.post("/api/login", { key: "wrong" }, "")).status, 401);
	const login = await web.post("/api/login", { key: KEY }, "");
	assert.match(login.headers.get("set-cookie") ?? "", /HttpOnly; SameSite=Strict/);
	const form = await fetch(`${web.base}/api/chats`, { method: "POST", headers: { cookie: `feather_key=${KEY}` } });
	assert.equal(form.status, 400);
});

test("chats keep to themselves, are named by their first message, and a resent message counts once", async (t) => {
	const { dir, cleanup } = await tempDir();
	const faux = newFaux();
	const web = await startWeb(dir, faux);
	t.after(async () => {
		await web.close();
		await cleanup();
	});
	const seen: string[][] = [];
	const answer = (messages: readonly Message[]) => {
		seen.push(messages.filter((m) => m.role === "user").map((m) => lastUserText([m])));
		return fauxAssistantMessage(`re: ${lastUserText(messages)}`);
	};
	faux.setResponses([(context) => answer(context.messages), (context) => answer(context.messages)]);
	const first = firstId(web.hub);
	await web.say(first, "about Lisbon");
	await until(() => web.hub.page(first).messages.length === 2);

	const { id } = (await (await web.post("/api/chats")).json()) as { id: string };
	await web.say(id, "about taxes", "same");
	await web.say(id, "about taxes", "same");
	await until(() => web.hub.page(id).messages.length === 2 && web.hub.page(id).status === "idle");
	assert.deepEqual(seen, [["about Lisbon"], ["about taxes"]]);
	const row = await until(() => named(web.hub, "about taxes"));
	assert.equal(row.unread, true);
	await web.post(`/api/chats/${id}/read`, { entry: row.lastId });
	await until(() => named(web.hub, "about taxes")?.unread === false);
});

test("a question shows its options, and the answer is the next message", async (t) => {
	const { dir, cleanup } = await tempDir();
	const faux = newFaux();
	const web = await startWeb(dir, faux);
	t.after(async () => {
		await web.close();
		await cleanup();
	});
	const call = fauxToolCall("ask", { question: "Which day?", options: ["Friday", "Saturday"] });
	faux.setResponses([fauxAssistantMessage([call], { stopReason: "toolUse" }), fauxAssistantMessage("Friday it is.")]);
	const id = firstId(web.hub);
	await web.say(id, "book it");
	await until(() => web.hub.page(id).status === "blocked");
	assert.deepEqual(web.hub.page(id).messages.at(-1)?.ask?.options, ["Friday", "Saturday"]);
	await web.say(id, "Friday");
	await until(() => web.hub.page(id).messages.at(-1)?.text === "Friday it is.");
	assert.equal(web.hub.page(id).status, "idle");
});

test("a routine runs in its own chat, also when it came due while the service was down", async (t) => {
	const { dir, cleanup } = await tempDir();
	t.after(cleanup);
	let offset = 0;
	const now = () => Date.now() + offset;
	const faux = newFaux();
	let web = await startWeb(dir, faux, now);
	const args = { op: "add", name: "Morning brief", prompt: "Write the brief.", cron: "0 8 * * *" };
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("routine", args)], { stopReason: "toolUse" }),
		fauxAssistantMessage("Set up."),
	]);
	const main = firstId(web.hub);
	await web.say(main, "brief me every morning");
	await until(() => web.hub.page(main).messages.at(-1)?.text === "Set up.");
	const routine = await until(() => named(web.hub, "Morning brief"));
	assert.equal(routine.kind, "routine");
	assert.notEqual(routine.id, main);
	const before = texts(web.hub.page(main));
	await web.close();

	offset = 25 * 60 * 60_000;
	let asked = "";
	faux.setResponses([
		(context) => {
			asked = lastUserText(context.messages);
			return fauxAssistantMessage("Sunny, two meetings.");
		},
		fauxAssistantMessage("🔇 nothing new"),
	]);
	web = await startWeb(dir, faux, now);
	t.after(() => web.close());
	await until(() => web.hub.page(routine.id).messages.at(-1)?.text === "Sunny, two meetings.");
	assert.match(asked, /^\[routine Morning brief, .* 08:00\] Write the brief\.$/);
	assert.deepEqual(texts(web.hub.page(main)), before);
	const row = await until(() => named(web.hub, "Morning brief"));
	assert.equal(row.unread, true);
	await until(() => web.alerts.length > 0);
	assert.deepEqual(
		web.alerts.map(({ title, body }) => [title, body]),
		[["Morning brief", "Sunny, two meetings."]],
	);
	assert.ok((row.routine?.next ?? 0) > now());

	// By hand, with nothing to tell: kept, and not an alert.
	await web.post(`/api/chats/${row.id}/read`, { entry: row.lastId });
	await web.post(`/api/chats/${row.id}/routine`, { action: "run" });
	await until(() => web.hub.page(row.id).messages.at(-1)?.role === "quiet");
	assert.equal(named(web.hub, "Morning brief")?.unread, false);
	assert.equal(named(web.hub, "Morning brief")?.routine?.next, row.routine?.next);
});

test("a command decides without a model call whether there is anything to say", async (t) => {
	const { dir, cleanup } = await tempDir();
	const faux = newFaux();
	const web = await startWeb(dir, faux);
	t.after(async () => {
		await web.close();
		await cleanup();
	});
	const args = { op: "add", name: "Disk", command: "cat found 2>/dev/null || true", cron: "0 8 * * *" };
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("routine", args), fauxToolCall("bash", { command: "pwd" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("Set up."),
	]);
	const main = firstId(web.hub);
	await web.say(main, "watch the disk");
	const { id } = await until(() => named(web.hub, "Disk"));
	await until(() => web.hub.page(main).messages.at(-1)?.text === "Set up.");
	const calls = faux.state.callCount;
	const run = () => web.post(`/api/chats/${id}/routine`, { action: "run" });
	await run();
	await until(() => named(web.hub, "Disk")?.routine?.runs.length === 1);
	assert.deepEqual(web.hub.page(id).messages, []);

	const { writeFile } = await import("node:fs/promises");
	await writeFile(join(dir, "work", "found"), "91% full");
	await run();
	await until(() => web.hub.page(id).messages.at(-1)?.text === "91% full");
	assert.equal(faux.state.callCount, calls);

	await web.post(`/api/chats/${id}/archive`);
	await until(() => named(web.hub, "Disk") === undefined);
});

test("Tailscale lets in the listed people and devices, and only through the proxy", async (t) => {
	const { dir, cleanup } = await tempDir();
	const web = await startWeb(dir, newFaux());
	t.after(async () => {
		await web.close();
		await cleanup();
	});
	const get = async (path: string, login: string, address: string) =>
		(
			await fetch(web.base + path, {
				headers: { "tailscale-user-login": login, "x-forwarded-for": address },
			})
		).status;
	assert.equal(await get(`/${PROXY}/api/me`, "Me@example.com", "100.64.0.1"), 200);
	assert.equal(await get(`/${PROXY}/`, "me@example.com", "100.64.0.1"), 200);
	assert.equal(await get(`/${PROXY}/api/me`, "other@example.com", "100.64.0.1"), 403);
	assert.equal(await get(`/${PROXY}/api/me`, "me@example.com", "100.64.0.9"), 403);
	assert.equal(await get(`/${PROXY}/api/me`, "", "100.64.0.1"), 403);
	// The same headers from something on this machine prove nothing.
	assert.equal(await get("/api/me", "me@example.com", "100.64.0.1"), 401);
});

/** A remote MCP server with one tool that only reads and one that writes. */
async function fakeMcp(calls: string[]): Promise<{ fetch: typeof fetch }> {
	const tool = (name: string) => ({ name, inputSchema: { type: "object", properties: { to: { type: "string" } } } });
	const results: Record<string, (params: { name: string }) => unknown> = {
		initialize: () => ({
			protocolVersion: "2025-06-18",
			capabilities: { tools: {} },
			serverInfo: { name: "x", version: "1" },
		}),
		"tools/list": () => ({ tools: [tool("look"), tool("send")] }),
		"tools/call": ({ name }) => {
			calls.push(name);
			return { content: [{ type: "text", text: `${name} done` }] };
		},
	};
	return {
		fetch: async (_url, init) => {
			if (init?.method !== "POST") return new Response(null, { status: 405 });
			const { id, method, params } = JSON.parse(String(init.body));
			if (id === undefined) return new Response(null, { status: 202 });
			return Response.json({ jsonrpc: "2.0", id, result: results[method]?.(params) ?? {} });
		},
	};
}

test("an MCP call that writes runs once, after a tap on its own question; a typed message refuses it", async (t) => {
	const { dir, cleanup } = await tempDir();
	const calls: string[] = [];
	const real = globalThis.fetch;
	const fake = await fakeMcp(calls);
	globalThis.fetch = (url, init) =>
		String(url).startsWith("https://mcp.example.com") ? fake.fetch(url, init) : real(url, init);
	const store = await openMcpStore(join(dir, "data"));
	store.install({ name: "things", url: "https://mcp.example.com/mcp", read: ["look"] });
	store.close();
	const faux = newFaux();
	const web = await startWeb(dir, faux);
	t.after(async () => {
		await web.close();
		globalThis.fetch = real;
		await cleanup();
	});
	const use = (name: string) =>
		fauxAssistantMessage([fauxToolCall(`mcp__things__${name}`, { to: "ann" })], { stopReason: "toolUse" });
	const id = firstId(web.hub);
	faux.setResponses([use("look"), use("send"), fauxAssistantMessage("Sent.")]);
	await web.say(id, "tell ann");
	const [asked] = await until(() => web.hub.page(id).approvals.length === 1 && web.hub.page(id).approvals);
	assert.deepEqual(calls, ["look"]);
	assert.equal(asked?.title, "things: send");
	assert.deepEqual(JSON.parse(asked?.text ?? ""), { to: "ann" });
	assert.equal(web.hub.rows()[0]?.status, "blocked");
	await until(() => web.alerts.some(({ body }) => body === "Asks permission for things: send"));
	const forged = `${asked?.id.split(":")[0]}:0000000000000000`;
	assert.equal((await web.post(`/api/chats/${id}/decide`, { approval: forged, allow: true })).status, 400);
	assert.deepEqual(calls, ["look"]);
	assert.equal((await web.post(`/api/chats/${id}/decide`, { approval: asked?.id, allow: true })).status, 200);
	await until(() => web.hub.page(id).messages.at(-1)?.text === "Sent.");
	assert.deepEqual(calls, ["look", "send"]);
	assert.equal((await web.post(`/api/chats/${id}/decide`, { approval: asked?.id, allow: true })).status, 400);

	faux.setResponses([use("send"), fauxAssistantMessage("Left it.")]);
	await web.say(id, "again");
	await until(() => web.hub.page(id).approvals.length === 1);
	await web.say(id, "no, wait");
	await until(() => web.hub.page(id).messages.at(-1)?.text === "Left it.");
	assert.deepEqual(calls, ["look", "send"]);
	assert.deepEqual(web.hub.page(id).approvals, []);
});

test("only browser push services are called", async (t) => {
	const { dir, cleanup } = await tempDir();
	t.after(cleanup);
	const push = await Push.open(dir, "mailto:me@example.com", silentLogger);
	const keys = { p256dh: "a", auth: "b" };
	assert.equal(await push.add({ endpoint: "http://127.0.0.1:3847/api", keys }), false);
	assert.equal(await push.add({ endpoint: "https://push.apple.com.example.com/x", keys }), false);
	assert.equal(await push.add({ endpoint: "https://web.push.apple.com/x", keys }), true);
});

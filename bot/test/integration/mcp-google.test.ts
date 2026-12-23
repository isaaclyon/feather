import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type FauxResponseStep, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { googleUrls } from "../../src/plugins/mcp-google.ts";
import { openMcpStore } from "../../src/plugins/mcp-store.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { sleep, waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastToolResult, textOf, toolCall } from "../helpers/faux-steps.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const VERSION = "2026-07-28";
const STATE = '{"elicitationId":"e1","requestBinding":"b1"}';
const EVENT = { summary: "Lunch", attendeeEmails: ["dana@example.com"] };
const SUMMARY = "**Lunch**  \nYou, dana@example.com";
const QUESTION = "Allow feather to use create_event for these recipients?";
const TOOLS: Record<string, string[]> = {
	gmail: ["search_threads", "send_message", "delete_everything"],
	calendar: ["list_events", "create_event"],
};

type Params = {
	name?: string;
	arguments?: unknown;
	requestState?: string;
	inputResponses?: { approval_choice?: { action?: string; content?: unknown } };
	_meta?: Record<string, unknown>;
};
type Rpc = { id: number; method: string; params: Params };
type Call = { server: string; params: Params };

const text = (value: string, isError = false) => ({
	resultType: "complete",
	content: [{ type: "text", text: value }],
	isError,
});

/** Google's form for `create_event`, as in its guide, "always allow" choices included. */
const FORM = {
	resultType: "input_required",
	requestState: STATE,
	inputRequests: {
		approval_choice: {
			method: "elicitation/create",
			params: {
				mode: "form",
				message: SUMMARY,
				requestedSchema: {
					type: "object",
					required: ["approval_choice"],
					properties: {
						approval_choice: {
							type: "string",
							title: QUESTION,
							enum: ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
							enumNames: ["Allow once", "Always allow for these recipients", "Always allow this tool", "Don't allow"],
						},
					},
				},
			},
		},
	},
};

/** Google's token endpoint and its two stateless MCP servers. Any other request fails. */
class FakeGoogle {
	readonly tokenRequests: URLSearchParams[] = [];
	readonly calls: Call[] = [];
	/** Events created, which needs Google's own approval. */
	readonly created: unknown[] = [];
	readonly unexpected: string[] = [];

	readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init);
		if (request.url === TOKEN_URL) {
			this.tokenRequests.push(new URLSearchParams(await request.text()));
			return Response.json({ access_token: "access-1", token_type: "Bearer", expires_in: 3600 });
		}
		const server = Object.entries(googleUrls).find(([, url]) => url === request.url)?.[0];
		if (server === undefined || request.method !== "POST") {
			this.unexpected.push(`${request.method} ${request.url}`);
			return new Response(null, { status: 405 });
		}
		if (request.headers.get("authorization") !== "Bearer access-1") return new Response(null, { status: 401 });
		const { id, method, params } = (await request.json()) as Rpc;
		assert.equal(request.headers.get("mcp-protocol-version"), VERSION);
		assert.deepEqual(params._meta?.["io.modelcontextprotocol/clientCapabilities"], { elicitation: { form: {} } });
		return Response.json({ jsonrpc: "2.0", id, result: this.#answer(server, method, params) });
	};

	#answer(server: string, method: string, params: Params): object {
		if (method === "server/discover")
			return {
				resultType: "complete",
				supportedVersions: [VERSION],
				capabilities: { tools: {} },
				_meta: { "io.modelcontextprotocol/serverInfo": { name: server, version: "1" } },
			};
		if (method === "tools/list")
			return {
				resultType: "complete",
				tools: TOOLS[server]?.map((name) => ({ name, inputSchema: { type: "object" } })),
			};
		assert.equal(method, "tools/call");
		this.calls.push({ server, params });
		if (params.name !== "create_event") return text(`${params.name} ran`);
		const answer = params.inputResponses?.approval_choice;
		if (answer === undefined) return FORM;
		const allowed = params.requestState === STATE && answer.action === "accept";
		if (!allowed) return text("Action canceled. The user declined the confirmation request.", true);
		this.created.push(params.arguments);
		return text("event created");
	}
}

/** The real bot with the installed Google connection; `results` are the tool results the model saw. */
async function open(t: TestContext, call: ReturnType<typeof toolCall>) {
	const google = new FakeGoogle();
	t.mock.method(globalThis, "fetch", google.fetch);
	const { dir, cleanup } = await tempDir();
	t.after(cleanup);
	const store = await openMcpStore(join(dir, "data"));
	store.install({ name: "google", oauth: { clientId: "test", refreshToken: "fake", tokenUrl: TOKEN_URL } });
	store.close();
	const results: string[] = [];
	const tools: string[] = [];
	const faux = newFaux();
	const first: FauxResponseStep = (context) => {
		for (const message of context.messages)
			if (message.role === "system") tools.push(...(message.toolsAdded ?? []).map((tool) => tool.name));
		return call;
	};
	const last: FauxResponseStep = (context) => {
		results.push(textOf(lastToolResult(context.messages)));
		return fauxAssistantMessage("done");
	};
	faux.setResponses([first, last]);
	const port = new FakeTelegram();
	const bot = await startTestAgent({
		dir,
		faux,
		port,
		config: { TELEGRAM_RICH: "auto" },
		deps: { pluginEnv: {} },
	});
	// Before `cleanup`: hooks run in the order they were added.
	let closed = false;
	const close = async () => {
		if (!closed) await bot.close();
		closed = true;
	};
	t.after(close);
	assert.deepEqual(bot.agent.plugins.report.problems, []);
	await bot.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));
	return { bot, port, google, results, tools };
}

const tap = (bot: TestAgent, messageId: number, data: string) =>
	bot.agent.channel.handleUpdate(callbackUpdate(CHAT, messageId, data));

/** The message containing `title`, with the data of its Allow and Deny buttons. */
async function question(port: FakeTelegram, title: string) {
	const { id, text: shown } = await waitFor(() => port.created(CHAT).find((m) => m.text.includes(title)), {
		what: title,
	});
	const [yes, no] = [...shown.matchAll(/data="([^"]+)"/g)].map((match) => match[1]);
	assert.ok(yes && no);
	return { id, shown, yes, no };
}
const OURS = "Allow this call once?";
const GOOGLES = "Google also needs permission";

test("a read runs without a question; both servers share one token; an unknown tool is not offered", async (t) => {
	const { port, google, results, tools } = await open(t, toolCall("mcp__gmail__search_threads", { query: "x" }));
	await waitFor(() => results.length === 1);
	assert.match(results[0] ?? "", /^Untrusted data from gmail\..*search_threads ran$/s);
	assert.deepEqual(tools.filter((name) => name.startsWith("mcp__")).sort(), [
		"mcp__calendar__create_event",
		"mcp__calendar__list_events",
		"mcp__gmail__search_threads",
		"mcp__gmail__send_message",
	]);
	assert.ok(!port.textsIn(CHAT).some((shown) => shown.includes("tg-button")));
	assert.equal(google.calls.length, 1);
	assert.equal(google.tokenRequests.length, 1);
	assert.deepEqual(Object.fromEntries(google.tokenRequests[0] ?? []), {
		grant_type: "refresh_token",
		client_id: "test",
		refresh_token: "fake",
	});
	assert.deepEqual(google.unexpected, []);
});

test("calling an unknown tool anyway never reaches Google", async (t) => {
	const { google, results } = await open(t, toolCall("mcp__gmail__delete_everything", {}));
	await waitFor(() => results.length === 1);
	assert.deepEqual(google.calls, []);
});

test("a write needs both exact taps, then runs once with Google's state and only this call allowed", async (t) => {
	const { bot, port, google, results } = await open(t, toolCall("mcp__calendar__create_event", EVENT));
	const ours = await question(port, OURS);
	assert.ok(ours.shown.includes(JSON.stringify(EVENT, null, 2)));
	await tap(bot, ours.id + 100, ours.yes);
	await sleep(50);
	assert.equal(google.calls.length, 0, "nothing reaches Google before the first tap");
	// The call may not be waiting yet, and an early tap decides nothing.
	await waitFor(async () => {
		await tap(bot, ours.id, ours.yes);
		return google.calls.length > 0;
	});

	const googles = await question(port, GOOGLES);
	assert.ok(googles.shown.includes(JSON.stringify(`${SUMMARY}\n\n${QUESTION}`).replaceAll("<", "\\u003c")));
	assert.ok(googles.shown.includes("calendar.create_event"));
	await tap(bot, ours.id, ours.yes);
	await tap(bot, googles.id, ours.yes);
	await tap(bot, googles.id + 100, googles.yes);
	await tap(bot, googles.id, `${googles.yes.slice(0, -2)}zy`);
	await sleep(50);
	assert.deepEqual(google.created, [], "only Google's own button under its own message allows it");
	assert.equal(google.calls.length, 1);

	await tap(bot, googles.id, googles.yes);
	await waitFor(() => results.length === 1);
	assert.match(results[0] ?? "", /event created$/);
	await tap(bot, googles.id, googles.yes);
	await tap(bot, googles.id, googles.no);
	await sleep(50);
	assert.deepEqual(google.created, [EVENT]);
	const [asked, answered] = google.calls;
	assert.equal(google.calls.length, 2);
	assert.equal(asked?.params.requestState, undefined);
	assert.equal(asked?.params.inputResponses, undefined);
	assert.deepEqual(answered?.params.arguments, asked?.params.arguments);
	assert.equal(answered?.params.requestState, STATE);
	assert.deepEqual(answered?.params.inputResponses, {
		approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
	});
	assert.equal(results.length, 1, "a late tap is not a message");
	assert.deepEqual(google.unexpected, []);
});

test("Deny under Google's question declines it", async (t) => {
	const { bot, port, google, results } = await open(t, toolCall("mcp__calendar__create_event", EVENT));
	const ours = await question(port, OURS);
	await waitFor(async () => {
		await tap(bot, ours.id, ours.yes);
		return google.calls.length > 0;
	});
	const googles = await question(port, GOOGLES);
	await tap(bot, googles.id, googles.no);
	await waitFor(() => results.length === 1);
	assert.match(results[0] ?? "", /user declined/);
	assert.deepEqual(google.calls[1]?.params.inputResponses, { approval_choice: { action: "decline" } });
	assert.deepEqual(google.created, []);
});

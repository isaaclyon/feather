import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { PendingCalls, WebApprovals } from "../../src/web/approvals.ts";

type Items = Parameters<WebApprovals["list"]>[1];

/** One tool task in a chat; `decide` is the owner's answer to Feather's own card. */
function task(approvals: WebApprovals, server: string, tool: string) {
	const items: Items = {};
	let decision: unknown;
	const api = {
		taskId: 7,
		conversationId: 1,
		wake: undefined as unknown,
		now: () => 1000,
		readSignal: async () => decision,
		snapshot: async () => ({ items: { "1": {} } }),
		commit: async (change: (tx: unknown) => unknown) =>
			change({
				doc: async (doc: unknown) => {
					assert.equal(doc, PendingCalls);
					return { items };
				},
			}),
	};
	const context = api as unknown as ToolExecutionApi;
	const signal = new AbortController().signal;
	const google = () => approvals.confirm(context, BG, `${server}.${tool}`, "Google's question", signal);
	const gate = (run: () => Promise<ToolExecutionResult>) =>
		approvals.gate(server, tool, { summary: "Lunch" }, context, BG, run, "c1");
	const decide = (allow: boolean) => {
		decision = { kind: "value", value: { allow, nonce: items["7"]?.nonce } };
		api.wake = {};
	};
	const waiting = () => approvals.list("1", {}, 1000);
	return { google, gate, decide, waiting };
}

const done: ToolExecutionResult = { output: [{ type: "text", text: "ran" }] };
const deny = (approvals: WebApprovals, id: string) => approvals.decide(undefined as never, "1", id, false);

test("one tap on a new event answers Google's question once, and only during that call", async () => {
	const approvals = new WebApprovals();
	const event = task(approvals, "calendar", "create_event");
	await event.gate(async () => assert.fail("ran before the tap"));
	event.decide(true);
	const result = await event.gate(async () => {
		assert.equal(await event.google(), true);
		const second = event.google();
		assert.equal(event.waiting().length, 1, "a second question reaches the owner");
		await deny(approvals, event.waiting()[0]?.id ?? "");
		assert.equal(await second, false);
		return done;
	});
	assert.equal(result, done);
});

test("an unused answer ends with the call, also when it fails", async () => {
	const approvals = new WebApprovals();
	const event = task(approvals, "calendar", "create_event");
	await event.gate(async () => done);
	event.decide(true);
	await assert.rejects(event.gate(async () => Promise.reject(new Error("offline"))));
	const late = event.google();
	assert.equal(event.waiting().length, 1);
	await deny(approvals, event.waiting()[0]?.id ?? "");
	assert.equal(await late, false);
});

test("Don't Add never runs the call", async () => {
	const event = task(new WebApprovals(), "calendar", "create_event");
	await event.gate(async () => done);
	event.decide(false);
	const result = await event.gate(async () => assert.fail("ran"));
	assert.ok("isError" in result && result.isError);
});

for (const [server, tool] of [
	["calendar", "delete_event"],
	["calendar", "update_event"],
	["gmail", "send_message"],
] as const)
	test(`${server}.${tool} still shows Google's question`, async () => {
		const approvals = new WebApprovals();
		const call = task(approvals, server, tool);
		await call.gate(async () => done);
		call.decide(true);
		await call.gate(async () => {
			const asked = call.google();
			assert.equal(call.waiting().length, 1);
			await deny(approvals, call.waiting()[0]?.id ?? "");
			assert.equal(await asked, false);
			return done;
		});
	});

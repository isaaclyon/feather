import assert from "node:assert/strict";
import { test } from "node:test";
import { googleForm } from "../../src/plugins/mcp-form.ts";

const MESSAGE =
	"**Architecture Review**  \nTue, Oct 20 · 10:00 - 10:30 AM PDT  \nYou, dana@example.com  \n**Conferencing:** Google Meet";
const TITLE = "Allow Feather to use create_event for these recipients?";
const ALLOW = { action: "accept", content: { approval_choice: "ALLOW_ONCE" } };
const DECLINE = { action: "decline" };

const choice = {
	type: "string",
	title: TITLE,
	enum: ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
	enumNames: ["Allow once", "Always allow for these recipients", "Always allow this tool", "Don't allow"],
};
const schema = { type: "object", required: ["approval_choice"], properties: { approval_choice: choice } };
/** The example form of Google's guide. */
const form = { mode: "form", message: MESSAGE, requestedSchema: schema };
const withChoice = (change: object) => ({
	...form,
	requestedSchema: { ...schema, properties: { approval_choice: { ...choice, ...change } } },
});

async function run(params: unknown, answer: unknown) {
	const asked: string[] = [];
	const response = await googleForm(params, async (text) => {
		asked.push(text);
		return answer as boolean;
	});
	return { asked, response };
}

test("the owner sees Google's summary and question verbatim, once, and allows only this call", async () => {
	assert.deepEqual(await run(form, true), { asked: [`${MESSAGE}\n\n${TITLE}`], response: ALLOW });
	assert.deepEqual((await run(withChoice({ enum: ["ALLOW_ONCE", "DENY_ONCE"] }), true)).response, ALLOW);
});

test("a question sent as the message is not shown twice", async () => {
	assert.deepEqual((await run({ ...form, message: TITLE }, true)).asked, [TITLE]);
});

test("anything but a clear yes declines", async () => {
	for (const answer of [false, undefined, null, "yes", 1]) {
		assert.deepEqual((await run(form, answer)).response, DECLINE, String(answer));
	}
	await assert.rejects(
		googleForm(form, async () => {
			throw new Error("chat is gone");
		}),
		/chat is gone/,
	);
});

test("unknown forms are declined without asking", async () => {
	const withSchema = (change: object) => ({ ...form, requestedSchema: { ...schema, ...change } });
	const unknown: unknown[] = [
		undefined,
		null,
		"form",
		[],
		{},
		{ ...form, mode: "url" },
		{ ...form, mode: undefined },
		{ ...form, message: " " },
		{ ...form, message: 1 },
		{ ...form, requestedSchema: undefined },
		withSchema({ type: "array" }),
		withSchema({ required: undefined }),
		withSchema({ required: ["approval_choice", "password"] }),
		withSchema({ properties: {} }),
		withSchema({ properties: { choice } }),
		withSchema({ properties: { approval_choice: choice, password: { type: "string" } } }),
		withSchema({ properties: { approval_choice: null } }),
		withChoice({ type: "boolean" }),
		withChoice({ title: undefined }),
		withChoice({ enum: undefined }),
		withChoice({ enum: ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"] }),
		withChoice({ enum: ["ALLOW_ONCE"] }),
	];
	for (const params of unknown) {
		assert.deepEqual(await run(params, true), { asked: [], response: DECLINE }, JSON.stringify(params));
	}
});

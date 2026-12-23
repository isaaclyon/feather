import assert from "node:assert/strict";
import { test } from "node:test";
import { googlePolicy, googleUrls } from "../../src/plugins/mcp-google.ts";

/** The whole v1 toolset with its `readOnlyHint`, as `tools/list` returned it when this was written. */
const TOOLS = {
	gmail: {
		read: "get_draft get_message get_thread list_drafts list_filters list_labels search_threads",
		write: `apply_sensitive_message_label apply_sensitive_thread_label create_draft create_filter create_label forward
			label_message label_thread mark_message_spam mark_thread_spam reply send_message
			trash_message trash_thread unlabel_message unlabel_thread unmark_message_spam unmark_thread_spam
			untrash_message untrash_thread update_draft update_label update_message_labels`,
	},
	calendar: {
		read: "get_event list_calendars list_events search_events suggest_time",
		write: "create_event delete_event respond_to_event update_event",
	},
};
const names = (text: string) => text.split(/\s+/);

test("Google reads are free and every write asks", () => {
	for (const [server, { read, write }] of Object.entries(TOOLS)) {
		for (const tool of names(read)) assert.equal(googlePolicy(server, tool), "read", tool);
		for (const tool of names(write)) assert.equal(googlePolicy(server, tool), "ask", tool);
	}
	assert.equal(names(TOOLS.gmail.read).length + names(TOOLS.gmail.write).length, 30);
	assert.equal(names(TOOLS.calendar.read).length + names(TOOLS.calendar.write).length, 9);
});

test("unknown tools, near misses and other servers are blocked", () => {
	for (const tool of [
		"",
		"send_messages",
		"delete_message",
		"get_messages",
		"GET_MESSAGE",
		" get_message",
		"mcp__gmail__get_message",
		"constructor",
	])
		assert.equal(googlePolicy("gmail", tool), "block", tool);
	assert.equal(googlePolicy("gmail", "list_events"), "block");
	assert.equal(googlePolicy("calendar", "get_message"), "block");
	for (const server of ["", "Gmail", "drive", "__proto__", "constructor"])
		assert.equal(googlePolicy(server, "get_message"), "block", server);
});

test("endpoints are Google's full ones over HTTPS", () => {
	assert.deepEqual(googleUrls, {
		gmail: "https://gmailmcp.googleapis.com/mcp/v1",
		calendar: "https://calendarmcp.googleapis.com/mcp/v1",
	});
});

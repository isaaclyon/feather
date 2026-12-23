/**
 * What the agent may do with Google's own Gmail and Calendar MCP servers.
 * Names are the raw ones from `tools/list`, checked against developers.google.com/workspace/guides/mcp-server-tools.
 */

export type GooglePolicy = "read" | "ask" | "block";

/** The full endpoints: Google asks for its own approval of some calls, answered by `googleForm` in mcp-form.ts. */
export const googleUrls: Record<string, string> = {
	gmail: "https://gmailmcp.googleapis.com/mcp/v1",
	calendar: "https://calendarmcp.googleapis.com/mcp/v1",
};

/** Google documents and annotates these as read-only. */
const READ: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	[
		"gmail",
		new Set(["get_draft", "get_message", "get_thread", "list_drafts", "list_filters", "list_labels", "search_threads"]),
	],
	["calendar", new Set(["get_event", "list_calendars", "list_events", "search_events", "suggest_time"])],
]);

const ASK: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	[
		"gmail",
		new Set([
			"apply_sensitive_message_label",
			"apply_sensitive_thread_label",
			"create_draft",
			"create_filter",
			"create_label",
			"forward",
			"label_message",
			"label_thread",
			"mark_message_spam",
			"mark_thread_spam",
			"reply",
			"send_message",
			"trash_message",
			"trash_thread",
			"unlabel_message",
			"unlabel_thread",
			"unmark_message_spam",
			"unmark_thread_spam",
			"untrash_message",
			"untrash_thread",
			"update_draft",
			"update_label",
			"update_message_labels",
		]),
	],
	// These can email the guests.
	["calendar", new Set(["create_event", "delete_event", "respond_to_event", "update_event"])],
]);

/** Anything not listed is blocked, so a tool Google adds or renames stays unusable until it is reviewed here. */
export function googlePolicy(server: string, tool: string): GooglePolicy {
	if (READ.get(server)?.has(tool)) return "read";
	if (ASK.get(server)?.has(tool)) return "ask";
	return "block";
}

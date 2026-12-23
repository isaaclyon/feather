import type { JsonValue } from "@earendil-works/chord/json";
import { truncate } from "../format/escape.ts";

const MAX_HINT = 60;
const BROWSER_ICON = "🌐";

/** What each agent-browser command looks like to the owner. Its arguments stay out: they can hold passwords. */
const BROWSER_STEPS = new Map([
	["snapshot", "Reading the page"],
	["get", "Reading the page"],
	["screenshot", "Taking a screenshot"],
	["click", "Clicking on the page"],
	["dblclick", "Clicking on the page"],
	["fill", "Typing on the page"],
	["type", "Typing on the page"],
	["press", "Pressing a key"],
	["select", "Choosing an option"],
	["scroll", "Scrolling the page"],
	["wait", "Waiting for the page"],
	["back", "Going back"],
	["reload", "Reloading the page"],
	["upload", "Uploading a file"],
	["download", "Downloading a file"],
]);

/** Short activity line for a running tool, e.g. `bash: npm test`; arguments are summarized to one line. */
export function toolHint(name: string, args: JsonValue | undefined): string {
	if (name === "browser") return truncate(`${BROWSER_ICON} ${browserStep(args)}`, MAX_HINT);
	if (name === "codemode") return "Working";
	const detail = summarizeArgs(args);
	const line = detail === undefined ? name : `${name}: ${detail}`;
	return truncate(line.replace(/\s+/g, " ").trim(), MAX_HINT);
}

/** The hint as the preview shows it: with a gear, unless it has its own icon. */
export function hintLine(hint: string): string {
	return hint.startsWith(BROWSER_ICON) ? hint : `⚙️ ${hint}`;
}

function browserStep(args: JsonValue | undefined): string {
	const list = args !== null && typeof args === "object" && !Array.isArray(args) ? args.args : undefined;
	const [command, target] = Array.isArray(list) ? list : [];
	if (typeof command !== "string") return "Using the browser";
	if (command === "open") {
		const host = typeof target === "string" ? hostOf(target) : undefined;
		return host === undefined ? "Opening a page" : `Opening ${host}`;
	}
	return BROWSER_STEPS.get(command) ?? "Using the browser";
}

/** Only the host: the rest of an address can hold tokens. */
function hostOf(address: string): string | undefined {
	const url = /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`;
	if (!URL.canParse(url)) return undefined;
	return new URL(url).hostname.replace(/^www\./, "") || undefined;
}

function summarizeArgs(args: JsonValue | undefined): string | undefined {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
	for (const key of ["command", "path", "pattern", "url", "query", "task", "text"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim() !== "") return value.split("\n")[0];
	}
	return undefined;
}

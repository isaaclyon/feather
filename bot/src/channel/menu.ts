/** Messages with buttons that the bot writes itself; without rich messages, commands to type instead. */
import { escapeAttribute, escapeHtml } from "../format/escape.ts";

/** How a view writes text it did not make up: escaped in rich messages, as it is in plain ones. */
export type Format = {
	text(value: string): string;
	bold(value: string): string;
	block(value: string): string;
	link(url: string): string;
};
export type Button = { readonly label: string; readonly data: string; readonly typed: string; readonly style?: string };
export type View = { readonly text: string; readonly rows: readonly (readonly Button[])[] };
const escapeText = (value: string): string => escapeHtml(value).replace(/[\\`*_[\]|~$]/g, "\\$&");
export const RICH: Format = {
	text: escapeText,
	bold: (value) => `<b>${escapeText(value)}</b>`,
	block: (value) => {
		const longest = Math.max(2, ...[...value.matchAll(/`+/g)].map(([ticks]) => ticks.length));
		const fence = "`".repeat(longest + 1);
		return `${fence}\n${value}\n${fence}`;
	},
	link: (url) => `<a href="${escapeAttribute(url.replaceAll("$", "%24"))}">Open the page</a>`,
};
export const PLAIN: Format = {
	text: (value) => value,
	bold: (value) => value,
	block: (value) => value,
	link: (url) => url,
};

export function render(view: View, rich: boolean): string {
	const rows = view.rows.filter((row) => row.length > 0);
	if (!rich) return [view.text, rows.flatMap((row) => row.map((each) => each.typed)).join("\n")].join("\n\n").trim();
	const tag = ({ label, data, style }: Button) =>
		`<tg-button type="callback_data" data="${escapeAttribute(data)}"${style === undefined ? "" : ` style="${style}"`}>${escapeHtml(label)}</tg-button>`;
	return [view.text, ...rows.map((row) => `<tg-button-row>${row.map(tag).join("")}</tg-button-row>`)].join("\n\n");
}

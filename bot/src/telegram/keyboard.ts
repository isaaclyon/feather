import type { InlineKeyboardButton } from "grammy/types";
import { closesFence, type FenceOpener, parseFenceOpener } from "../format/fence.ts";
import { BUTTON, decodeEntities } from "../format/rich.ts";

/** Shown above the keyboard when a message has nothing but buttons: Telegram refuses an empty text. */
export const BUTTONS_ONLY_TEXT = "👇";

const DATA_MAX_BYTES = 64;
const STYLES = ["danger", "success", "primary"] as const;
/** Stands in for hidden characters, so offsets in the masked text are those of the original. */
const HIDDEN = "\uE000";
/** An escape, a tag (its attributes may hold backticks), or a code span within one paragraph. */
const CODE_SPAN = /\\[^\r\n]|<\/?[a-z][^<>]*>|(?<!`)(`+)(?!`)(?:(?!\r?\n[ \t]*\r?\n)[^\uE000])*?(?<!`)\1(?!`)/gi;
/** Containers whose buttons belong to their place in the text. */
const CONTAINER = /<(\/?)(?:details|table|blockquote|pre|code|ul|ol|tg-collage|tg-slideshow)\b[^>]*>/gi;
/** A button row, or a line of nothing but buttons. A label never runs into another button. */
const CANDIDATE =
	/<tg-button-row\b[^>]*>((?:(?!<tg-button-row\b)[\s\S])*?)<\/tg-button-row>|^ {0,3}(?:<tg-button(?=[\s>])[^>]*>(?:(?!<\/?tg-button\b)[\s\S])*<\/tg-button>[ \t]*)+\r?$/gim;
/** What may not stand before a row on its line: a quote mark, a table cell, a bare list marker, code indentation. */
const NOT_ALONE = /^\s*>|\||^\s*(?:[-*+]|\d+[.)])\s*$|^(?: {4}|\t)\s*$/;
const LIST_MARKERS = /^\s*(?:(?:[-*+]|\d+[.)])\s+)*/;
const RULE_LINES = /^(?:\s*(?:-{3,}|\*{3,}|_{3,})[ \t]*(?:\r?\n|$))+/;

type Row = { start: number; end: number; buttons: InlineKeyboardButton[] };

/**
 * Lift the question buttons out of rich Markdown into an inline keyboard: each `<tg-button-row>`, and each line of
 * nothing but buttons, becomes one keyboard row. Buttons in code, sentences, tables, folds and rows without a question
 * (only links, say) stay in the text.
 */
export function liftKeyboard(markdown: string): { markdown: string; keyboard: InlineKeyboardButton[][] } {
	const rows = findRows(markdown);
	if (rows.length === 0) return { markdown, keyboard: [] };
	let text = "";
	let from = 0;
	for (const row of rows) {
		text = join(text, markdown.slice(from, row.start));
		from = row.end;
	}
	text = join(text, markdown.slice(from));
	return { markdown: text.trim() === "" ? BUTTONS_ONLY_TEXT : text, keyboard: rows.map((row) => row.buttons) };
}

/**
 * One piece per question when several have their own buttons: a keyboard belongs to a whole message. A piece ends with
 * its buttons; text after the last buttons stays with them. Deterministic, so a resumed delivery sees the same pieces.
 */
export function splitQuestions(markdown: string): string[] {
	const pieces: string[] = [];
	let from = 0;
	let end: number | undefined;
	for (const row of findRows(markdown)) {
		if (end !== undefined && asks(markdown.slice(end, row.start))) {
			pieces.push(trimPiece(markdown.slice(from, end)));
			from = end;
		}
		end = row.end;
	}
	return pieces.length === 0 ? [markdown] : [...pieces, trimPiece(markdown.slice(from))];
}

/** Whether the text between two rows starts another question: more than blank lines, rules and link buttons. */
function asks(between: string): boolean {
	const text = between.replace(BUTTON, "").replace(/<\/?tg-button-row\b[^>]*>/gi, "");
	return text.replace(RULE_LINES, "").trim() !== "";
}

/** Without the blank lines and rules at the cut; the indentation of the first line stays. */
function trimPiece(piece: string): string {
	return piece
		.replace(RULE_LINES, "")
		.replace(/^(?:[ \t]*\r?\n)+/, "")
		.trimEnd();
}

function join(before: string, after: string): string {
	const next = after.replace(/^(?:[ \t]*\r?\n)+/, "");
	if (before === "" || next.trim() === "") return before + next.trimEnd();
	return `${before}\n\n${next.trimEnd()}`;
}

/** The rows to lift, in order, with their offsets in `markdown`. */
function findRows(markdown: string): Row[] {
	if (!/<tg-button/i.test(markdown)) return [];
	const masked = mask(markdown);
	const rows: Row[] = [];
	for (const match of masked.matchAll(CANDIDATE)) {
		const start = match.index;
		const end = start + match[0].length;
		if (match[1] !== undefined && !standsAlone(masked, start, match[1], rows.at(-1)?.end ?? 0)) continue;
		const buttons = keyboardRow(markdown.slice(start, end));
		if (buttons !== undefined) rows.push({ start, end, buttons });
	}
	return rows;
}

/** A tag row holding only buttons, outside a quote, a table line and an otherwise empty list item. */
function standsAlone(masked: string, start: number, content: string, previousEnd: number): boolean {
	const lineStart = Math.max(previousEnd, masked.lastIndexOf("\n", start - 1) + 1);
	return content.replace(BUTTON, "").trim() === "" && !NOT_ALONE.test(masked.slice(lineStart, start));
}

/** The buttons of a row that asks something; undefined when one of them does not fit a keyboard: the row stays whole. */
function keyboardRow(markup: string): InlineKeyboardButton[] | undefined {
	const buttons: InlineKeyboardButton[] = [];
	for (const [, attrs = "", label = ""] of markup.matchAll(BUTTON)) {
		const button = toButton(attrs, label);
		if (button === undefined) return undefined;
		buttons.push(button);
	}
	return buttons.some((button) => "callback_data" in button || "disabled" in button) ? buttons : undefined;
}

function toButton(attrs: string, label: string): InlineKeyboardButton | undefined {
	const text = decodeEntities(label.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ");
	const style = STYLES.find((each) => each === attribute(attrs, "style"));
	const action = toAction(attrs);
	return action && { text: text.trim() || "?", ...(style === undefined ? {} : { style }), ...action };
}

function toAction(attrs: string) {
	switch (attribute(attrs, "type")) {
		case "disabled":
			return { disabled: {} };
		case "callback_data": {
			const data = attribute(attrs, "data");
			return data && Buffer.byteLength(data) <= DATA_MAX_BYTES ? { callback_data: data } : undefined;
		}
		case "url": {
			const url = attribute(attrs, "url");
			return url ? { url } : undefined;
		}
		case "copy_text": {
			const text = attribute(attrs, "text");
			return text ? { copy_text: { text } } : undefined;
		}
		default:
			return undefined;
	}
}

function attribute(attrs: string, name: string): string | undefined {
	const value = new RegExp(`\\s${name}="([^"]*)"`, "i").exec(attrs)?.[1];
	return value === undefined ? undefined : decodeEntities(value);
}

/** The text with code and containers hidden character by character; line breaks stay. */
function mask(markdown: string): string {
	let fence: FenceOpener | undefined;
	const text = markdown
		.split("\n")
		.map((line) => {
			const inside = fence !== undefined;
			if (fence === undefined) fence = parseFenceOpener(line.replace(LIST_MARKERS, "").trimEnd());
			else if (closesFence(line, fence)) fence = undefined;
			return inside || fence !== undefined ? hide(line) : line;
		})
		.join("\n")
		.replace(CODE_SPAN, (match: string, ticks: string | undefined) => (ticks === undefined ? match : hide(match)));
	let out = "";
	let from = 0;
	let depth = 0;
	for (const tag of text.matchAll(CONTAINER)) {
		const piece = text.slice(from, tag.index);
		out += (depth > 0 ? hide(piece) : piece) + hide(tag[0]);
		depth = Math.max(0, depth + (tag[1] === "/" ? -1 : 1));
		from = tag.index + tag[0].length;
	}
	return out + (depth > 0 ? hide(text.slice(from)) : text.slice(from));
}

function hide(text: string): string {
	return text.replace(/[^\r\n]/g, HIDDEN);
}

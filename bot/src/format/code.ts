import { closesFence, type FenceOpener, parseFenceOpener } from "./fence.ts";

/** Stands in for hidden characters, so offsets in the masked text are those of the original. */
const HIDDEN = "\uE000";
/** An escape, a tag (its attributes may hold backticks), or a code span within one paragraph. */
const CODE_SPAN = /\\[^\r\n]|<\/?[a-z][^<>]*>|(?<!`)(`+)(?!`)(?:(?!\r?\n[ \t]*\r?\n)[^\uE000])*?(?<!`)\1(?!`)/gi;
const LIST_MARKERS = /^\s*(?:(?:[-*+]|\d+[.)])\s+)*/;

/** The text with fenced code and code spans hidden character by character; line breaks stay. */
export function hideCode(markdown: string): string {
	let fence: FenceOpener | undefined;
	return markdown
		.split("\n")
		.map((line) => {
			const inside = fence !== undefined;
			if (fence === undefined) fence = parseFenceOpener(line.replace(LIST_MARKERS, "").trimEnd());
			else if (closesFence(line, fence)) fence = undefined;
			return inside || fence !== undefined ? hide(line) : line;
		})
		.join("\n")
		.replace(CODE_SPAN, (match: string, ticks: string | undefined) => (ticks === undefined ? match : hide(match)));
}

export function hide(text: string): string {
	return text.replace(/[^\r\n]/g, HIDDEN);
}

/**
 * Dollar signs outside code as entities: Telegram reads the text between two of them as a LaTeX formula, so "$5 or $10"
 * loses its spaces and formatting. An entity, unlike a backslash, also works inside HTML tags. Formulas can still be
 * written as `<tg-math>` or a ```math block.
 */
export function escapeDollars(markdown: string): string {
	if (!markdown.includes("$")) return markdown;
	let out = "";
	let from = 0;
	for (const { 0: match, index } of hideCode(markdown).matchAll(/\\[^\r\n]|\$/g)) {
		if (!match.endsWith("$")) continue;
		out += `${markdown.slice(from, index)}&#36;`;
		from = index + match.length;
	}
	return out + markdown.slice(from);
}

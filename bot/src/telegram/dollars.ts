import { closesFence, type FenceOpener, parseFenceOpener } from "../format/fence.ts";

const LIST_MARKERS = /^\s*(?:(?:[-*+]|\d+[.)])\s+)*/;

/**
 * What stays as it is, tried in this order: an escape; an HTML block Markdown is not parsed in, a button or a formula
 * tag; any other tag; a code span within one paragraph; a bare URL; a `$$…$$` block on lines of its own; an inline
 * `$…$` formula. An inline formula has no space just inside its dollars and no letter or digit right after them, so
 * "$940–$1,520" and "$AAPL and $TSLA" are not formulas. The last alternative is any other dollar.
 */
const TOKEN = new RegExp(
	[
		String.raw`\\[^\r\n]`,
		String.raw`<(table|blockquote|pre|code|ul|ol|p|aside|tg-button|tg-button-row|tg-math|tg-math-block)(?=[\s>])[^>]*>[\s\S]*?<\/\1>`,
		String.raw`<\/?[a-z][^<>]*>`,
		"(?<!`)(`+)(?!`)(?:(?!\\r?\\n[ \\t]*\\r?\\n)[\\s\\S])*?(?<!`)\\2(?!`)",
		String.raw`https?:\/\/[^\s<>)\]|]+`,
		String.raw`(?<=^[ \t]*(?:(?:>|[-*+]|\d+[.)])[ \t]*)*)\$\$(?!\$)[^$]+\$\$(?=[ \t]*\r?$)`,
		String.raw`(?<!\$)\$(?![\s$])(?:\\[^\r\n]|[^$\\\r\n])*(?<!\s)\$(?![\w$]|\.\d)`,
		String.raw`(\$)`,
	].join("|"),
	"gim",
);

/** Rich Markdown with every dollar outside code and formulas escaped: Telegram takes any two for a formula. */
export function escapeDollars(markdown: string): string {
	if (!markdown.includes("$")) return markdown;
	const out: string[] = [];
	let prose: string[] = [];
	let fence: FenceOpener | undefined;
	const flush = () => {
		if (prose.length > 0) out.push(escapeProse(prose.join("\n")));
		prose = [];
	};
	for (const line of markdown.split("\n")) {
		if (fence !== undefined) {
			out.push(line);
			if (closesFence(line, fence)) fence = undefined;
			continue;
		}
		fence = parseFenceOpener(line.replace(LIST_MARKERS, "").trimEnd());
		if (fence === undefined) prose.push(line);
		else {
			flush();
			out.push(line);
		}
	}
	flush();
	return out.join("\n");
}

function escapeProse(text: string): string {
	return text.replace(TOKEN, (match: string, _tag, _ticks, dollar: string | undefined) =>
		dollar === undefined ? match : "\\$",
	);
}

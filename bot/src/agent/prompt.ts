import { dirname } from "node:path";
import { defineExtension, type Extension, section } from "@earendil-works/pi-durable";
import { readInside } from "../runtime/inside.ts";

const MAX_INSTRUCTIONS_BYTES = 64 * 1024;

const HTML_ANSWERS =
	"Answers are shown in Telegram: keep them compact, use simple Markdown (bold, italic, code, code blocks, links), no tables.";

const RICH_INTRO =
	"Answers are shown in Telegram as rich messages: Markdown with headings, tables, task lists (- [ ]), code blocks and <details><summary>…</summary>…</details> folds. Keep them compact.";

/** Rich mode: how to offer a choice as buttons; an owner's `choicesGuide` hook replaces it. */
export const DEFAULT_CHOICES_GUIDE = `When the user has to choose (yes or no, a few options, the next step), end the answer with one short question line, then buttons:
<tg-button-row><tg-button type="callback_data" data="Yes, update it">Yes</tg-button><tg-button type="callback_data" data="No, not now">No</tg-button></tg-button-row>
- A tap arrives as the user's next message with exactly the data text: write data in the user's words and language, as a reply that makes sense on its own, never a code.
- For a choice between options, or when you need a decision to go on, offer 2-4 options and "Other", one button per line with blank lines between and no tg-button-row, the one you recommend first:
<tg-button type="callback_data" data="Friday evening">Friday evening</tg-button>

<tg-button type="callback_data" data="Saturday morning">Saturday morning</tg-button>

<tg-button type="callback_data" data="tg-other:Which time suits you?">Other…</tg-button>
- Data starting with tg-other: is the one exception to the rule above: the tap opens a reply box showing the text after the colon (the question, short, in the user's language), and what the user types arrives as a reply to it. Leave it out only when nothing else makes sense, as with yes or no.
- data is at most 64 bytes (about 60 Latin or 30 Cyrillic letters). Labels are short: one or two words in a row, up to about 30 characters on a line of their own; explain longer options in the text above.
- A row, or a run of single-button lines, is one question: a tap disables only that one. Several questions in one answer each need their own question line above their buttons, and each arrives as its own message.
- After asking, end your turn; the answer starts the next one. Do not ask what you can find out or safely decide yourself.
- url and copy_text buttons also exist: <tg-button type="url" url="https://…">Open</tg-button>, <tg-button type="copy_text" text="…">Copy</tg-button>.
- The user may type an answer instead of tapping; treat both the same. No buttons on answers that ask nothing.`;

/** Rich mode: what Telegram renders, and how to offer a choice as buttons. */
export const RICH_ANSWERS = `${RICH_INTRO}\n${DEFAULT_CHOICES_GUIDE}`;

export function preambleText(workdir: string | undefined, rich = false, choicesGuide?: string): string {
	return [
		"You are a personal assistant. The user talks to you through a private Telegram chat.",
		`Your working directory is ${workdir ?? "the service's working directory"}. You have read, write, edit and bash tools with full access to it.`,
		"Files the user sends are saved under inbox/ in the working directory; the message tells you the path. View images with the read tool.",
		"Use the telegram_send_file tool to send a file from the workspace to the user.",
		rich ? (choicesGuide === undefined ? RICH_ANSWERS : `${RICH_INTRO}\n${choicesGuide.trim()}`) : HTML_ANSWERS,
		"A tool call interrupted by a restart may already have taken effect: check the current state before repeating it.",
	].join("\n");
}

/**
 * Reads the instructions file for each request. The agent can edit it, so a link that leads out of its directory (to
 * the bot's own files) is not followed.
 */
export function createInstructionsReader(path: string): () => Promise<string> {
	return async () => {
		const file = await readInside(dirname(path), path, MAX_INSTRUCTIONS_BYTES);
		if (file === undefined) return wrap(path, "none");
		return wrap(path, file.cut ? `${file.text}\n[truncated: file is larger than 64 KB]` : file.text);
	};
}

function wrap(path: string, body: string): string {
	return `<project_instructions path=${JSON.stringify(path)}>\n${body.trim()}\n</project_instructions>`;
}

/**
 * System prompt: a constant preamble and the project instructions file. The instructions section is always present
 * (a missing file renders "none"), so the prompt cache is not invalidated by a section appearing or disappearing.
 */
export function createPromptExtension(options: {
	instructionsPath: string;
	rich?: boolean;
	/** Read per request: the owner's choices guide (`ChannelHooks.choicesGuide`), or undefined for the default. */
	choicesGuide?: () => string | undefined;
}): Extension {
	const instructions = createInstructionsReader(options.instructionsPath);
	return defineExtension({
		name: "prompt",
		sections: [
			section(
				"preamble",
				(input) => preambleText(input.agent.cwd ?? input.env?.cwd, options.rich, options.choicesGuide?.()),
				{ tag: false },
			),
			section("agents_md", () => instructions(), { tag: false }),
		],
	});
}

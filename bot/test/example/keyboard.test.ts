import assert from "node:assert/strict";
import { test } from "node:test";
import { markChosen, shortenButtonsData } from "../../src/format/rich.ts";
import { TelegramApiError } from "../../src/telegram/errors.ts";
import { createGrammyPort } from "../../src/telegram/grammy-port.ts";
import { BUTTONS_ONLY_TEXT, liftKeyboard, splitQuestions } from "../../src/telegram/keyboard.ts";
import { FakeBotApi } from "../fixtures/fake-bot-api.ts";

const button = (data: string, label = data, more = "") =>
	`<tg-button type="callback_data" data="${data}"${more}>${label}</tg-button>`;
const row = (...buttons: string[]) => `<tg-button-row>${buttons.join("")}</tg-button-row>`;
const link = '<tg-button type="url" url="https://example.com/?a=1&amp;b=2">Open</tg-button>';
const key = (data: string, text = data) => ({ text, callback_data: data });

test("keyboard: a tag row is one keyboard row, a button line is its own row, the text keeps the rest", () => {
	assert.deepEqual(liftKeyboard(`Update **now**?\n\n${row(button("Yes"), button("No"))}`), {
		markdown: "Update **now**?",
		keyboard: [[key("Yes"), key("No")]],
	});
	const lines = `Which day?\n\n${button("Friday")}\n\n${button("Saturday")}\r\n${button("tg-other:Which day?", "Other…")}\n\nNo hurry.`;
	assert.deepEqual(liftKeyboard(lines), {
		markdown: "Which day?\n\nNo hurry.",
		keyboard: [[key("Friday")], [key("Saturday")], [key("tg-other:Which day?", "Other…")]],
	});
	const spread = `Go?\n<tg-button-row align="center">\n  ${button("Yes")}\n  ${button("No")}\n</tg-button-row>`;
	assert.deepEqual(liftKeyboard(spread), { markdown: "Go?", keyboard: [[key("Yes"), key("No")]] });
	assert.deepEqual(liftKeyboard(`Go? ${row(button("Yes"))}`), { markdown: "Go?", keyboard: [[key("Yes")]] });
	assert.deepEqual(liftKeyboard(`${button("Yes")}\n\nAfter`), { markdown: "After", keyboard: [[key("Yes")]] });
});

test("keyboard: entities are decoded, tags leave labels, only the keyboard's own styles are kept", () => {
	const label = '<tg-emoji emoji-id="1">👍</tg-emoji> R&amp;D &lt;b&gt; &#8212; &hellip;';
	assert.deepEqual(liftKeyboard(`Q?\n\n${button("a &quot;b&quot; &#x26; `c`", label, ' style="danger"')}`).keyboard, [
		[{ text: "👍 R&D <b> — …", callback_data: 'a "b" & `c`', style: "danger" }],
	]);
	assert.deepEqual(liftKeyboard(`Q?\n\n${button("a", "a", ' style="link"')}`).keyboard, [[key("a")]]);
	assert.deepEqual(liftKeyboard(`Q?\n\n${row(button("a"), link)}`).keyboard, [
		[key("a"), { text: "Open", url: "https://example.com/?a=1&b=2" }],
	]);
});

test("keyboard: buttons in code, sentences, tables, folds and link rows stay in the text", () => {
	for (const text of [
		`Write\n\n\`\`\`html\n${button("a")}\n${row(button("b"))}\n\`\`\``,
		`Write\n\n~~~~\n~~~\n${button("a")}\n~~~~`,
		`1. Write\n\n- \`\`\`\n  ${button("a")}\n  \`\`\``,
		`Write \`${row(button("a"))}\` for a row`,
		`Write \`\`\n${button("a")}\n\`\` for a button`,
		`Press ${button("a")} to go on`,
		`${button("a", "1️⃣")} yes`,
		`- ${row(button("a"))}`,
		`> ${row(button("a"))}`,
		`| a | b |\n|---|---|\n| ${button("a")} | ${row(button("b"))} |`,
		`<table><tr><td>\n${button("a")}\n</td></tr></table>`,
		`<details><summary>More</summary>\n<details>\n</details>\n\n${button("a")}\n</details>`,
		`See\n\n${link}`,
		`See\n\n${row(button("a"), '<tg-button type="web_app" url="https://example.com">App</tg-button>')}`,
		`Too long\n\n${button("x".repeat(65))}`,
		"No buttons at all  \n",
	])
		assert.deepEqual(liftKeyboard(text), { markdown: text, keyboard: [] });
	const both = `Use \`<tg-button>\` and \`\`\`x\`\`\`:\n\n\`\`\`\n${button("a")}\n\`\`\`\n\n${button("b")}`;
	assert.deepEqual(liftKeyboard(both), {
		markdown: `Use \`<tg-button>\` and \`\`\`x\`\`\`:\n\n\`\`\`\n${button("a")}\n\`\`\``,
		keyboard: [[key("b")]],
	});
});

test("keyboard: a message of only buttons gets a text; cut data goes out as cut", () => {
	assert.deepEqual(liftKeyboard(row(button("Yes"))), { markdown: BUTTONS_ONLY_TEXT, keyboard: [[key("Yes")]] });
	const long = shortenButtonsData(`Q?\n${button(`${"a".repeat(80)}1`, "1")}\n${button(`${"a".repeat(80)}2`, "2")}`);
	const keys = liftKeyboard(long).keyboard.flat();
	assert.deepEqual(keys, [key("a".repeat(64), "1"), key(`${"a".repeat(62)}#2`, "2")]);
});

test("keyboard: a marked choice becomes disabled buttons, the chosen one with a check mark", () => {
	const text = `Go?\n\n${row(button("Yes &#8212; go", "Yes", ' style="primary"'), button("No"))}`;
	assert.deepEqual(liftKeyboard(markChosen(text, "Yes — go") ?? ""), {
		markdown: "Go?",
		keyboard: [
			[
				{ text: "✅ Yes", style: "success", disabled: {} },
				{ text: "No", disabled: {} },
			],
		],
	});
});

test("questions: each question with its own buttons is a piece; one question is never cut", () => {
	const first = `Intro.\n\nWhich day?\n\n${button("Friday")}\n\n${button("Saturday")}`;
	const second = `How long?\n\n${row(button("1 h"), button("2 h"))}`;
	assert.deepEqual(splitQuestions(`${first}\n\n${second}\n\nThanks.`), [first, `${second}\n\nThanks.`]);
	assert.deepEqual(splitQuestions(`${first}\n\n---\n\n${second}`), [first, second], "a rule at the cut is dropped");
	for (const one of [
		first,
		`${second}\n\nThanks.\n`,
		`Pick\n\n${row(button("1"), button("2"))}\n\n${row(button("3"))}\n\n${link}\n\n---\n\n${button("4")}`,
		`${first}\n\n\`\`\`\nCode\n\n${button("x")}\n\`\`\``,
		"No buttons",
	])
		assert.deepEqual(splitQuestions(one), [one]);
});

test("grammy port: rich sends and edits carry the keyboard; an edit without buttons clears it", async (t) => {
	const server = new FakeBotApi();
	const apiRoot = await server.start();
	t.after(() => server.stop());
	const port = createGrammyPort({ token: "42:fake", apiRoot });
	const text = `Go?\n\n${row(button("Yes"), button("No"))}`;
	const id = await port.sendMessage(5, text, { rich: true, replyTo: 9, threadId: 37 });
	await port.editMessageText(5, id, markChosen(text, "No") ?? "", { rich: true });
	await port.editMessageText(5, id, "Go?\n\n_✅ No_", { rich: true });
	await port.editMessageText(5, id, `Literal ${row(button("Yes"))}`, { html: true });
	await port.sendMessage(5, "**no buttons**", { rich: true });
	const [sent, marked, closed, html, plain] = server.calls.map((call) => call.body);
	assert.deepEqual(sent, {
		chat_id: 5,
		rich_message: { markdown: "Go?" },
		reply_parameters: { message_id: 9, allow_sending_without_reply: true },
		message_thread_id: 37,
		reply_markup: { inline_keyboard: [[key("Yes"), key("No")]] },
	});
	assert.deepEqual(marked?.rich_message, { markdown: "Go?" });
	assert.deepEqual(marked?.reply_markup, {
		inline_keyboard: [
			[
				{ text: "Yes", disabled: {} },
				{ text: "✅ No", style: "success", disabled: {} },
			],
		],
	});
	assert.deepEqual(closed?.reply_markup, { inline_keyboard: [] });
	assert.deepEqual([html?.text, html?.reply_markup], [`Literal ${row(button("Yes"))}`, { inline_keyboard: [] }]);
	assert.ok(!Object.hasOwn(plain ?? {}, "reply_markup"));
	await assert.rejects(port.editMessageText(5, id, `Literal ${row(button("Yes"))}`, {}), TelegramApiError);
});

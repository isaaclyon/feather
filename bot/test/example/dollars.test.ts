import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeDollars } from "../../src/format/code.ts";
import { createGrammyPort } from "../../src/telegram/grammy-port.ts";
import { FakeBotApi } from "../fixtures/fake-bot-api.ts";

test("dollars: amounts are escaped, also when the model escaped them or put them in a tag", () => {
	assert.equal(escapeDollars("at $2,500, move **$1,500**."), "at &#36;2,500, move **&#36;1,500**.");
	assert.equal(escapeDollars("\\$5 and \\\\$6 and \\*"), "&#36;5 and \\\\&#36;6 and \\*");
	assert.equal(escapeDollars("<td>$5</td> $$"), "<td>&#36;5</td> &#36;&#36;");
});

test("dollars: code keeps them", () => {
	for (const text of ["`$HOME`", "``a ` $b``", "```sh\necho $A $B\n```", "- ~~~\n  $A\n  ~~~", "```sh\n$A"])
		assert.equal(escapeDollars(text), text);
	assert.equal(escapeDollars("`$A` $5\n\n```\n$B\n```\n$6"), "`$A` &#36;5\n\n```\n$B\n```\n&#36;6");
});

test("dollars: rich sends, edits and drafts escape the text, not the keyboard", async (t) => {
	const server = new FakeBotApi();
	const apiRoot = await server.start();
	t.after(() => server.stop());
	const port = createGrammyPort({ token: "42:fake", apiRoot });
	const text = '$5 or $10?\n\n<tg-button-row><tg-button type="callback_data" data="$5">$5</tg-button></tg-button-row>';
	const id = await port.sendMessage(5, text.replace("$10", "$20"), { rich: true });
	await port.editMessageText(5, id, text, { rich: true });
	await port.sendDraft(5, 1, "$5 or $10?");
	const [sent, edited, draft] = server.calls.map((call) => call.body);
	assert.deepEqual(sent?.rich_message, { markdown: "&#36;5 or &#36;20?" });
	for (const body of [edited, draft]) assert.deepEqual(body?.rich_message, { markdown: "&#36;5 or &#36;10?" });
	assert.deepEqual(sent?.reply_markup, {
		inline_keyboard: [[{ text: "$5", callback_data: "$5" }]],
	});
});

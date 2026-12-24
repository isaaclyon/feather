import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeDollars } from "../../src/telegram/dollars.ts";
import { createGrammyPort } from "../../src/telegram/grammy-port.ts";
import { FakeBotApi } from "../fixtures/fake-bot-api.ts";

test("dollars: prices, tickers and price ranks are escaped", () => {
	for (const [text, expected] of [
		["**about $940–$1,520 for 2 nights**", "**about \\$940–\\$1,520 for 2 nights**"],
		["$5 to $7", "\\$5 to \\$7"],
		["5$ and 6$ there", "5\\$ and 6\\$ there"],
		["| $401 | ~$940 |\n|---|---|\n| $.50/$.75 | $5 |", "| \\$401 | ~\\$940 |\n|---|---|\n| \\$.50/\\$.75 | \\$5 |"],
		["$AAPL/$TSLA", "\\$AAPL/\\$TSLA"],
		["Cafe ($$) or Diner ($$$)", "Cafe (\\$\\$) or Diner (\\$\\$\\$)"],
		["$$ cheap\n$$$ pricey", "\\$\\$ cheap\n\\$\\$\\$ pricey"],
		["<details><summary>$5</summary>\n\n$6\n</details>", "<details><summary>\\$5</summary>\n\n\\$6\n</details>"],
		["`$1` $2 and $3", "`$1` \\$2 and \\$3"],
		["```sh\necho $A $B\n```\n$2 or $3", "```sh\necho $A $B\n```\n\\$2 or \\$3"],
		["It costs $5 when $x$ is 1", "It costs \\$5 when $x$ is 1"],
	] as const) {
		assert.equal(escapeDollars(text), expected);
		assert.equal(escapeDollars(expected), expected, "escaping twice changes nothing");
	}
});

test("dollars: formulas, code, links and HTML blocks stay", () => {
	for (const text of [
		"So $x^2 + y^2$, $2x + 3$.",
		"$$E = mc^2$$",
		"- $$\n  E = mc^2\n  $$",
		"```math\n$a $b\n```",
		"- ```sh\n  echo $A $B\n  ```",
		"``echo $A ` $B``",
		"https://example.com/?$a=1&$b=2",
		"<table><tr><td>$5</td><td>$6</td></tr></table>",
		'<tg-button type="url" url="https://example.com/$1$2">Pay $5 or $6</tg-button>',
		"<tg-math>x$y$z</tg-math>",
	])
		assert.equal(escapeDollars(text), text);
});

test("dollars: the port escapes rich sends, edits and drafts, not HTML", async (t) => {
	const server = new FakeBotApi();
	const apiRoot = await server.start();
	t.after(() => server.stop());
	const port = createGrammyPort({ token: "42:fake", apiRoot });
	const id = await port.sendMessage(5, "$1–$2", { rich: true });
	await port.editMessageText(5, id, "$3–$4", { rich: true });
	await port.sendDraft(5, 7, "$1–$2");
	await port.sendMessage(5, "$1–$2", { html: true });
	const bodies = server.calls.map((call) => call.body);
	assert.deepEqual(
		bodies.slice(0, 3).map((body) => body?.rich_message),
		["\\$1–\\$2", "\\$3–\\$4", "\\$1–\\$2"].map((markdown) => ({ markdown })),
	);
	assert.equal(bodies[3]?.text, "$1–$2");
});

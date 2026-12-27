import assert from "node:assert/strict";
import { test } from "node:test";
import { linkOf, parseReading, webLink } from "../../src/jobs/watch.ts";

test("a reading is the last line, and anything unclear is not one", () => {
	assert.deepEqual(parseReading('log\n{"found":false,"now":" full \\n today "}\n'), {
		found: false,
		now: "full today",
	});
	for (const bad of [
		"",
		"null",
		"[]",
		"found",
		'{"found":"no","now":"x"}',
		'{"found":true}',
		'{"found":true,"now":" "}',
	])
		assert.equal(parseReading(bad), undefined, bad);
	assert.equal(parseReading('{"found":true,"now":"x","link":"javascript:1"}')?.link, undefined);
});

test("a script's link is used only on the watched site", () => {
	const watch = { link: "https://a.example/x" };
	assert.equal(linkOf(watch, { found: true, now: "", link: "https://a.example/y" }), "https://a.example/y");
	assert.equal(linkOf(watch, { found: true, now: "", link: "https://a.example.evil/y" }), watch.link);
	assert.equal(linkOf(watch, { found: true, now: "" }), watch.link);
	assert.equal(webLink("file:///etc/passwd"), undefined);
});

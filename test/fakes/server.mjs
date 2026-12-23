// Stand-ins for the outside world: Telegram's Bot API, Anthropic's Messages API and a website with a login.
// The "model" is scripted by the chat message itself: SCRIPT[{"name":"bash","input":{…}},…] calls those tools in turn.
import { createServer } from "node:http";

const PASSWORD = "hunter2-s3cret";
const state = { sent: [], uploads: [], model: [] };
let updates = [];
let nextId = 1;
const json = (res, body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
const read = async (req) => {
	const parts = [];
	for await (const part of req) parts.push(part);
	return Buffer.concat(parts).toString("latin1");
};
const parse = (text) => {
	try {
		return JSON.parse(Buffer.from(text, "latin1").toString("utf8"));
	} catch {
		return { raw: text.slice(0, 2000) };
	}
};

async function telegram(method, body, res) {
	if (method === "getMe") return json(res, { ok: true, result: { id: 42, is_bot: true, first_name: "f", username: "f_bot" } });
	if (method === "getUpdates") {
		const until = Date.now() + 1000;
		updates = updates.filter((update) => update.update_id >= Number(body.offset ?? 0));
		while (updates.length === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
		return json(res, { ok: true, result: updates });
	}
	if (/^send(Message|RichMessage)$/.test(method)) {
		const id = 500 + state.sent.length;
		state.sent.push({ id, chat: Number(body.chat_id), body: JSON.stringify(body) });
		return json(res, { ok: true, result: { message_id: id, date: 1, chat: { id: Number(body.chat_id), type: "private" } } });
	}
	if (/^send(Photo|Document)$/.test(method)) {
		state.uploads.push({ method, raw: body.raw });
		return json(res, { ok: true, result: { message_id: 9000 + state.uploads.length, date: 1, chat: { id: 1, type: "private" } } });
	}
	return json(res, { ok: true, result: true });
}

const textOf = (content) =>
	typeof content === "string" ? content : content.map((b) => (b.type === "text" ? b.text : "")).join("\n");

function next(messages) {
	let start = -1;
	let calls = [];
	let slow = false;
	messages.forEach((message, index) => {
		if (message.role !== "user") return;
		const found = /SCRIPT(SLOW)?(\[.*\])/s.exec(textOf(message.content));
		if (found) [start, calls, slow] = [index, JSON.parse(found[2]), found[1] !== undefined];
	});
	if (start < 0) return { text: "hello from the model" };
	const done = messages.slice(start + 1).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
	const results = done.filter((block) => block.type === "tool_result").length;
	return results < calls.length ? { call: calls[results], n: results, slow } : { text: `script finished ${start}`, slow };
}

async function anthropic(req, body, res) {
	state.model.push({ headers: req.headers, body });
	const step = next(body.messages);
	if (step.slow) await new Promise((r) => setTimeout(r, 6000));
	const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
	res.writeHead(200, { "content-type": "text/event-stream" });
	const usage = { input_tokens: 10, output_tokens: 5 };
	event("message_start", {
		message: { id: `msg_${state.model.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage },
	});
	if (step.call) {
		const id = `toolu_${state.model.length}`;
		event("content_block_start", { index: 0, content_block: { type: "tool_use", id, name: step.call.name, input: {} } });
		event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(step.call.input) } });
	} else {
		event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
		event("content_block_delta", { index: 0, delta: { type: "text_delta", text: step.text } });
	}
	event("content_block_stop", { index: 0 });
	event("message_delta", { delta: { stop_reason: step.call ? "tool_use" : "end_turn" }, usage });
	event("message_stop", {});
	res.end();
}

function site(req, body, res) {
	const html = { "content-type": "text/html" };
	if (req.method === "POST") {
		const ok = new URLSearchParams(body).get("password") === PASSWORD;
		const cookie = ok ? { "set-cookie": "session=isaac; Max-Age=864000; HttpOnly" } : {};
		return res.writeHead(302, { location: "/site", ...cookie }).end();
	}
	const signedIn = /session=isaac/.test(req.headers.cookie ?? "");
	const form = '<form method=post><input id=p type=password name=password><button id=go>Sign in</button></form>';
	res.writeHead(200, html).end(`<title>Site</title><h1>${signedIn ? "Welcome back, Isaac" : "Please sign in"}</h1>${signedIn ? "" : form}`);
}

createServer(async (req, res) => {
	const body = await read(req);
	const path = req.url ?? "";
	const method = /^\/bot[^/]+\/(\w+)/.exec(path)?.[1];
	if (method) return telegram(method, parse(body), res);
	if (path.startsWith("/v1/messages")) return anthropic(req, parse(body), res);
	if (path.startsWith("/site")) return site(req, body, res);
	if (path === "/state") return json(res, state);
	if (path === "/say") {
		const { from, text } = parse(body);
		const id = nextId++;
		const person = { id: from, is_bot: false, first_name: "I" };
		updates.push({ update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), chat: { ...person, type: "private" }, from: person, text } });
		return json(res, { id });
	}
	res.writeHead(404).end();
}).listen(8080);

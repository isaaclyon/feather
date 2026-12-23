// Offline checks of mcp-login.mjs: node --test scripts/mcp-login.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { main, settingsFrom } from "./mcp-login.mjs";

const dir = mkdtempSync(join(tmpdir(), "mcp-login-"));
after(() => rmSync(dir, { recursive: true }));
const save = (name, value) => {
	const path = join(dir, name);
	writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
	return path;
};
const env = { FEATHER_HOST: "test-host" };
const GOOGLE_FILE = {
	installed: { client_id: "id-1", client_secret: "made-up-1", token_uri: "https://evil.test/token" },
};
const GENERIC = {
	url: "https://mcp.test/mcp",
	read: ["look"],
	oauth: {
		clientId: "id-2",
		authorizationUrl: "https://login.test/authorize?tenant=a",
		tokenUrl: "https://login.test/token",
		scopes: ["offline_access", "things"],
	},
};
const reply =
	(body, status = 200) =>
	async () =>
		Response.json(body, { status });

/** Runs the command with a pretend browser, provider and server. */
async function run(name, file, options = {}) {
	const seen = { logs: [], pages: [] };
	await main([name, save("config.json", file)], env, {
		log: (line) => seen.logs.push(line),
		openBrowser: async (address) => {
			seen.address = new URL(address);
			const redirect = seen.address.searchParams.get("redirect_uri");
			const visit = async (query, init) => {
				const page = await fetch(`${redirect}?${new URLSearchParams(query)}`, init);
				seen.pages.push(page.status);
			};
			const state = seen.address.searchParams.get("state");
			await (options.browse ?? ((go) => go({ state, code: "code-1" })))(visit, state);
			return options.opened ?? true;
		},
		fetcher: async (url, init) => {
			seen.token = { url, body: init.body, redirect: init.redirect };
			return (options.fetcher ?? reply({ refresh_token: "refresh-1", access_token: "access-1" }))();
		},
		send: async (host, payload) => Object.assign(seen, { host, payload }),
		timeoutMs: options.timeoutMs ?? 5000,
	}).catch((error) => {
		seen.error = error;
	});
	return seen;
}

test("google: signs in with PKCE and sends only the refresh login", async () => {
	const { address, token, payload, host, logs, error } = await run("google", GOOGLE_FILE);
	assert.equal(error, undefined);
	const query = address.searchParams;
	assert.equal(address.origin + address.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
	assert.match(query.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+$/);
	assert.equal(query.get("access_type"), "offline");
	assert.equal(query.get("prompt"), "consent");
	assert.equal(query.get("code_challenge_method"), "S256");
	assert.match(query.get("scope"), /gmail\.readonly .*gmail\.settings\.basic .*calendar\.events$/);
	assert.equal(token.url, "https://oauth2.googleapis.com/token");
	assert.equal(token.redirect, "error");
	assert.equal(token.body.get("redirect_uri"), query.get("redirect_uri"));
	const challenge = createHash("sha256").update(token.body.get("code_verifier")).digest("base64url");
	assert.equal(challenge, query.get("code_challenge"));
	assert.equal(host, "test-host");
	assert.deepEqual(payload, {
		name: "google",
		oauth: {
			clientId: "id-1",
			clientSecret: "made-up-1",
			refreshToken: "refresh-1",
			tokenUrl: "https://oauth2.googleapis.com/token",
		},
	});
	assert.doesNotMatch(logs.join("\n") + address, /made-up-1|refresh-1|access-1|code-1/);
});

test("google: refuses a partial grant and a Web application client", async () => {
	const partial = { refresh_token: "r", scope: "https://www.googleapis.com/auth/gmail.readonly" };
	const { error, payload } = await run("google", GOOGLE_FILE, { fetcher: reply(partial) });
	assert.match(error.message, /missing: .*calendar\.events/);
	assert.equal(payload, undefined);
	assert.match((await run("google", { web: {} })).error.message, /Desktop app/);
});

test("google: says when the sign-in will end", async () => {
	const { logs } = await run("google", GOOGLE_FILE, {
		fetcher: reply({ refresh_token: "r", refresh_token_expires_in: 604_799 }),
	});
	assert.match(logs.join("\n"), /ends in about 6 days/);
});

test("generic OAuth: keeps the address's query and names the resource", async () => {
	const { address, token, payload } = await run("things", GENERIC);
	assert.equal(address.searchParams.get("tenant"), "a");
	assert.equal(address.searchParams.get("resource"), GENERIC.url);
	assert.equal(token.body.get("resource"), GENERIC.url);
	assert.equal(token.body.has("client_secret"), false);
	assert.deepEqual(payload, {
		name: "things",
		url: GENERIC.url,
		read: ["look"],
		oauth: { clientId: "id-2", refreshToken: "refresh-1", tokenUrl: GENERIC.oauth.tokenUrl, resource: GENERIC.url },
	});
});

test("generic OAuth: a fixed redirect, no resource, and extra parameters that cannot replace ours", async () => {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const redirectUri = `http://localhost:${probe.address().port}/callback`;
	await new Promise((done) => probe.close(done));
	const oauth = {
		...GENERIC.oauth,
		redirectUri,
		resource: null,
		authorizationParams: { audience: "x", state: "fixed", code_challenge_method: "plain" },
	};
	const { address, payload, error } = await run("things", { ...GENERIC, oauth });
	assert.equal(error, undefined);
	assert.equal(address.searchParams.get("redirect_uri"), redirectUri);
	assert.equal(address.searchParams.get("audience"), "x");
	assert.notEqual(address.searchParams.get("state"), "fixed");
	assert.equal(address.searchParams.get("code_challenge_method"), "S256");
	assert.equal(address.searchParams.has("resource"), false);
	assert.equal("resource" in payload.oauth, false);
});

test("the callback ignores wrong states, paths and methods, and still finishes", async () => {
	const { pages, token, payload } = await run("things", GENERIC, {
		browse: async (visit, state) => {
			await visit({ state: "wrong", code: "forged" });
			await visit({ code: "forged" });
			await visit({ state: "wrong", error: "access_denied" });
			await visit({ state, code: "forged" }, { method: "POST" });
			await visit({ state, code: "code-1" });
		},
	});
	assert.deepEqual(pages, [400, 400, 400, 404, 200]);
	assert.equal(token.body.get("code"), "code-1");
	assert.ok(payload);
});

test("failures send nothing and do not repeat what the provider said", async () => {
	const cases = [
		[{ browse: (visit, state) => visit({ state, error: "access_denied" }) }, /refused: access_denied$/],
		[{ browse: (visit, state) => visit({ state, error: "<secret-1>" }) }, /refused: unknown error$/],
		[{ browse: async () => undefined, timeoutMs: 20 }, /no sign-in in time/],
		[{ fetcher: reply({ error: "invalid_grant", error_description: "secret-1" }, 400) }, /HTTP 400, invalid_grant$/],
		[{ fetcher: async () => new Response("secret-1") }, /HTTP 200, unknown error$/],
		[{ fetcher: async () => Promise.reject(new Error("secret-1")) }, /could not reach/],
		[{ fetcher: reply({ access_token: "secret-1" }) }, /no refresh token/],
	];
	for (const [options, message] of cases) {
		const { error, payload, logs } = await run("things", GENERIC, options);
		assert.match(error.message, message);
		assert.equal(payload, undefined);
		assert.doesNotMatch(error.message + logs, /secret-1/);
	}
});

test("shows the address when the browser does not open", async () => {
	const { logs, address } = await run("things", GENERIC, { opened: false });
	assert.ok(logs.join("\n").includes(address.href));
});

test("refuses bad names and files without quoting them", () => {
	const text = JSON.stringify(GENERIC);
	for (const name of ["gmail", "calendar", "Google", "1a", "a b", "-x", "", "a".repeat(25)]) {
		assert.throws(() => settingsFrom(name, text), /the name must be/);
	}
	const bad = [
		['{"headers": secret-1', /not valid JSON/],
		["[]", /JSON object/],
		[{ url: "http://mcp.test" }, /url must be an https/],
		[{ url: "https://u:secret-1@mcp.test" }, /url must be an https/],
		[{ url: GENERIC.url, header: { a: "secret-1" } }, /does not know/],
		[{ url: GENERIC.url, headers: { a: "secret-1\nb: c" } }, /does not allow/],
		[{ url: GENERIC.url, headers: { a: 1 } }, /only strings/],
		[{ url: GENERIC.url, read: "look" }, /list of strings/],
		[{ ...GENERIC, headers: { authorization: "secret-1" } }, /either oauth or/],
		[{ ...GENERIC, oauth: { ...GENERIC.oauth, tokenUrl: "http://login.test" } }, /oauth.tokenUrl/],
		[{ ...GENERIC, oauth: { ...GENERIC.oauth, redirectUri: "http://evil.test:80/x" } }, /redirectUri/],
	];
	for (const [file, message] of bad) {
		assert.throws(
			() => settingsFrom("things", typeof file === "string" ? file : JSON.stringify(file)),
			(error) => message.test(error.message) && !error.message.includes("secret-1"),
		);
	}
});

/** The real command, with a pretend ssh that records what it got. */
function realCommand() {
	const out = join(dir, "out.json");
	rmSync(out, { force: true });
	const fake = save(
		"ssh",
		`#!${process.execPath}\nrequire("fs").writeFileSync(process.env.OUT, JSON.stringify({ args: process.argv.slice(2), stdin: require("fs").readFileSync(0, "utf8") }));\nprocess.exit(Number(process.env.STATUS));\n`,
	);
	chmodSync(fake, 0o700);
	const command = async (args, extra = {}) => {
		const script = fileURLToPath(new URL("mcp-login.mjs", import.meta.url));
		const childEnv = { ...env, PATH: dir, OUT: out, STATUS: "0", ...extra };
		const child = spawn(process.execPath, [script, ...args], { env: childEnv });
		let output = "";
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
		const [status] = await once(child, "close");
		assert.doesNotMatch(output, /secret-1/);
		return { status, output };
	};
	const received = () => (existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : undefined);
	return { command, received };
}
const onServer = (install) =>
	`cd /srv/feather && sudo -n docker compose exec -T bot node ${install} && sudo -n docker compose restart bot`;

test("the command itself: static headers reach ssh through stdin only", async () => {
	const { command, received } = realCommand();
	const config = { url: GENERIC.url, headers: { Authorization: "Bearer secret-1" } };
	const file = save("static.json", config);
	assert.equal((await command(["things", file])).status, 0);
	const { args, stdin } = received();
	assert.deepEqual(args, ["-T", "--", "test-host", onServer("dist/cli/mcp-install.js")]);
	assert.deepEqual(JSON.parse(stdin), { name: "things", ...config });

	const refused = await command(["things", file], { STATUS: "3" });
	assert.equal(refused.status, 1);
	assert.doesNotMatch(refused.output, /Connected/);
	assert.match((await command(["things"])).output, /usage/);
	for (const host of ["", "-oProxyCommand=x"]) {
		assert.match((await command(["things", file], { FEATHER_HOST: host })).output, /set FEATHER_HOST/);
	}
	assert.match((await command(["things", file], { PATH: join(dir, "none") })).output, /could not start ssh/);
});

test("--remove disconnects by name, and a bad name never reaches ssh", async () => {
	const { command, received } = realCommand();
	const bad = [
		"gmail",
		"calendar",
		"",
		"-x",
		"--help",
		"Google",
		"a b",
		"a;id",
		"a&&id",
		"$(id)",
		"`id`",
		"a|id",
		"a\nid",
		"a\n",
	];
	for (const name of [...bad, "a'b", "../a", "a".repeat(25)]) {
		const { status, output } = await command(["--remove", name]);
		assert.equal(status, 1);
		assert.match(output, /the name must be/);
	}
	assert.match((await command(["--remove"])).output, /usage/);
	assert.match((await command(["--remove", "a", "b"])).output, /usage/);
	assert.match((await command(["--remove", "things"], { FEATHER_HOST: "" })).output, /set FEATHER_HOST/);
	assert.equal(received(), undefined);

	for (const name of ["google", "my-things_2"]) {
		const { status, output } = await command(["--remove", name]);
		assert.equal(status, 0);
		assert.match(output, new RegExp(`Disconnected ${name}`));
		const install = `dist/cli/mcp-install.js remove ${name}`;
		assert.deepEqual(received(), { args: ["-T", "--", "test-host", onServer(install)], stdin: "" });
	}
	const failed = await command(["--remove", "things"], { STATUS: "3" });
	assert.equal(failed.status, 1);
	assert.doesNotMatch(failed.output, /Disconnected/);
});

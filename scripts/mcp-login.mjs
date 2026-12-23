// Connects a remote MCP server to the assistant: node scripts/mcp-login.mjs <google|name> <file.json>
// Disconnects one again: node scripts/mcp-login.mjs --remove <name>
// Signs in here, in this machine's browser, then sends the result to the server over SSH. See docs/mcp-login.md.
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const remote = (operation) =>
	`cd /srv/feather && sudo -n docker compose exec -T bot node dist/cli/mcp-install.js${operation} && sudo -n docker compose restart bot`;
const GOOGLE = {
	authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
	tokenUrl: "https://oauth2.googleapis.com/token",
	// Google's list for its Gmail and Calendar MCP servers. Sending mail is part of compose and modify.
	scopes: [
		"gmail.readonly",
		"gmail.compose",
		"gmail.modify",
		"gmail.settings.basic",
		"calendar.calendarlist.readonly",
		"calendar.events.freebusy",
		"calendar.events.readonly",
		"calendar.events",
	].map((scope) => `https://www.googleapis.com/auth/${scope}`),
	// Without prompt=consent, Google gives a refresh token only the first time.
	authorizationParams: { access_type: "offline", prompt: "consent" },
};
const RESERVED = new Set(["google", "gmail", "calendar"]);
const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

/** A problem with a message that is safe to print. Any other error may quote a secret. */
class LoginError extends Error {}
const fail = (message) => {
	throw new LoginError(message);
};
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";

function record(value, where, allowed) {
	if (!isRecord(value)) fail(`${where} must be an object`);
	const unknown = Object.keys(value).filter((key) => allowed && !allowed.includes(key));
	if (unknown.length > 0) fail(`${where} has a setting this command does not know; allowed: ${allowed.join(", ")}`);
	return value;
}

function httpsUrl(value, where) {
	const url = isText(value) && URL.canParse(value) ? new URL(value) : undefined;
	if (url?.protocol !== "https:" || url.username || url.password || url.hash) {
		fail(`${where} must be an https:// address without a login or #fragment`);
	}
	return value;
}

function strings(value, where) {
	if (!Array.isArray(value) || !value.every(isText)) fail(`${where} must be a list of strings`);
	return value;
}

function stringMap(value, where) {
	if (!Object.values(record(value, where)).every((item) => typeof item === "string")) {
		fail(`${where} must contain only strings`);
	}
	return value;
}

function headersFrom(value) {
	const headers = stringMap(value, "headers");
	try {
		new Headers(headers);
	} catch {
		fail("headers has a name or value that HTTP does not allow");
	}
	return headers;
}

function redirectFrom(value) {
	const url = isText(value) && URL.canParse(value) ? new URL(value) : undefined;
	const bad = url?.protocol !== "http:" || !LOOPBACK.has(url.hostname) || !url.port || url.username || url.password;
	if (bad || url.search || url.hash) fail("oauth.redirectUri must look like http://127.0.0.1:8123/callback");
	return value;
}

function googleSettings(file) {
	if (isRecord(file.web)) fail("this is a Web application client; create one of type Desktop app instead");
	const client = file.installed;
	if (!isRecord(client) || !isText(client.client_id) || !isText(client.client_secret)) {
		fail("this is not the JSON file Google offers for a Desktop app OAuth client");
	}
	// The addresses in the file are ignored: the sign-in must go to Google.
	return {
		payload: { name: "google" },
		login: { ...GOOGLE, clientId: client.client_id, clientSecret: client.client_secret },
	};
}

const OAUTH_KEYS = [
	"clientId",
	"clientSecret",
	"authorizationUrl",
	"tokenUrl",
	"scopes",
	"resource",
	"redirectUri",
	"authorizationParams",
];

function oauthFrom(value, url) {
	const oauth = record(value, "oauth", OAUTH_KEYS);
	if (!isText(oauth.clientId)) fail("oauth.clientId is missing");
	if (oauth.clientSecret !== undefined && !isText(oauth.clientSecret)) fail("oauth.clientSecret must be a string");
	return {
		clientId: oauth.clientId,
		clientSecret: oauth.clientSecret,
		authorizationUrl: httpsUrl(oauth.authorizationUrl, "oauth.authorizationUrl"),
		tokenUrl: httpsUrl(oauth.tokenUrl, "oauth.tokenUrl"),
		scopes: strings(oauth.scopes ?? [], "oauth.scopes"),
		// The MCP standard asks for it; null leaves it out for providers that refuse it.
		resource: oauth.resource === null ? undefined : httpsUrl(oauth.resource ?? url, "oauth.resource"),
		redirectUri: oauth.redirectUri === undefined ? undefined : redirectFrom(oauth.redirectUri),
		authorizationParams: stringMap(oauth.authorizationParams ?? {}, "oauth.authorizationParams"),
	};
}

function genericSettings(name, file) {
	record(file, "the file", ["url", "headers", "read", "oauth"]);
	const payload = { name, url: httpsUrl(file.url, "url") };
	if (file.headers !== undefined) payload.headers = headersFrom(file.headers);
	if (file.read !== undefined) payload.read = strings(file.read, "read");
	if (file.oauth === undefined) return { payload };
	if (Object.keys(payload.headers ?? {}).some((key) => key.toLowerCase() === "authorization")) {
		fail("use either oauth or an Authorization header, not both");
	}
	return { payload, login: oauthFrom(file.oauth, payload.url) };
}

/** Strict, because the name also becomes part of a shell command on the server. */
function checkName(name) {
	if (name !== "google" && (!/^[a-z][a-z0-9_-]{0,23}$/.test(name) || RESERVED.has(name))) {
		fail("the name must be google, or up to 24 of a-z 0-9 _ - starting with a letter (gmail and calendar are taken)");
	}
}

/** What to send, and how to sign in first (`login`, absent for static headers). */
export function settingsFrom(name, text) {
	checkName(name);
	let file;
	try {
		file = JSON.parse(text);
	} catch {
		fail("the file is not valid JSON"); // JSON.parse's own message quotes the file
	}
	if (!isRecord(file)) fail("the file must hold a JSON object");
	return name === "google" ? googleSettings(file) : genericSettings(name, file);
}

const sameText = (a, b) => {
	const hash = (text) => createHash("sha256").update(text).digest();
	return timingSafeEqual(hash(a), hash(b));
};
/** An OAuth error code is safe to print; the provider's description may not be. */
const errorCode = (value) => (typeof value === "string" && /^[a-z_]{1,60}$/.test(value) ? value : "unknown error");

function respond(response, status, text) {
	response.writeHead(status, {
		"content-type": "text/plain; charset=utf-8",
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		connection: "close",
	});
	response.end(text);
}

/** The address the browser asked for, if this request can be its return from the sign-in page. */
function returnAddress(request, host, pathname) {
	const target = `http://${host}${request.url}`;
	if (request.method !== "GET" || request.headers.host !== host || !URL.canParse(target)) return undefined;
	const url = new URL(target);
	return url.pathname === pathname ? url : undefined;
}

/** Listens on this machine only, for the browser's return from the sign-in page. */
async function listen(redirectUri, state) {
	const wanted = new URL(redirectUri ?? "http://127.0.0.1:0");
	const { promise, resolve: finish, reject } = Promise.withResolvers();
	promise.catch(() => undefined); // may settle before anyone waits
	let host;
	const server = createServer((request, response) => {
		const query = returnAddress(request, host, wanted.pathname)?.searchParams;
		if (!query) return respond(response, 404, "Not found");
		// A stray or forged request must not end the wait for the real one.
		if (!sameText(query.get("state") ?? "", state)) {
			return respond(response, 400, "This is not the current sign-in.");
		}
		const code = query.get("code");
		if (query.has("error") || !code) {
			respond(response, 400, "The sign-in did not work. See the terminal.");
			return reject(new LoginError(`sign-in refused: ${errorCode(query.get("error"))}`));
		}
		respond(response, 200, "Signed in. You can close this tab and return to the terminal.");
		finish(code);
	});
	server.listen(Number(wanted.port), "127.0.0.1");
	await once(server, "listening").catch((error) => fail(`cannot listen on port ${wanted.port}: ${error.code}`));
	host = `${wanted.hostname}:${server.address().port}`;
	return { code: promise, redirectUri: redirectUri ?? `http://${host}`, close: () => server.close() };
}

function authorizationAddress(login, { state, challenge, redirectUri }) {
	const url = new URL(login.authorizationUrl);
	const params = {
		...login.authorizationParams,
		response_type: "code",
		client_id: login.clientId,
		redirect_uri: redirectUri,
		state,
		code_challenge: challenge,
		code_challenge_method: "S256",
		...(login.scopes.length > 0 && { scope: login.scopes.join(" ") }),
		...(login.resource && { resource: login.resource }),
	};
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	return url.href;
}

async function exchange(login, { code, verifier, redirectUri }, fetcher) {
	const body = new URLSearchParams({
		grant_type: "authorization_code",
		code,
		code_verifier: verifier,
		redirect_uri: redirectUri,
		client_id: login.clientId,
		...(login.clientSecret && { client_secret: login.clientSecret }),
		...(login.resource && { resource: login.resource }),
	});
	const options = { method: "POST", headers: { accept: "application/json" }, body, redirect: "error" };
	const response = await fetcher(login.tokenUrl, { ...options, signal: AbortSignal.timeout(30_000) }).catch(() =>
		fail("could not reach the token address"),
	);
	const token = await response.json().catch(() => undefined);
	if (!response.ok || !isRecord(token) || token.error) {
		fail(`the provider did not give a token: HTTP ${response.status}, ${errorCode(token?.error)}`);
	}
	return token;
}

function checkToken(token, login) {
	if (!isText(token.refresh_token)) {
		fail("the provider gave no refresh token; it may need a scope such as offline_access");
	}
	if (typeof token.scope !== "string") return;
	const granted = new Set(token.scope.split(" "));
	const missing = login.scopes.filter((scope) => !granted.has(scope));
	// Google lets the owner untick single permissions. Other providers may rename scopes, so do not judge theirs.
	if (login.tokenUrl === GOOGLE.tokenUrl && missing.length > 0) {
		fail(`tick every permission on Google's page; missing: ${missing.join(", ")}`);
	}
}

/** Sign in through the browser; returns the `oauth` part of what the server stores. */
export async function signIn(login, { openBrowser, fetcher, log, timeoutMs }) {
	const state = randomBytes(32).toString("base64url");
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const callback = await listen(login.redirectUri, state);
	let timer;
	let code;
	try {
		const { redirectUri } = callback;
		const address = authorizationAddress(login, { state, challenge, redirectUri });
		log("Sign in and allow access in the browser window that opens.");
		if (!(await openBrowser(address))) log(`The browser did not open. Open this address on this machine:\n${address}`);
		const late = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new LoginError("no sign-in in time; run the command again")), timeoutMs);
		});
		code = await Promise.race([callback.code, late]);
	} finally {
		clearTimeout(timer);
		callback.close();
	}
	const token = await exchange(login, { code, verifier, redirectUri: callback.redirectUri }, fetcher);
	checkToken(token, login);
	if (Number(token.refresh_token_expires_in) > 0) {
		const days = Math.floor(Number(token.refresh_token_expires_in) / 86_400);
		log(`Note: this sign-in ends in about ${days} days. See "Sign-in ends early" in docs/mcp-login.md.`);
	}
	return {
		clientId: login.clientId,
		...(login.clientSecret && { clientSecret: login.clientSecret }),
		refreshToken: token.refresh_token,
		tokenUrl: login.tokenUrl,
		...(login.resource && { resource: login.resource }),
	};
}

async function openInBrowser(address) {
	const child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [address], { stdio: "ignore" });
	const [status] = await once(child, "close").catch(() => [1]);
	return status === 0;
}

/** The payload goes through stdin, so it appears in no process list. */
async function sendOverSsh(host, payload) {
	await overSsh(host, remote(""), JSON.stringify(payload));
}

async function removeOverSsh(host, name) {
	checkName(name);
	await overSsh(host, remote(` remove ${name}`), "");
}

async function overSsh(host, command, input) {
	const child = spawn("ssh", ["-T", "--", host, command], { stdio: ["pipe", "inherit", "inherit"] });
	child.stdin.on("error", () => undefined); // ssh ended early; its exit status tells
	child.stdin.end(input);
	const [status] = await once(child, "close").catch(() => fail("could not start ssh"));
	if (status !== 0) fail("the server did not confirm the change; its message is above");
}

function hostFrom(env) {
	const host = env.FEATHER_HOST ?? "";
	if (!/^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/.test(host)) fail("set FEATHER_HOST to the server's SSH name");
	return host;
}

export async function main(args, env, overrides = {}) {
	const log = overrides.log ?? console.error;
	if (args.length !== 2) fail("usage: node scripts/mcp-login.mjs <google|name> <file.json>, or --remove <name>");
	if (args[0] === "--remove") {
		await removeOverSsh(hostFrom(env), args[1]);
		return log(`Disconnected ${args[1]}. To end its access fully, also remove it in your account with the provider.`);
	}
	await connect(args, hostFrom(env), log, overrides);
}

async function connect([name, path], host, log, overrides) {
	const text = await readFile(path, "utf8").catch((error) => fail(`cannot read the file: ${error.code}`));
	const { payload, login } = settingsFrom(name, text);
	if (login) {
		payload.oauth = await signIn(login, {
			openBrowser: overrides.openBrowser ?? openInBrowser,
			fetcher: overrides.fetcher ?? fetch,
			timeoutMs: overrides.timeoutMs ?? 300_000,
			log,
		});
	}
	log("Sending it to the server.");
	await (overrides.send ?? sendOverSsh)(host, payload);
	log(`Connected ${name}. You can delete the file, or keep it somewhere private.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2), process.env).catch((error) => {
		console.error(error instanceof LoginError ? `Error: ${error.message}` : "Error: the login failed unexpectedly");
		process.exitCode = 1;
	});
}

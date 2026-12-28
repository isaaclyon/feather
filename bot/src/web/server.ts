import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { errorSummary, type Logger } from "../runtime/log.ts";
import { type Access, fromProxy, same, tailscaleAllowed } from "./access.ts";
import { BadRequest, type Hub } from "./hub.ts";
import type { ModelLogin } from "./model-login.ts";
import type { Push } from "./push.ts";

const COOKIE = "feather_key";
const MAX_BODY = 200_000;
const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".woff2": "font/woff2",
};
const SECURITY = {
	"Content-Security-Policy":
		"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
};

function cookieOf(req: IncomingMessage): string {
	const pair = (req.headers.cookie ?? "").split("; ").find((each) => each.startsWith(`${COOKIE}=`));
	return pair?.slice(COOKIE.length + 1) ?? "";
}

function json(res: ServerResponse, status: number, value: unknown): void {
	res.writeHead(status, { ...SECURITY, "Content-Type": "application/json", "Cache-Control": "no-store" });
	res.end(JSON.stringify(value));
}

type Body = Record<string, unknown>;

async function bodyOf(req: IncomingMessage): Promise<Body> {
	// A form on another site cannot send this type without asking first.
	if (!req.headers["content-type"]?.startsWith("application/json")) throw new BadRequest("Send JSON.");
	let text = "";
	req.setEncoding("utf8");
	for await (const chunk of req) {
		text += chunk;
		if (text.length > MAX_BODY) throw new BadRequest("That message is too long.");
	}
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value === "object" && value !== null) return value as Body;
	} catch {
		// Answered below.
	}
	throw new BadRequest("Send a JSON object.");
}

function textIn(body: Body, key: string, max: number): string {
	const value = body[key];
	if (typeof value !== "string" || value.trim() === "" || value.length > max)
		throw new BadRequest(`${key} must be text of 1 to ${max} characters.`);
	return value.trim();
}

const optional = (body: Body, key: string, max = 200): string | undefined =>
	body[key] === undefined ? undefined : textIn(body, key, max);

type Action = (hub: Hub, id: string, body: Body) => Promise<void>;
const ACTIONS: Record<string, Action> = {
	messages: (hub, id, body) => hub.send(id, textIn(body, "text", 100_000), textIn(body, "requestId", 100)),
	read: (hub, id, body) => hub.read(id, Number(body.entry) || 0),
	rename: (hub, id, body) => hub.rename(id, textIn(body, "title", 80)),
	configure: (hub, id, body) =>
		hub.configure(id, { model: optional(body, "model"), thinking: optional(body, "thinking") }),
	stop: (hub, id) => hub.stopRun(id),
	retry: (hub, id) => hub.retry(id),
	compact: (hub, id) => hub.compact(id),
	archive: (hub, id) => hub.archive(id),
	restore: (hub, id) => hub.restore(id),
	edit: (hub, id, body) =>
		hub.editRoutine(id, {
			title: optional(body, "title", 60),
			prompt: optional(body, "prompt", 4000),
			command: optional(body, "command", 2000),
			cron: optional(body, "cron"),
			at: optional(body, "at"),
		}),
	decide: (hub, id, body) => hub.decide(id, textIn(body, "approval", 200), body.allow === true),
	routine: (hub, id, body) => hub.routine(id, textIn(body, "action", 20)),
};

/** Server-sent events: only what the owner should hear about, for an app that sends the notifications itself. */
function alerts(hub: Hub, res: ServerResponse): void {
	res.writeHead(200, { ...SECURITY, "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
	res.write(": listening\n\n");
	const leave = hub.listenAlerts((alert) => res.write(`event: alert\ndata: ${JSON.stringify(alert)}\n\n`));
	const beat = setInterval(() => res.write(": still here\n\n"), 20_000);
	res.on("close", () => {
		clearInterval(beat);
		leave();
	});
}

/** Server-sent events: the chat list whenever it changes, and the messages of the one chat this window shows. */
function stream(hub: Hub, id: string | null, res: ServerResponse): void {
	const unview = id === null ? () => {} : hub.view(id);
	res.writeHead(200, { ...SECURITY, "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
	const send = (event: string, value: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
	const page = () => {
		if (id === null) return;
		try {
			send("page", { id, ...hub.page(id) });
		} catch {
			send("page", { id, gone: true });
		}
	};
	send("models", hub.models());
	send("chats", hub.rows());
	send("archived", hub.archived());
	page();
	const leave = hub.listen((changed) => {
		send("chats", hub.rows());
		send("archived", hub.archived());
		if (id !== null && changed.has(id)) page();
	});
	const beat = setInterval(() => res.write(": still here\n\n"), 20_000);
	res.on("close", () => {
		clearInterval(beat);
		unview();
		leave();
	});
}

async function serveFile(webDir: string, path: string, res: ServerResponse): Promise<void> {
	const file = resolve(webDir, `.${path === "/" ? "/index.html" : path}`);
	const type = TYPES[extname(file)];
	const data =
		type !== undefined && file.startsWith(webDir + sep) ? await readFile(file).catch(() => undefined) : undefined;
	if (data === undefined) return json(res, 404, { error: "Not found" });
	res.writeHead(200, { ...SECURITY, "Content-Type": type, "Cache-Control": "no-cache" });
	res.end(data);
}

type ServerOptions = {
	readonly hub: Hub;
	readonly access: Access;
	readonly webDir: string;
	readonly log: Logger;
	readonly push: Push;
	readonly modelLogin: ModelLogin;
	/** For the settings page. */
	readonly connections: readonly string[];
	readonly problems: readonly string[];
};

async function login(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
	const { key: given } = await bodyOf(req);
	if (typeof given !== "string" || !same(given.trim(), key)) return json(res, 401, { error: "That key is not right." });
	res.setHeader("Set-Cookie", `${COOKIE}=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
	json(res, 200, {});
}

/** Actions on the app as a whole; those on one chat are in ACTIONS. */
const APP_ACTIONS: Record<string, (options: ServerOptions, body: Body) => Promise<unknown>> = {
	"/api/chats": async ({ hub }, body) => ({ id: await hub.create(optional(body, "title") ?? "") }),
	"/api/when": ({ hub }, body) => hub.understand(textIn(body, "when", 200)),
	"/api/push/add": async ({ push }, body) => {
		if (!(await push.add(body.subscription))) throw new BadRequest("This browser's push service is not supported.");
		return {};
	},
	"/api/push/remove": async ({ push }, body) => {
		await push.remove(body.endpoint);
		return {};
	},
	"/api/push/test": async ({ push }) => {
		await push.send({ title: "Feather", body: "Notifications work.", chatId: "", unread: 0 });
		return {};
	},
	"/api/model-login/start": ({ modelLogin }) => modelLogin.start(),
	"/api/model-login/finish": async ({ modelLogin }, body) => {
		const problem = await modelLogin.finish(textIn(body, "code", 4000));
		if (problem !== undefined) throw new BadRequest(problem);
		return {};
	},
};

async function post(options: ServerOptions, path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
	const body = await bodyOf(req);
	if (Object.hasOwn(APP_ACTIONS, path)) return json(res, 200, await APP_ACTIONS[path]?.(options, body));
	const [, id, name] = /^\/api\/chats\/(\d+)\/([a-z]+)$/.exec(path) ?? [];
	const action = name !== undefined && Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : undefined;
	if (id === undefined || action === undefined) return json(res, 404, { error: "Not found" });
	await action(options.hub, id, body);
	json(res, 200, {});
}

async function status({ push, modelLogin, connections, problems }: ServerOptions): Promise<unknown> {
	return { signedIn: await modelLogin.signedIn(), pushKey: push.publicKey, connections, problems };
}

async function api(options: ServerOptions, url: URL, path: string, req: IncomingMessage, res: ServerResponse) {
	if (req.method === "POST") return post(options, path, req, res);
	if (path === "/api/events") return stream(options.hub, url.searchParams.get("chat"), res);
	if (path === "/api/alerts") return alerts(options.hub, res);
	if (path === "/api/me") return json(res, 200, await status(options));
	json(res, 404, {});
}

/** Whether Tailscale's user may come in. Logs the device, for when one can't; never keys, cookies or messages. */
function admit({ access, log }: ServerOptions, req: IncomingMessage, path: string): boolean {
	const allowed = tailscaleAllowed(req.headers, access);
	const device = String(req.headers["x-forwarded-for"] ?? "");
	if (!allowed || path === "/" || path === "/api/me") log.info("web_visit", { path, allowed, device });
	return allowed;
}

async function route(options: ServerOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
	const { access } = options;
	const url = new URL(req.url ?? "/", "http://feather");
	const { path, proxied } = fromProxy(url.pathname, access);
	const allowed = !proxied || admit(options, req, path);
	if (!allowed) return json(res, 403, { error: "This Tailscale account or device can't use Feather." });
	// The app itself holds nothing private; everything behind /api/ needs the key or Tailscale.
	if (!path.startsWith("/api/")) return serveFile(resolve(options.webDir), path, res);
	if (proxied) return api(options, url, path, req, res);
	if (req.method === "POST" && path === "/api/login") return login(req, res, access.key);
	if (!same(cookieOf(req), access.key)) return json(res, 401, { error: "Sign in first." });
	return api(options, url, path, req, res);
}

function failed(error: unknown, res: ServerResponse, log: Logger): void {
	const known = error instanceof BadRequest;
	if (!known) log.warn("web_request_failed", { error: errorSummary(error) });
	if (res.headersSent) res.end();
	else json(res, known ? 400 : 500, { error: known ? error.message : errorSummary(error) });
}

export function createWebServer(options: ServerOptions): Server {
	return createServer((req, res) => {
		route(options, req, res).catch((error: unknown) => failed(error, res, options.log));
	});
}

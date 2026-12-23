import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensurePrivateDir, makePrivate } from "../runtime/private-dir.ts";

export const MCP_FILE = "mcp.sqlite";
export function withMcp(plugins: readonly string[], dataDir: string) {
	return !plugins.includes("mcp") && existsSync(join(dataDir, MCP_FILE)) ? [...plugins, "mcp"] : plugins;
}

export type OAuth = {
	clientId: string;
	clientSecret?: string;
	refreshToken: string;
	tokenUrl: string;
	resource?: string;
};
export type Connection = {
	name: string;
	url?: string;
	headers?: Record<string, string>;
	read?: string[];
	oauth?: OAuth;
};

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

function https(value: unknown) {
	if (!nonempty(value) || !URL.canParse(value)) return false;
	const url = new URL(value);
	return url.protocol === "https:" && !url.username && !url.password && !url.hash;
}

export function validName(name: unknown): name is string {
	return typeof name === "string" && /^[a-z][a-z0-9_-]{0,23}$/.test(name) && name !== "gmail" && name !== "calendar";
}

/** Only the installer writes these records. No command, interpolation, discovery or paths supplied by the workspace. */
function valid(value: unknown): value is Connection {
	if (!record(value) || !validName(value.name)) return false;
	const { name, url, headers, read, oauth } = value;
	if (Object.keys(value).some((k) => !["name", "url", "headers", "read", "oauth"].includes(k))) return false;
	if (oauth !== undefined && !validOAuth(oauth)) return false;
	if (name === "google") {
		return (
			url === undefined &&
			headers === undefined &&
			read === undefined &&
			record(oauth) &&
			oauth.tokenUrl === "https://oauth2.googleapis.com/token" &&
			oauth.resource === undefined
		);
	}
	if (!https(url)) return false;
	if (read !== undefined && !validReads(read)) return false;
	return validHeaders(headers, oauth);
}

function validReads(value: unknown) {
	return Array.isArray(value) && value.every(nonempty);
}

function validOAuth(oauth: unknown) {
	if (!record(oauth) || !nonempty(oauth.clientId) || !nonempty(oauth.refreshToken) || !https(oauth.tokenUrl))
		return false;
	if (oauth.clientSecret !== undefined && !nonempty(oauth.clientSecret)) return false;
	if (oauth.resource !== undefined && !https(oauth.resource)) return false;

	return true;
}

function validHeaders(headers: unknown, oauth: unknown) {
	if (headers === undefined) return true;
	return (
		record(headers) &&
		Object.entries(headers).every(
			([key, v]) =>
				/^[a-zA-Z0-9_-]+$/.test(key) &&
				!/^(host|content-length|transfer-encoding|connection)$/i.test(key) &&
				!(oauth && /^authorization$/i.test(key)) &&
				nonempty(v) &&
				!/[\r\n]/.test(v),
		)
	);
}

/** A reconnect changes the id, so an outstanding approval or token rotation can't apply to a different account. */
export async function openMcpStore(dataDir: string) {
	await ensurePrivateDir(dataDir);
	const path = join(dataDir, MCP_FILE);
	const db = new DatabaseSync(path);
	try {
		await makePrivate([path]);
		db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
			CREATE TABLE IF NOT EXISTS connections(name TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, config TEXT NOT NULL)`);
		const active = db.prepare("SELECT 1 FROM connections WHERE id=?");
		return {
			install(value: unknown) {
				if (!valid(value)) throw new Error("Invalid MCP connection");
				db.prepare("INSERT OR REPLACE INTO connections(name,id,config) VALUES(?,?,?)").run(
					value.name,
					randomUUID(),
					JSON.stringify(value),
				);
			},
			remove(name: string) {
				if (!validName(name)) throw new Error("Invalid connection name");
				db.prepare("DELETE FROM connections WHERE name=?").run(name);
			},
			list() {
				return db
					.prepare("SELECT id,config FROM connections ORDER BY name")
					.all()
					.map(({ id, config }) => {
						const value: unknown = JSON.parse(String(config));
						if (!valid(value)) throw new Error("Invalid stored MCP connection");
						return { id: String(id), ...value };
					});
			},
			active: (id: string) => Boolean(active.get(id)),
			rotate(id: string, token: string) {
				const result = db
					.prepare("UPDATE connections SET config=json_set(config,'$.oauth.refreshToken',?) WHERE id=?")
					.run(token, id);
				if (!result.changes) throw new Error("MCP connection changed");
			},
			close: () => db.close(),
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

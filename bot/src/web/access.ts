import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { join } from "node:path";

export type Access = {
	/** Opens the app without Tailscale, through a link or the sign-in form. */
	readonly key: string;
	/**
	 * The path Tailscale Serve puts before every request. Who is asking comes in headers that any program or container
	 * on this machine could send too; only the proxy knows this path.
	 */
	readonly proxyKey: string;
	/** Tailscale logins, lowercase. Empty: nobody gets in through Tailscale. */
	readonly users: readonly string[];
	/** Tailscale addresses. Empty: any device of those users. */
	readonly devices: readonly string[];
};

/** A random key that is made once and kept in the data directory. */
export async function savedKey(dataDir: string, name: string): Promise<string> {
	const path = join(dataDir, name);
	const saved = await readFile(path, "utf8").catch(() => "");
	if (saved.trim() !== "") return saved.trim();
	const key = randomBytes(24).toString("base64url");
	await writeFile(path, `${key}\n`, { mode: 0o600 });
	return key;
}

export function same(given: string, key: string): boolean {
	const [a, b] = [Buffer.from(given), Buffer.from(key)];
	return a.length === b.length && timingSafeEqual(a, b);
}

const one = (value: string | string[] | undefined): string =>
	typeof value === "string" ? value.trim().toLowerCase() : "";

export function tailscaleAllowed(headers: IncomingHttpHeaders, { users, devices }: Access): boolean {
	return (
		users.includes(one(headers["tailscale-user-login"])) &&
		(devices.length === 0 || devices.includes(one(headers["x-forwarded-for"])))
	);
}

/** The path as the app knows it, and whether Tailscale's proxy sent the request. */
export function fromProxy(pathname: string, { proxyKey }: Access): { path: string; proxied: boolean } {
	const [, first = "", ...rest] = pathname.split("/");
	return same(first, proxyKey) ? { path: `/${rest.join("/")}`, proxied: true } : { path: pathname, proxied: false };
}

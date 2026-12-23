import type { AuthProvider } from "@earendil-works/pi-mcp";
import type { OAuth } from "./mcp-store.ts";

function bearer(data: Record<string, unknown>) {
	if (
		typeof data.access_token !== "string" ||
		!data.access_token ||
		(data.token_type && String(data.token_type).toLowerCase() !== "bearer")
	)
		throw new Error("Invalid MCP token response");

	return data.access_token;
}

/** One in-flight refresh per connection (including the two Google services). Cache access tokens only in memory. */
export function mcpAuth(oauth: OAuth, rotate: (refreshToken: string) => void): AuthProvider {
	let refreshToken = oauth.refreshToken;
	let cached: { token: string; until: number } | undefined;
	let refreshing: Promise<string> | undefined;
	function refreshBody() {
		const body = new URLSearchParams({
			grant_type: "refresh_token",
			client_id: oauth.clientId,
			refresh_token: refreshToken,
		});
		if (oauth.clientSecret) body.set("client_secret", oauth.clientSecret);
		if (oauth.resource) body.set("resource", oauth.resource);
		return body;
	}
	async function refresh() {
		const body = refreshBody();
		const response = await fetch(oauth.tokenUrl, {
			method: "POST",
			body,
			redirect: "error",
			signal: AbortSignal.timeout(15000),
		});
		if (!response.ok) throw new Error("MCP sign-in expired");
		const data = (await response.json()) as Record<string, unknown>;
		const token = bearer(data);
		if (typeof data.refresh_token === "string" && data.refresh_token && data.refresh_token !== refreshToken) {
			rotate(data.refresh_token);
			refreshToken = data.refresh_token;
		}
		const seconds = typeof data.expires_in === "number" ? data.expires_in : 300;
		cached = { token, until: Date.now() + Math.max(0, seconds - 60) * 1000 };
		return cached.token;
	}
	return {
		async token() {
			if (cached && cached.until > Date.now()) return cached.token;
			refreshing ??= refresh().finally(() => {
				refreshing = undefined;
			});
			return refreshing;
		},
		async onUnauthorized({ response, token }) {
			if (response.status !== 401) throw new Error("Insufficient MCP scope");
			if (cached?.token === token) cached = undefined;
		},
	};
}

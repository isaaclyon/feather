import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { silentLogger } from "../../src/runtime/log.ts";
import { Hub } from "../../src/web/hub.ts";
import { ModelLogin } from "../../src/web/model-login.ts";
import { openWebAgent } from "../../src/web/open.ts";
import { type Alert, Push } from "../../src/web/push.ts";
import { createWebServer } from "../../src/web/server.ts";
import type { newFaux } from "../helpers/agent.ts";

export const KEY = "test-key";
export const PROXY = "proxy-path";
type Faux = ReturnType<typeof newFaux>;

export async function startWeb(dir: string, faux: Faux, now: () => number = Date.now) {
	const models = createModels();
	models.setProvider(faux.provider);
	const agent = await openWebAgent(
		{
			provider: "faux",
			modelId: "faux-1",
			thinkingLevel: "off",
			workdir: join(dir, "work"),
			dataDir: join(dir, "data"),
			authFile: join(dir, "data", "auth.json"),
			contextCap: 150_000,
			tz: "UTC",
			localShell: true,
			env: { PATH: process.env.PATH, HOME: dir },
		},
		{ log: silentLogger, models, now },
	);
	const hub = new Hub(agent, silentLogger);
	await hub.start();
	const alerts: Alert[] = [];
	hub.onAlert = (alert) => void alerts.push(alert);
	const server = createWebServer({
		hub,
		access: { key: KEY, proxyKey: PROXY, users: ["me@example.com"], devices: ["100.64.0.1"] },
		webDir: "web",
		log: silentLogger,
		push: await Push.open(join(dir, "data"), "mailto:me@example.com", silentLogger),
		modelLogin: new ModelLogin(agent.models, "faux"),
		connections: agent.connections,
		problems: agent.problems,
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const post = (path: string, body: unknown = {}, cookie = `feather_key=${KEY}`) =>
		fetch(base + path, {
			method: "POST",
			headers: { "Content-Type": "application/json", cookie },
			body: JSON.stringify(body),
		});
	const say = async (id: string, text: string, requestId: string = crypto.randomUUID()) => {
		const res = await post(`/api/chats/${id}/messages`, { text, requestId });
		assert.equal(res.status, 200, await res.text());
	};
	return {
		alerts,
		hub,
		base,
		post,
		say,
		close: async () => {
			server.close();
			server.closeAllConnections();
			await hub.stop();
			await agent.close();
		},
	};
}

export async function until<T>(read: () => T | undefined | false): Promise<T> {
	const end = Date.now() + 10_000;
	for (;;) {
		const value = read();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for: ${read}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

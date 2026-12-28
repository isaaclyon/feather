import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import webpush, { type PushSubscription } from "web-push";
import { errorSummary, type Logger } from "../runtime/log.ts";

type Saved = { keys: { publicKey: string; privateKey: string }; devices: PushSubscription[] };
export type Alert = { title: string; body: string; chatId: string; unread: number };
const MAX_DEVICES = 20;

/** Only the push services of browsers: the address comes from the page, and the server will call it. */
const SERVICES = /(^|\.)(push\.apple\.com|googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

function subscription(value: unknown): PushSubscription | undefined {
	const { endpoint, keys } = (value ?? {}) as Partial<PushSubscription>;
	if (typeof endpoint !== "string" || !URL.canParse(endpoint)) return undefined;
	const url = new URL(endpoint);
	if (url.protocol !== "https:" || !SERVICES.test(url.hostname)) return undefined;
	if (typeof keys?.p256dh !== "string" || typeof keys.auth !== "string") return undefined;
	return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** Notifications for the devices that asked for them. */
export class Push {
	readonly #path: string;
	readonly #log: Logger;
	readonly #saved: Saved;
	readonly #subject: string;

	private constructor(path: string, saved: Saved, subject: string, log: Logger) {
		this.#path = path;
		this.#saved = saved;
		this.#subject = subject;
		this.#log = log;
	}

	static async open(dataDir: string, subject: string, log: Logger): Promise<Push> {
		const path = join(dataDir, "push.json");
		const text = await readFile(path, "utf8").catch(() => undefined);
		const saved = text === undefined ? { keys: webpush.generateVAPIDKeys(), devices: [] } : (JSON.parse(text) as Saved);
		const push = new Push(path, saved, subject, log);
		if (text === undefined) await push.#save();
		return push;
	}

	get publicKey(): string {
		return this.#saved.keys.publicKey;
	}

	async #save(): Promise<void> {
		await writeFile(`${this.#path}.new`, JSON.stringify(this.#saved), { mode: 0o600 });
		await rename(`${this.#path}.new`, this.#path);
	}

	async add(value: unknown): Promise<boolean> {
		const device = subscription(value);
		if (device === undefined) return false;
		const others = this.#saved.devices.filter(({ endpoint }) => endpoint !== device.endpoint);
		this.#saved.devices = [...others, device].slice(-MAX_DEVICES);
		await this.#save();
		return true;
	}

	async remove(endpoint: unknown): Promise<void> {
		this.#saved.devices = this.#saved.devices.filter((device) => device.endpoint !== endpoint);
		await this.#save();
	}

	async send(alert: Alert): Promise<void> {
		const vapidDetails = { subject: this.#subject, ...this.#saved.keys };
		await Promise.all(
			this.#saved.devices.map(async (device) => {
				try {
					await webpush.sendNotification(device, JSON.stringify(alert), { vapidDetails, timeout: 10_000 });
				} catch (error) {
					const { statusCode } = error as { statusCode?: number };
					if (statusCode === 404 || statusCode === 410) await this.remove(device.endpoint);
					else this.#log.warn("push_failed", { status: statusCode, error: errorSummary(error) });
				}
			}),
		);
	}
}

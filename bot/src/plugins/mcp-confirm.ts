import { randomUUID } from "node:crypto";
import type { ChatAddress } from "../channel/docs.ts";
import type { PluginContext } from "./load.ts";
import { MAX_SHOWN_CHARS, safeJson } from "./mcp-gate.ts";

// Google is already in a call. A stale button after a restart must not resume or reissue it.
const pending = new Map<string, { chatId: number; messageId: number; finish: (allow: boolean) => void }>();
const PREFIX = "tg-google:";
export function acceptGoogleTap(data: string, chatId: number, messageId: number) {
	if (!data.startsWith(PREFIX)) return false;
	const item = pending.get(data.slice(0, -1));
	if (item?.chatId === chatId && item.messageId === messageId) item.finish(data.endsWith("y"));
	return true;
}

export async function confirmGoogle(
	telegram: PluginContext["telegram"],
	chat: ChatAddress | undefined,
	tool: string,
	text: string,
	signal: AbortSignal,
) {
	if (!chat || !telegram.rich || !telegram.canNotify?.(chat.chatId) || signal.aborted) return false;
	const body = `**Google also needs permission**\n\n\`\`\`\n${safeJson({ tool, question: text })}\n\`\`\``;
	if (body.length > MAX_SHOWN_CHARS) return false;
	const key = PREFIX + randomUUID();
	const row = `<tg-button-row><tg-button type="callback_data" data="${key}y">Allow once</tg-button><tg-button type="callback_data" data="${key}n">Deny</tg-button></tg-button-row>`;
	const port = telegram.port();
	const { chatId, threadId } = chat;
	const messageId = await port.sendMessage(chatId, `${body}\n\n${row}`, { threadId, rich: true }, signal);
	const timeout = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
	const allow = await new Promise<boolean>((resolve) => {
		function finish(yes: boolean) {
			pending.delete(key);
			timeout.removeEventListener("abort", deny);
			resolve(yes);
		}
		function deny() {
			finish(false);
		}
		pending.set(key, { chatId, messageId, finish });
		if (timeout.aborted) deny();
		else timeout.addEventListener("abort", deny, { once: true });
	});
	void port
		.editMessageText(chatId, messageId, `${body}\n\n${allow ? "✅ Allowed once" : "Not approved"}`, { rich: true })
		.catch(() => {});
	return allow && !signal.aborted;
}

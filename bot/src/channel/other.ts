import { telegramErrorSummary } from "../telegram/errors.ts";
import { type ChatAddress, topic } from "./docs.ts";
import type { ChannelRuntime } from "./scope.ts";

/** Callback data of an "Other" button: the user types the answer. What follows the colon says what is asked. */
const OTHER = /^tg-other(?::(.*))?$/s;
const ASK = "Type your answer";

export const isOther = (data: string): boolean => OTHER.test(data);

/**
 * A tap on "Other" admits nothing: it opens a reply to a short message naming the question, so the typed answer
 * reaches the model with the question it belongs to. False when Telegram refused it, so the buttons stay usable.
 */
export async function askOther(rt: ChannelRuntime, data: string, address: ChatAddress): Promise<boolean> {
	const about = OTHER.exec(data)?.[1]?.trim();
	try {
		await rt.port.sendMessage(address.chatId, about ? `✍️ ${about}` : `✍️ ${ASK}`, {
			...topic(address.threadId),
			forceReply: ASK,
		});
		return true;
	} catch (error) {
		rt.log.warn("other_ask_failed", { chat: address.chatId, ...telegramErrorSummary(error) });
		return false;
	}
}

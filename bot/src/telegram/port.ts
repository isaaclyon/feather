export type ChatAction = "typing" | "upload_photo" | "upload_document";

export type SendOptions = {
	/** Omit for the main chat. Edits are addressed by message id alone. */
	readonly threadId?: number;
	/** Parse as Telegram HTML; plain text otherwise. */
	readonly html?: boolean;
	/** Suppress a notification for this new message. */
	readonly silent?: boolean;
	/** The text is rich Markdown sent as a rich message (`sendRichMessage`, `rich_message` edits). */
	readonly rich?: boolean;
	/** With `rich`: only what is marked up as a link is one, for text from websites and scripts. */
	readonly literal?: boolean;
	/** Reply to this message of the chat (sent anyway if it is gone). */
	readonly replyTo?: number;
	/** Open a reply to this message in the user's app, with this hint in the empty field. */
	readonly forceReply?: string;
	/** One inline button under a text message (rich messages carry their own); an edit without it removes it. */
	readonly button?: { readonly text: string; readonly data: string };
	/** No automatic retries: a 429 or network error is returned to the caller at once (previews, typing). */
	readonly fast?: boolean;
};

export type BotCommandSpec = { readonly command: string; readonly description: string };

/**
 * The Telegram surface the channel uses; the grammY implementation is `createGrammyPort`, tests use fakes. Methods
 * throw `TelegramApiError`, `TelegramUnknown` (non-idempotent call with unknown outcome) or `TelegramUnavailable`.
 */
export interface TelegramPort {
	sendMessage(chatId: number, text: string, options: SendOptions, signal?: AbortSignal): Promise<number>;
	editMessageText(
		chatId: number,
		messageId: number,
		text: string,
		options: SendOptions,
		signal?: AbortSignal,
	): Promise<void>;
	/** Delete up to 100 messages; ids that do not exist are skipped. Telegram refuses messages older than 48 hours. */
	deleteMessages(chatId: number, messageIds: readonly number[], signal?: AbortSignal): Promise<void>;
	/** Show or update the ephemeral rich draft `draftId` (private chats), with a stop button. */
	sendDraft(chatId: number, draftId: number, markdown: string, signal?: AbortSignal, threadId?: number): Promise<void>;
	/** Stop the loading state of a tapped inline button. */
	answerCallbackQuery(queryId: string, signal?: AbortSignal): Promise<void>;
	sendChatAction(chatId: number, action: ChatAction, signal?: AbortSignal, threadId?: number): Promise<void>;
	sendPhoto(
		chatId: number,
		path: string,
		caption: string | undefined,
		signal?: AbortSignal,
		threadId?: number,
	): Promise<number>;
	sendDocument(
		chatId: number,
		path: string,
		caption: string | undefined,
		signal?: AbortSignal,
		threadId?: number,
	): Promise<number>;
	/** `getFile`: the server path to download, and the size when Telegram reports it. */
	getFile(fileId: string, signal?: AbortSignal): Promise<{ path: string; size?: number }>;
	/** Download a file returned by `getFile`. The URL carries the bot token; implementations must not log it. */
	downloadFile(filePath: string, signal: AbortSignal): Promise<Response>;
	setMyCommands(commands: readonly BotCommandSpec[]): Promise<void>;
}

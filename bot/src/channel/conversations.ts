import type { Context } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationId,
	configure,
	type Harness,
	type ModelRef,
} from "@earendil-works/pi-durable";
import { AgentChoice, type Choice, selectAgent } from "./choice.ts";
import { ChatInfo, ChatMap, chatKey, topic } from "./docs.ts";

export type AgentDefaults = {
	readonly model: ModelRef;
	readonly thinkingLevel: ModelThinkingLevel;
	readonly cwd: string;
};

/** One durable conversation per Telegram chat/topic, created on first contact in one commit. */
export class ConversationDirectory {
	readonly #harness: Harness;
	readonly #defaults: AgentDefaults;
	readonly #models: Models | undefined;
	readonly #cache = new Map<string, ConversationId>();

	constructor(harness: Harness, defaults: AgentDefaults, models?: Models) {
		this.#models = models;
		this.#harness = harness;
		this.#defaults = defaults;
	}

	async get(chatId: number, context: Context, threadId?: number): Promise<Conversation> {
		const key = chatKey(chatId, threadId);
		const id = this.#cache.get(key) ?? (await this.#lookupOrCreate(chatId, context, threadId));
		this.#cache.set(key, id);
		const conversation = await this.#harness.conversation(id, context);
		if (conversation === undefined) throw new Error(`Conversation ${id} of chat ${chatId} is missing`);
		return conversation;
	}

	#lookupOrCreate(chatId: number, context: Context, threadId?: number): Promise<ConversationId> {
		const defaults = this.#defaults;
		const key = chatKey(chatId, threadId);
		return this.#harness.commit(async (tx) => {
			const map = await tx.doc(ChatMap);
			const known = map.chats[key];
			if (known !== undefined) return known as ConversationId;
			const record = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await configure(tx, record.id, {
				model: defaults.model,
				thinkingLevel: defaults.thinkingLevel,
				cwd: defaults.cwd,
			});
			Object.assign(await tx.doc(ChatInfo, record.id), { chatId, ...topic(threadId) });
			map.chats[key] = record.id;
			return record.id;
		}, context);
	}

	/** Store what the owner picked and switch to it in one commit; a field set to undefined returns to the default. */
	choose(conversation: Conversation, change: Choice, context: Context): Promise<void> {
		return this.#harness.commit(async (tx) => {
			const choice = await tx.doc(AgentChoice, conversation.id);
			for (const [key, value] of Object.entries(change)) {
				if (value === undefined) delete choice[key as keyof Choice];
				else Object.assign(choice, { [key]: value });
			}
			await configure(tx, conversation.id, selectAgent(this.#models, this.#defaults, choice));
		}, context);
	}

	/**
	 * Apply the configuration to existing chats (env changes after restart). What the owner picked with /model and
	 * /thinking wins over it.
	 */
	async reconfigureAll(context: Context): Promise<number> {
		const map = await this.#harness.snapshot(ChatMap, context);
		let changed = 0;
		for (const id of Object.values(map?.chats ?? {})) {
			const conversation = await this.#harness.conversation(id as ConversationId, context);
			if (conversation !== undefined && (await this.#reconfigure(conversation, context))) changed += 1;
		}
		return changed;
	}

	async #reconfigure(conversation: Conversation, context: Context): Promise<boolean> {
		const agent = await conversation.agent(context);
		const { cwd } = this.#defaults;
		const choice = await this.#harness.snapshot(AgentChoice, conversation.id, context);
		const { model, thinkingLevel } = selectAgent(this.#models, this.#defaults, choice);
		const same =
			agent.model?.provider === model.provider &&
			agent.model.modelId === model.modelId &&
			agent.thinkingLevel === thinkingLevel &&
			agent.cwd === cwd;
		if (!same) await conversation.configure({ model, thinkingLevel, cwd }, context);
		return !same;
	}
}

import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import { THINKING_LEVELS } from "../../config/schema.ts";
import { escapeAttribute, escapeHtml } from "../../format/escape.ts";
import { TelegramApiError, telegramErrorSummary } from "../../telegram/errors.ts";
import type { Choice } from "../choice.ts";
import { type ChatAddress, topic } from "../docs.ts";
import { recordKey } from "../intake.ts";
import { type ChannelRuntime, type MessageScope, reply } from "../scope.ts";

/** Newest models offered per family (opus, sonnet, …); the others are reached by name. */
const PER_FAMILY = 2;
const MAX_MATCHES = 20;
const PER_ROW = 2;
const DATA_BYTES = 64;
const TAP = /^tg-(model|thinking):(.+)$/;

type Kind = "model" | "thinking";
type Button = { readonly label: string; readonly value: string; readonly current: boolean };
type AnyModel = Model<Api>;

const refOf = (model: AnyModel): string => `${model.provider}/${model.id}`;

/** `claude-opus-5-6` → family `claude-opus`, version [5, 6]. */
function lineage(model: AnyModel): { family: string; version: number[] } {
	const family = `${model.provider}/${model.id.replace(/[-.]?\d+/g, "")}`;
	return { family, version: (model.id.match(/\d+/g) ?? []).map(Number) };
}

function newerFirst(a: AnyModel, b: AnyModel): number {
	const [x, y] = [lineage(a).version, lineage(b).version];
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const difference = (y[i] ?? 0) - (x[i] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

/** The newest models of each family, without dated duplicates; the current one is always there. */
export function shortlist(models: readonly AnyModel[], current: string): AnyModel[] {
	const families = new Map<string, AnyModel[]>();
	for (const model of models.filter((each) => !/\d{8}$/.test(each.id)).sort(newerFirst)) {
		const { family } = lineage(model);
		families.set(family, [...(families.get(family) ?? []), model]);
	}
	const picked = [...families.values()].flatMap((family) => family.slice(0, PER_FAMILY));
	const missing = models.filter((model) => refOf(model) === current && !picked.includes(model));
	return [...missing, ...picked];
}

/** An exact id wins; otherwise every word of the query must occur in `provider/id` ("opus 5.6"). */
export function findModels(models: readonly AnyModel[], query: string): AnyModel[] {
	const wanted = query.trim().toLowerCase();
	const exact = models.filter((model) => [refOf(model), model.id].some((id) => id.toLowerCase() === wanted));
	if (exact.length > 0) return exact;
	const words = wanted.split(/\s+/);
	return models
		.filter((model) => {
			const id = refOf(model).toLowerCase();
			return words.every((word) => id.includes(word) || id.includes(word.replaceAll(".", "-")));
		})
		.sort(newerFirst);
}

/** Buttons in rich mode, else the commands to type. */
function render(rich: boolean, kind: Kind, text: string, buttons: readonly Button[]): string {
	if (!rich) return [text, ...buttons.map((each) => `/${kind} ${each.value}${each.current ? " ✓" : ""}`)].join("\n");
	const tags = buttons
		.map((each) => ({ ...each, data: `tg-${kind}:${each.value}` }))
		.filter(({ data }) => Buffer.byteLength(data) <= DATA_BYTES)
		.map(
			({ data, label, current }) =>
				`<tg-button type="callback_data" data="${escapeAttribute(data)}">${current ? "✓ " : ""}${escapeHtml(label)}</tg-button>`,
		);
	const rows: string[] = [];
	for (let i = 0; i < tags.length; i += PER_ROW)
		rows.push(`<tg-button-row>${tags.slice(i, i + PER_ROW).join("")}</tg-button-row>`);
	return [text, ...rows].join("\n\n");
}

async function state(rt: ChannelRuntime, conversation: Conversation) {
	const agent = await conversation.agent(BG);
	const ref = agent.model ?? rt.model;
	const model = rt.models?.getModel(ref.provider, ref.modelId);
	return { ref: `${ref.provider}/${ref.modelId}`, model, thinking: agent.thinkingLevel };
}

const available = async (rt: ChannelRuntime): Promise<readonly AnyModel[]> => (await rt.models?.getAvailable()) ?? [];

async function modelMenu(rt: ChannelRuntime, conversation: Conversation, rich: boolean, matches?: readonly AnyModel[]) {
	const { ref, model, thinking } = await state(rt, conversation);
	const shown = matches ?? shortlist(await available(rt), ref);
	const buttons = shown.slice(0, MAX_MATCHES).map((each) => ({
		label: each.name,
		value: refOf(each),
		current: refOf(each) === ref,
	}));
	const text = `Model: ${model?.name ?? ref}, thinking ${thinking}.\nFor another one, send /model and part of its name.`;
	return render(rich, "model", text, buttons);
}

async function thinkingMenu(rt: ChannelRuntime, conversation: Conversation, rich: boolean) {
	const { ref, model, thinking } = await state(rt, conversation);
	const levels = model === undefined ? [] : getSupportedThinkingLevels(model);
	const buttons = levels.map((level) => ({ label: level, value: level, current: level === thinking }));
	return render(rich, "thinking", `Thinking: ${thinking}, with ${model?.name ?? ref}.`, buttons);
}

/** With buttons; when Telegram refuses the rich message, as commands to type. */
async function sendMenu(scope: MessageScope, menu: (rich: boolean) => Promise<string>): Promise<void> {
	const { rt, chatId } = scope;
	if (rt.rich) {
		const options = { ...topic(scope.threadId), replyTo: scope.messageId, rich: true };
		try {
			await rt.port.sendMessage(chatId, await menu(true), options);
			return;
		} catch (error) {
			rt.log.warn("choice_menu_failed", { chat: chatId, ...telegramErrorSummary(error) });
			if (!(error instanceof TelegramApiError)) return;
		}
	}
	await reply(scope, await menu(false));
}

async function apply(rt: ChannelRuntime, conversation: Conversation, choice: Choice): Promise<string> {
	await rt.directory.choose(conversation, choice, BG);
	const { ref, model, thinking } = await state(rt, conversation);
	rt.log.info("agent_chosen", { conversation: conversation.id, model: ref, thinking });
	return `Now using ${model?.name ?? ref}, thinking ${thinking}.`;
}

/** /model: buttons to pick from. /model <name>: switch, or pick among the matches. /model default: the configured one. */
export async function runModel(scope: MessageScope, args: string): Promise<void> {
	const { rt, conversation } = scope;
	if (!(await recordKey(conversation, scope.key, BG, scope.updateId))) return;
	const query = args.trim();
	if (query === "") return sendMenu(scope, (rich) => modelMenu(rt, conversation, rich));
	if (query === "default") return reply(scope, await apply(rt, conversation, { model: undefined }));
	const matches = findModels(await available(rt), query);
	const [only] = matches;
	if (only === undefined) return reply(scope, `No available model matches "${query}". Send /model to see the choices.`);
	if (matches.length > 1) return sendMenu(scope, (rich) => modelMenu(rt, conversation, rich, matches));
	await reply(scope, await apply(rt, conversation, { model: { provider: only.provider, modelId: only.id } }));
}

/** /thinking: buttons for the levels the model supports. /thinking <level>, /thinking default. */
export async function runThinking(scope: MessageScope, args: string): Promise<void> {
	const { rt, conversation } = scope;
	if (!(await recordKey(conversation, scope.key, BG, scope.updateId))) return;
	const wanted = args.trim().toLowerCase();
	if (wanted === "") return sendMenu(scope, (rich) => thinkingMenu(rt, conversation, rich));
	if (wanted === "default") return reply(scope, await apply(rt, conversation, { thinkingLevel: undefined }));
	const { model, ref } = await state(rt, conversation);
	const levels = model === undefined ? THINKING_LEVELS : getSupportedThinkingLevels(model);
	const level = levels.find((each) => each === wanted);
	if (level === undefined) return reply(scope, `${model?.name ?? ref} supports: ${levels.join(", ")}.`);
	await reply(scope, await apply(rt, conversation, { thinkingLevel: level }));
}

async function tapped(rt: ChannelRuntime, conversation: Conversation, kind: Kind, value: string): Promise<void> {
	if (kind === "model") {
		const model = (await available(rt)).find((each) => refOf(each) === value);
		if (model !== undefined) await apply(rt, conversation, { model: { provider: model.provider, modelId: model.id } });
		return;
	}
	const { model } = await state(rt, conversation);
	const level = model && getSupportedThinkingLevels(model).find((each) => each === value);
	if (level !== undefined) await apply(rt, conversation, { thinkingLevel: level });
}

/**
 * A tap on a /model or /thinking button: switch, then redraw the message with the new choice marked. False when the
 * data is not from these menus. A model or level that is gone changes nothing; the redrawn menu shows what is left.
 */
export async function choiceTap(
	rt: ChannelRuntime,
	data: string,
	address: ChatAddress & { messageId: number },
): Promise<boolean> {
	const [, kind, value] = TAP.exec(data) ?? [];
	if (kind === undefined || value === undefined) return false;
	const conversation = await rt.directory.get(address.chatId, BG, address.threadId);
	await tapped(rt, conversation, kind as Kind, value);
	const menu = await (kind === "model"
		? modelMenu(rt, conversation, rt.rich)
		: thinkingMenu(rt, conversation, rt.rich));
	await rt.port
		.editMessageText(address.chatId, address.messageId, menu, rt.rich ? { rich: true } : {})
		.catch((error: unknown) => {
			rt.log.warn("choice_menu_edit_failed", { chat: address.chatId, ...telegramErrorSummary(error) });
		});
	return true;
}

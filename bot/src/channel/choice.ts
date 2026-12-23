import { clampThinkingLevel, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defineDoc, type ModelRef } from "@earendil-works/pi-durable";

export type AgentSelection = { readonly model: ModelRef; readonly thinkingLevel: ModelThinkingLevel };
export type Choice = { model?: ModelRef; thinkingLevel?: ModelThinkingLevel };

/** What the owner picked with /model and /thinking in this chat or topic; absent fields follow the configuration. */
export const AgentChoice = defineDoc<Choice>({
	kind: "tg.agent-choice",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
});

/**
 * The chat's choice over the configured defaults. A model that is no longer in the catalog falls back to the default,
 * and the thinking level is moved to the nearest one the model supports; the level the owner asked for stays stored.
 */
export function selectAgent(
	models: Models | undefined,
	defaults: AgentSelection,
	choice: Readonly<Choice> | undefined,
): AgentSelection {
	const picked = choice?.model;
	const known = picked !== undefined && models?.getModel(picked.provider, picked.modelId) !== undefined;
	const ref = known ? picked : defaults.model;
	const model = models?.getModel(ref.provider, ref.modelId);
	const level = choice?.thinkingLevel ?? defaults.thinkingLevel;
	return {
		// Copied: a document's objects are unusable once its commit settles.
		model: { provider: ref.provider, modelId: ref.modelId },
		thinkingLevel: model === undefined ? level : clampThinkingLevel(model, level),
	};
}

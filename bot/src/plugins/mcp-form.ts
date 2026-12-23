import { isDeepStrictEqual } from "node:util";

/**
 * Google's own approval of a Workspace MCP call, sent as an `elicitation/create` form with one choice:
 * developers.google.com/workspace/guides/mcp-elicitation
 */

const CHOICE = "approval_choice";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** The question of a form whose only field is Google's choice; undefined for any other form. */
function questionOf(schema: unknown): string | undefined {
	if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return undefined;
	// Another field would go back unanswered, without the owner having seen it.
	const only = [Object.keys(schema.properties), schema.required].every((keys) => isDeepStrictEqual(keys, [CHOICE]));
	const choice = schema.properties[CHOICE];
	if (!only || !isRecord(choice) || choice.type !== "string" || !Array.isArray(choice.enum)) return undefined;
	const options: unknown[] = choice.enum;
	const known = ["ALLOW_ONCE", "DENY_ONCE"].every((option) => options.includes(option));
	return known && isText(choice.title) ? choice.title : undefined;
}

/** Google's action summary and its question, both unchanged; undefined when the form is not the one we know. */
function promptOf(params: unknown): string | undefined {
	if (!isRecord(params) || params.mode !== "form" || !isText(params.message)) return undefined;
	const question = questionOf(params.requestedSchema);
	// Without a summary, Google sends the question as the message too.
	if (question === undefined || question === params.message) return question;
	return `${params.message}\n\n${question}`;
}

/**
 * Asks the owner and answers the form. Only this one call is ever allowed: the "always allow" choices are not
 * used. An unknown form is declined unasked. If `confirm` throws, so does this, and the call does not run.
 */
export async function googleForm(params: unknown, confirm: (text: string) => Promise<boolean>): Promise<unknown> {
	const prompt = promptOf(params);
	if (prompt === undefined || (await confirm(prompt)) !== true) return { action: "decline" };
	return { action: "accept", content: { [CHOICE]: "ALLOW_ONCE" } };
}

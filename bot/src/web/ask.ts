import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";

export const ASK_TOOL = "ask";
export type Ask = { question: string; options: string[] };

/** A question with buttons. It ends the turn, and the tapped option arrives as the owner's next message. */
export function createAskExtension(): Extension {
	return defineExtension({
		name: "ask",
		tools: [
			defineTool({
				name: ASK_TOOL,
				description:
					"Ask the owner one question with buttons and end your turn. Their choice, or an answer they type, is the next message. Call it alone, after any text they need to decide.",
				parameters: obj({
					question: str({ minLength: 1, maxLength: 1000 }),
					options: arr(str({ minLength: 1, maxLength: 80 }), { minItems: 2, maxItems: 6 }),
				}),
				replay: "safe",
				execute: async () => ({
					output: [{ type: "text", text: "Shown to the owner. Wait for their answer." }],
					control: { terminate: true },
				}),
			}),
		],
	});
}

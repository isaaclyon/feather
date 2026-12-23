import type { AnswerTurn, ChannelHooks } from "./hooks.ts";

/** An answer that starts with this, to work no message of the owner's asked for, is not sent. */
export const QUIET_MARK = "🔇";
const OWN_WORK = /^\[(?:job|routine) /;

export const quietHooks: ChannelHooks = {
	keepQuiet: ({ text, inputs }: AnswerTurn) =>
		text.trimStart().startsWith(QUIET_MARK) && inputs.length > 0 && inputs.every((input) => OWN_WORK.test(input)),
};

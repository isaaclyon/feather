import type { AnswerTurn, ChannelHooks } from "./hooks.ts";

/** An answer that starts with this, to work no message of the owner's asked for, is not sent. */
export const QUIET_MARK = "🔇";
/** In the note of a job or routine the owner started with /jobs: they wait for an answer, so it is always sent. */
export const BY_OWNER = "started by the owner";
const OWN_WORK = new RegExp(`^\\[(?:job|routine) (?![^\\]]*, ${BY_OWNER}\\])`);

export const quietHooks: ChannelHooks = {
	keepQuiet: ({ text, inputs }: AnswerTurn) =>
		text.trimStart().startsWith(QUIET_MARK) && inputs.length > 0 && inputs.every((input) => OWN_WORK.test(input)),
};

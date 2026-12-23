import type { JsonValue } from "@earendil-works/chord/json";
import type { LiveState, TaskId } from "@earendil-works/pi-durable";
import type { Logger } from "../runtime/log.ts";
import { classifyTelegramError, telegramErrorSummary } from "../telegram/errors.ts";
import type { SendOptions, TelegramPort } from "../telegram/port.ts";
import { hintLine, toolHint } from "./hints.ts";

/** Lines shown; older ones are only counted. */
const SHOWN = 5;
/** Tool calls remembered as counted, so a restart does not count the running ones again. */
const SEEN = 200;

type Line = { text: string; times: number };

/** The steps message of one run, kept in the delivery's checkpoint. */
export type StepsState = {
	messageId: number;
	startedAt: number;
	count: number;
	/** Newest first. */
	lines: Line[];
	seen: string[];
	/** The run ended and the message does not show it yet: the text it should get. */
	final?: string;
};

export type StepsEnd = "done" | "stopped" | "failed";

const STOP_DATA = /^run:stop:(\d{1,15})$/;

/** The delivery task a tapped Stop button names; undefined for any other button. */
export function stopTarget(data: string | undefined): number | undefined {
	const id = STOP_DATA.exec(data ?? "")?.[1];
	return id === undefined ? undefined : Number(id);
}

type Call = { id: string; name: string; args?: JsonValue; taskId?: TaskId | undefined };
export type ArgsOf = (taskId: TaskId) => Promise<JsonValue | undefined>;

/** Calls that have started. A script is not a step itself: the calls it makes are. */
function started(live: Readonly<LiveState>): Call[] {
	const own = (live.tools ?? []).filter((slot) => slot.status !== "pending" && slot.name !== "codemode");
	const nested = (live.nestedTools ?? []).filter((slot) => slot.status !== "pending");
	return [
		...own.map(({ callId, name, taskId }) => ({ id: callId, name, taskId })),
		...nested.map((slot) => ({ id: slot.callId, name: slot.name, args: slot.arguments as JsonValue })),
	];
}

/** Collects a run's tool calls, newest first; the same step several times in a row is one line. */
export class StepLog {
	count: number;
	readonly #lines: Line[];
	readonly #seen: Set<string>;

	constructor(state?: StepsState) {
		this.count = state?.count ?? 0;
		this.#lines = (state?.lines ?? []).map((line) => ({ ...line }));
		this.#seen = new Set(state?.seen);
	}

	/** Adds the calls that have started since the last update. `argsOf` reads what a model's own call was made with. */
	async update(live: Readonly<LiveState>, argsOf: ArgsOf): Promise<void> {
		for (const call of started(live)) {
			if (this.#seen.has(call.id)) continue;
			this.#seen.add(call.id);
			const args = call.args ?? (call.taskId === undefined ? undefined : await argsOf(call.taskId));
			this.#add(hintLine(toolHint(call.name, args)));
		}
	}

	#add(text: string): void {
		this.count += 1;
		const newest = this.#lines[0];
		if (newest?.text === text) newest.times += 1;
		else this.#lines.unshift({ text, times: 1 });
		this.#lines.splice(SHOWN);
	}

	render(note?: string): string {
		const shown = this.#lines.reduce((sum, line) => sum + line.times, 0);
		const earlier = this.count - shown;
		return [
			...(note === undefined || note === "" ? [] : [note]),
			...this.#lines.map((line) => (line.times === 1 ? line.text : `${line.text} ×${line.times}`)),
			...(earlier === 0 ? [] : [`+ ${steps(earlier, "earlier ")}`]),
		].join("\n");
	}

	state(messageId: number, startedAt: number): StepsState {
		const lines = this.#lines.map((line) => ({ ...line }));
		return { messageId, startedAt, count: this.count, lines, seen: [...this.#seen].slice(-SEEN) };
	}
}

function steps(count: number, kind = ""): string {
	return `${count} ${kind}step${count === 1 ? "" : "s"}`;
}

/** The line a finished run leaves: `✓ 20 steps · 1m 40s`. */
export function endLine(end: StepsEnd, count: number, elapsedMs: number): string {
	const seconds = Math.max(1, Math.round(elapsedMs / 1000));
	const minutes = Math.floor(seconds / 60);
	const time = minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds % 60}s`;
	const head = { done: "✓", stopped: "⏹ Stopped after", failed: "⚠️ Failed after" }[end];
	return `${head} ${steps(count)} · ${time}`;
}

export type StepsOptions = {
	readonly port: TelegramPort;
	readonly chatId: number;
	readonly threadId?: number;
	/** The delivery task, named by the Stop button. */
	readonly taskId: number;
	readonly log: Logger;
	readonly signal: AbortSignal;
	readonly now: () => number;
	readonly intervalMs: number;
	/** The message of this run from before a restart. */
	readonly state?: StepsState | undefined;
	/** What a call was made with; undefined when it cannot be read. */
	readonly argsOf: ArgsOf;
	/** Keeps the message's state durable; called after every update Telegram took. */
	readonly save: (state: StepsState) => Promise<unknown>;
};

/**
 * One message per run that lists its latest tool calls, edited in place at most once per interval. It is sent without
 * a notification at the first call, so a run without tools has none. Sending and editing never throw; failures are
 * logged.
 */
export class StepsMessage {
	readonly #o: StepsOptions;
	readonly #steps: StepLog;
	#messageId: number | undefined;
	#startedAt: number | undefined;
	#text = "";
	#sentText: string | undefined;
	#notBefore = 0;
	#timer: NodeJS.Timeout | undefined;
	#inFlight: Promise<void> | undefined;
	#closed = false;

	constructor(options: StepsOptions) {
		this.#o = options;
		this.#steps = new StepLog(options.state);
		this.#messageId = options.state?.messageId;
		this.#startedAt = options.state?.startedAt;
	}

	async push(live: Readonly<LiveState>, note?: string): Promise<void> {
		if (this.#closed) return;
		this.#startedAt ??= this.#o.now();
		await this.#steps.update(live, this.#o.argsOf);
		if (this.#steps.count === 0) return;
		this.#text = this.#steps.render(note);
		this.#schedule();
	}

	/** Stops updating and waits for one in flight. */
	async close(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		await this.#inFlight;
	}

	/** Shrinks the message to one line. Returns the state to finish later when Telegram did not take it now. */
	async end(end: StepsEnd): Promise<StepsState | undefined> {
		await this.close();
		if (this.#messageId === undefined) return undefined;
		const startedAt = this.#startedAt ?? this.#o.now();
		const final = endLine(end, this.#steps.count, this.#o.now() - startedAt);
		const state = { ...this.#steps.state(this.#messageId, startedAt), final };
		return (await finishSteps(this.#o, state, { fast: true })) ? undefined : state;
	}

	#schedule(): void {
		if (this.#closed || this.#timer !== undefined || this.#inFlight !== undefined) return;
		if (this.#text === this.#sentText) return;
		this.#timer = setTimeout(
			() => {
				this.#timer = undefined;
				this.#inFlight = this.#send(this.#text).finally(() => {
					this.#inFlight = undefined;
					this.#schedule();
				});
			},
			Math.max(0, this.#notBefore - this.#o.now()),
		);
		this.#timer.unref();
	}

	async #send(text: string): Promise<void> {
		const { port, chatId, threadId, taskId, signal, now, intervalMs } = this.#o;
		this.#notBefore = now() + intervalMs;
		const options: SendOptions = { fast: true, button: { text: "⏹ Stop", data: `run:stop:${taskId}` } };
		try {
			if (this.#messageId === undefined) {
				const thread = threadId === undefined ? {} : { threadId };
				this.#messageId = await port.sendMessage(chatId, text, { ...options, ...thread, silent: true }, signal);
			} else await port.editMessageText(chatId, this.#messageId, text, options, signal);
			this.#sentText = text;
		} catch (error) {
			this.#failed(error, text);
			return;
		}
		await this.#o
			.save(this.#steps.state(this.#messageId, this.#startedAt ?? now()))
			.catch((error: unknown) => this.#o.log.debug("steps_save_failed", { error: String(error) }));
	}

	#failed(error: unknown, text: string): void {
		const kind = classifyTelegramError(error);
		if (kind.kind === "not_modified") this.#sentText = text;
		if (kind.kind === "not_modified" || kind.kind === "aborted") return;
		this.#o.log.info("steps_failed", { chat: this.#o.chatId, kind: kind.kind, ...telegramErrorSummary(error) });
		if (kind.kind === "retry_after") this.#notBefore = this.#o.now() + kind.seconds * 1000;
		// Sent or not is unknown, or it cannot be: another try could leave two messages. A failed edit waits for the next.
		else if (this.#messageId === undefined || kind.kind === "message_gone") this.#closed = true;
		else this.#sentText = text;
	}
}

/** Show a finished run's one line, without the Stop button. True when there is nothing left to do. */
export async function finishSteps(
	{ port, chatId, log, signal }: Pick<StepsOptions, "port" | "chatId" | "log" | "signal">,
	state: StepsState,
	options: Pick<SendOptions, "fast"> = {},
): Promise<boolean> {
	if (state.final === undefined) return true;
	try {
		await port.editMessageText(chatId, state.messageId, state.final, options, signal);
		return true;
	} catch (error) {
		const { kind } = classifyTelegramError(error);
		if (kind === "not_modified" || kind === "message_gone") return true;
		if (kind !== "aborted") log.info("steps_finish_failed", { chat: chatId, kind, ...telegramErrorSummary(error) });
		return false;
	}
}

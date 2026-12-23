/**
 * Deliveries asked to stop after the message they are sending, by task id. Cutting a send off would not take it back:
 * Telegram may have it already, and its id would never be known. In memory only: the /clear that asks ends with the
 * process too.
 */
const asked = new Map<number, { sent?: readonly number[] }>();

/** Ask delivery `taskId` to stop; `sent()` tells its messages once it has, `release()` withdraws the request. */
export function haltDelivery(taskId: number) {
	const entry: { sent?: readonly number[] } = {};
	asked.set(taskId, entry);
	return { sent: () => entry.sent, release: () => void asked.delete(taskId) };
}

export function isHalted(taskId: number): boolean {
	return asked.has(taskId);
}

/** The delivery sends nothing more; `sent` are its messages. */
export function reportSent(taskId: number, sent: readonly number[]): void {
	const entry = asked.get(taskId);
	if (entry !== undefined) entry.sent = sent;
}

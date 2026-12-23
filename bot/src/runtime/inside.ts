import { constants } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import { sep } from "node:path";

/**
 * Open a file for reading only when it really is inside `root`. The agent can put links in the workspace, and this
 * process can read what the agent must not (logins, tokens, /proc). Checked after opening, on the open file itself, so
 * swapping the path meanwhile gains nothing. Undefined when it is missing, not a file, or outside.
 */
export async function openInside(root: string, path: string): Promise<FileHandle | undefined> {
	let handle: FileHandle | undefined;
	try {
		// Non-blocking, so a named pipe cannot hang the bot.
		handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
		const [opened, realRoot, real] = await Promise.all([handle.stat(), realpath(root), realpath(path)]);
		const named = await stat(real);
		const same = named.dev === opened.dev && named.ino === opened.ino;
		if (opened.isFile() && same && real.startsWith(realRoot + sep)) return handle;
	} catch {
		// Missing or unreadable: the same answer as outside.
	}
	await handle?.close();
	return undefined;
}

/** The first `maxBytes` of a file inside `root`, and whether there was more. */
export async function readInside(
	root: string,
	path: string,
	maxBytes: number,
): Promise<{ text: string; cut: boolean } | undefined> {
	const handle = await openInside(root, path);
	if (handle === undefined) return undefined;
	try {
		const buffer = Buffer.alloc(maxBytes);
		let length = 0;
		while (length < maxBytes) {
			const { bytesRead } = await handle.read(buffer, length, maxBytes - length, length);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		return { text: buffer.toString("utf8", 0, length), cut: (await handle.stat()).size > length };
	} catch {
		return undefined;
	} finally {
		await handle.close();
	}
}

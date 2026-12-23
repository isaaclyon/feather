import { join } from "node:path";
import { defineExtension, type Extension, section } from "@earendil-works/pi-durable";
import { readInside } from "../runtime/inside.ts";

const MAX_BYTES = 16_000;

/** The index of the agent's notes, read for each request, so finding a note never depends on remembering to look. */
export async function readMemoryIndex(workdir: string): Promise<string> {
	const file = await readInside(workdir, join(workdir, "memory", "README.md"), MAX_BYTES);
	if (file === undefined) return "(no memory/README.md yet)";
	return file.cut ? `${file.text}\n[cut: the index is too long; tidy it, one line per file]` : file.text.trim();
}

export function createMemoryExtension(workdir: string): Extension {
	return defineExtension({
		name: "memory",
		sections: [
			section(
				"memory",
				async () =>
					`Your notes, from memory/README.md. Open the files that bear on the request.\n\n${await readMemoryIndex(workdir)}`,
			),
		],
	});
}

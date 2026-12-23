import { dataDirFromEnv } from "../config/schema.ts";
import { openMcpStore } from "../plugins/mcp-store.ts";

/** Invoked over SSH inside the bot container. Secrets only travel over stdin, never argv or the workspace. */
async function main() {
	const store = await openMcpStore(dataDirFromEnv(process.env));
	try {
		const [operation, name] = process.argv.slice(2);
		if (operation === "remove" && name) return store.remove(name);
		if (operation) throw new Error("Unknown operation");
		let input = "";
		for await (const chunk of process.stdin.setEncoding("utf8")) {
			input += chunk;
			if (input.length > 65536) throw new Error("Input too large");
		}
		store.install(JSON.parse(input));
	} finally {
		store.close();
	}
}

main().catch(() => {
	console.error("Could not update the private MCP connection. Check the name and configuration.");
	process.exitCode = 1;
});

// @gotgenes/pi-anthropic-auth ships TypeScript, which plain Node cannot load from node_modules. Bundle its public
// `oauth-transport` entry (the one meant for pi-durable hosts) into vendor/, next to its own declaration file.
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(root, "node_modules/@gotgenes/pi-anthropic-auth");
const vendor = join(root, "vendor");
mkdirSync(vendor, { recursive: true });
await build({
	entryPoints: [join(source, "src/oauth-transport.ts")],
	outfile: join(vendor, "anthropic-oauth-transport.js"),
	bundle: true,
	platform: "node",
	format: "esm",
	external: ["@earendil-works/*"],
	logLevel: "warning",
});
copyFileSync(join(source, "dist/oauth-transport.d.ts"), join(vendor, "anthropic-oauth-transport.d.ts"));

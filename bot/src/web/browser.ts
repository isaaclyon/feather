import { defineExtension, defineTool, type Extension, section } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { type BrowserRunner, clip, viewUrl } from "../plugins/browser.ts";

export function createWebBrowserExtension(browse: BrowserRunner, env: NodeJS.ProcessEnv, workdir: string): Extension {
	const url = viewUrl(env);
	const guide = [
		"browser drives a real, visible Chrome with a permanent profile, where the owner is signed in to sites. All conversations share its one window, so leave it open and take a snapshot before you act.",
		'Typical loop: ["open","https://…"], then ["snapshot","-i"] for element refs such as @e3, then ["click","@e3"] or ["fill","@e3","text"], then snapshot again. ["skills","get","core"] prints the full guide.',
		`To look at the page: ["screenshot","${workdir}/shots/page.png"], then view that file with read.`,
	];
	if (url === undefined)
		guide.push(
			'When a step needs the owner (sign-in, code, captcha), tell them the page is open in the Chrome window on the computer this runs on, and use ask with "Done".',
		);
	else
		guide.push(
			`When a step needs the owner (sign-in, code, captcha), give them this link and use ask with "Done": ${url}`,
		);
	return defineExtension({
		name: "browser",
		tools: [
			defineTool({
				name: "browser",
				description: "Drive the persistent Chrome with one agent-browser command, given as an argument list.",
				parameters: obj({
					args: arr(str(), { minItems: 1, description: 'For example ["open","https://example.com"]' }),
				}),
				execute: async ({ args }, _api, context) => {
					const { exitCode, output } = await browse(args, context);
					return { output: [{ type: "text", text: clip(output) || "(no output)" }], isError: exitCode !== 0 };
				},
			}),
		],
		sections: [section("browser", () => guide.join("\n"))],
	});
}

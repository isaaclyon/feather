// What the scripts of the assistant's `watch` tool share: a signed-out browser, and one line that says what was read.
//
//   import { watch } from "feather-watch";
//   await watch(async ({ open, press, text, args }) => {
//     await open("https://shop.example/thing");
//     const price = Number((await text("#price")).replace(/[^\d.]/g, ""));
//     return { found: price < Number(args[0]), now: `$${price}` };
//   });
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";

const LIMIT_MS = 150_000;
const STEP_MS = 20_000;
const escape = (label) => label.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");

function checked(reading) {
	const { found, now, link } = reading ?? {};
	if (typeof found !== "boolean") throw new Error("return { found, now }: found must be true or false");
	if (typeof now !== "string" || now.trim() === "") throw new Error("return { found, now }: now must say what was read");
	if (/\b(NaN|undefined)\b/.test(now)) throw new Error(`nothing sensible was read: ${now}`);
	return { found, now, ...(link === undefined ? {} : { link: String(link) }) };
}

async function whereItStopped(page) {
	const body = await page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
	const shot = "/workspace/shots/watch-failed.png";
	await mkdir("/workspace/shots", { recursive: true }).catch(() => {});
	const saved = await page.screenshot({ path: shot, timeout: 5000 }).then(() => shot, () => "none");
	return `page: ${page.url()}\nscreenshot: ${saved}\ntext: ${body.replace(/\s+/g, " ").slice(0, 1500)}`;
}

export async function watch(check) {
	let browser;
	let page;
	let timer;
	const getPage = async () => {
		if (page) return page;
		browser = await chromium.launch({
			executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
			args: ["--no-sandbox", "--disable-dev-shm-usage"],
		});
		page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 } });
		page.setDefaultTimeout(STEP_MS);
		return page;
	};
	const tools = {
		args: process.argv.slice(2),
		/** Playwright's page, for whatever the helpers below do not cover. */
		page: getPage,
		/** Open an address; an error page or a block is a failure, never "nothing found". */
		open: async (url) => {
			const at = await getPage();
			const response = await at.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
			if (response && response.status() >= 400) throw new Error(`${url} answered ${response.status()}`);
			return at;
		},
		/** Click what has exactly this label, in any case: pages often show capitals their text does not have. */
		press: async (label) => {
			const at = await getPage();
			await at.getByText(new RegExp(`^\\s*${escape(label)}\\s*$`, "i")).filter({ visible: true }).first().click();
		},
		/** The visible text of a part of the page, once it is there. */
		text: async (selector = "body") => (await getPage()).locator(selector).first().innerText(),
	};
	try {
		const limit = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error("the check took too long")), LIMIT_MS);
		});
		console.log(JSON.stringify(checked(await Promise.race([check(tools), limit]))));
	} catch (error) {
		console.error(error?.stack ?? String(error));
		if (page) console.error(await whereItStopped(page));
		process.exitCode = 1;
	} finally {
		clearTimeout(timer);
		await browser?.close().catch(() => {});
	}
	process.exit();
}

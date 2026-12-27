// What the scripts of the assistant's `watch` tool share: a signed-out browser, and one line that says what was read.
//
//   import { watch } from "/opt/feather/watch.mjs";
//   await watch(async ({ open, price, args }) => {
//     await open("https://shop.example/thing");
//     const now = await price("#price");
//     return { found: now < Number(args[0]), now: `$${now}` };
//   });
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";

const LIMIT_MS = 150_000;
const STEP_MS = 20_000;
const escape = (label) => label.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");

const AMOUNT = /\d[\d,.]*/g;

/** The one number in a text; none, several or an unclear one is a failure, never 0. */
export function oneNumber(text, currency = false) {
	const amounts = (text.match(AMOUNT) ?? []).map((each) => each.replace(/[,.]+$/, ""));
	const said = JSON.stringify(text.replace(/\s+/g, " ").trim().slice(0, 200));
	if (amounts.length !== 1) throw new Error(`expected one number, found ${amounts.length} in ${said}`);
	if (currency && !/\p{Sc}|\b(USD|EUR|GBP|CAD)\b/u.test(text)) throw new Error(`no currency, so not a price: ${said}`);
	if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(amounts[0])) throw new Error(`unclear number in ${said}`);
	return Number(amounts[0].replaceAll(",", ""));
}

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
	const until = async (problem, look) => {
		const at = await getPage();
		for (const end = Date.now() + STEP_MS; Date.now() < end; await at.waitForTimeout(250)) {
			const seen = await look(at);
			if (seen) return seen;
		}
		throw new Error(problem);
	};
	const text = (selector = "body") =>
		until(`nothing to read in ${selector}`, async (at) => {
			const part = at.locator(selector).filter({ visible: true }).first();
			return (await part.count()) ? (await part.innerText({ timeout: 2000 }).catch(() => "")).trim() : "";
		});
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
		/** The text of a part of the page, once it is visible and not empty. */
		text,
		number: async (selector) => oneNumber(await text(selector)),
		price: async (selector) => oneNumber(await text(selector), true),
		/** Wait until one of these texts shows and return it, the first in the list if several do. */
		see: (...texts) =>
			until(`none of these showed: ${texts.join(", ")}`, async (at) => {
				for (const each of texts)
					if (await at.getByText(each).filter({ visible: true }).count()) return each;
			}),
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

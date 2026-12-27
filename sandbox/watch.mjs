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

const whole = (label) => new RegExp(`^\\s*${escape(label)}\\s*$`, "i");

/** The one number in a text; none, several or an unclear one is a failure, never a guess. */
export function oneNumber(text, currency = false) {
	const said = JSON.stringify(text.replace(/\s+/g, " ").trim().slice(0, 200));
	const [amount, ...more] = [...text.matchAll(/\d(?:[\d,.]*\d)?/g)];
	if (amount === undefined || more.length > 0) throw new Error(`expected one number in ${said}`);
	if (currency && !/\p{Sc}|\b(USD|EUR|GBP|CAD)\b/u.test(text)) throw new Error(`no currency, so not a price: ${said}`);
	const clear = /^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(amount[0]);
	const before = text.slice(0, amount.index);
	const after = text.slice(amount.index + amount[0].length);
	if (!clear || /[\p{L}.,]$/u.test(before) || /^\p{L}/u.test(after)) throw new Error(`unclear number in ${said}`);
	const value = Number(amount[0].replaceAll(",", ""));
	if (currency && value === 0) throw new Error("the price is 0, so it is not there yet");
	return value;
}

/** Whether digits of separate pieces run together, as in $849 with small raised cents: it reads as $84999. */
const runTogether = (element) => {
	const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	let last = "";
	while (walker.nextNode()) {
		const piece = walker.currentNode.textContent.trim();
		if (/\d$/.test(last) && /^\d/.test(piece)) return true;
		if (piece !== "") last = piece;
	}
	return false;
};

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
	/** Look again and again until it works, and fail with the last reason. */
	const until = async (look) => {
		const at = await getPage();
		const end = Date.now() + STEP_MS;
		for (;;) {
			try {
				return await look(at);
			} catch (error) {
				if (Date.now() > end) throw error;
			}
			await at.waitForTimeout(250);
		}
	};
	const visible = async (at, selector) => {
		const part = at.locator(selector).filter({ visible: true }).first();
		const words = (await part.count()) ? (await part.innerText({ timeout: 2000 })).trim() : "";
		if (words === "") throw new Error(`nothing to read in ${selector}`);
		return { part, words };
	};
	const amount = (selector, currency) =>
		until(async (at) => {
			const { part, words } = await visible(at, selector);
			if (await part.evaluate(runTogether)) throw new Error(`digits of separate parts run together in ${selector}`);
			return oneNumber(words, currency);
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
			await at.getByText(whole(label)).filter({ visible: true }).first().click();
		},
		/** The text of a part of the page, once it is visible and not empty. */
		text: (selector = "body") => until(async (at) => (await visible(at, selector)).words),
		number: (selector) => amount(selector, false),
		price: (selector) => amount(selector, true),
		/** Wait until exactly one of these whole labels shows in a part of the page, and return it. */
		see: (labels, selector = "body") =>
			until(async (at) => {
				const shown = [];
				for (const each of labels) {
					const found = at.locator(selector).getByText(whole(each)).filter({ visible: true });
					if (await found.count()) shown.push(each);
				}
				if (shown.length === 1) return shown[0];
				const which = shown.length === 0 ? `none of ${labels.join(", ")}` : `all of ${shown.join(", ")}`;
				throw new Error(`cannot tell: ${which} showed in ${selector}`);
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

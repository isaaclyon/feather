// End-to-end check of the real containers against fake outside services: node test/run.mjs [--keep]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const workspace = realpathSync(mkdtempSync(join(tmpdir(), "feather-")));
cpSync(join(root, "workspace-seed"), workspace, { recursive: true });
const env = { ...process.env, TEST_WORKSPACE: workspace, BROWSER_VNC_PASSWORD: "testpass", BROWSER_PORT: "16080" };
const files = ["--project-directory", root, "-p", "feather-test", "-f", join(root, "compose.yml"), "-f", join(root, "test/compose.yml")];
const compose = (...args) => execFileSync("docker", ["compose", ...files, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const SECRET = "hunter2-s3cret";
const ME = 111;

const api = async (path, body) =>
	(await fetch(`http://127.0.0.1:18080${path}`, body && { method: "POST", body: JSON.stringify(body) })).json();
async function until(what, check, ms = 90_000) {
	for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) {
		const value = await Promise.resolve().then(check).catch(() => undefined);
		if (value) return value;
	}
	throw new Error(`timed out: ${what}`);
}
/** Send a script and return each tool call's result as the model received it. */
async function script(calls, { slow = false, during } = {}) {
	const before = (await api("/state")).sent.length;
	await api("/say", { from: ME, text: `SCRIPT${slow ? "SLOW" : ""}${JSON.stringify(calls.map(([name, input]) => ({ name, input })))}` });
	await during?.();
	const state = await until(`answer to ${calls.map(([name]) => name)}`, async () => {
		const now = await api("/state");
		return now.sent.slice(before).some((message) => message.body.includes("script finished")) && now;
	});
	const blocks = state.model.at(-1).body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
	return blocks.filter((b) => b.type === "tool_result").slice(-calls.length).map((b) => ({ text: JSON.stringify(b.content), error: b.is_error === true }));
}
async function step(name, run) {
	const start = Date.now();
	await run();
	console.log(`ok  ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
}

try {
	compose("down", "-v", "--remove-orphans");
	compose("build", "-q");
	const login = { anthropic: { type: "oauth", access: "sk-ant-oat01-test", refresh: "none", expires: Date.now() + 864e5 } };
	compose("run", "--rm", "--no-deps", "--entrypoint", "bash", "bot", "-c", `umask 077; echo '${JSON.stringify(login)}' > /data/auth.json`);
	compose("up", "-d", "--wait");

	await step("answers the owner, ignores strangers", async () => {
		await api("/say", { from: 222, text: "let me in" });
		await api("/say", { from: ME, text: "hi" });
		const { sent, model } = await until("answer", async () => {
			const now = await api("/state");
			return now.sent.some((m) => m.body.includes("hello from the model")) && now;
		});
		assert.ok(sent.every((message) => message.chat === ME));
		assert.ok(!JSON.stringify(model).includes("let me in"));
	});
	await step("shapes requests for a Claude subscription", async () => {
		const { headers, body } = (await api("/state")).model[0];
		assert.equal(headers.authorization, "Bearer sk-ant-oat01-test");
		assert.match(JSON.stringify(body.system), /x-anthropic-billing-header/);
	});
	await step("runs code in the sandbox, with internet and without the bot's secrets", async () => {
		const [who, secrets, web, peer] = await script([
			["bash", { command: "whoami; pwd; python3 -c 'print(6*7)'; sudo id -u" }],
			["bash", { command: "env; ls /data /profile 2>&1; true" }],
			["bash", { command: "curl -sS -o /dev/null -w '%{http_code}' https://example.com" }],
			["bash", { command: "getent hosts browser || echo unreachable" }],
		]);
		assert.match(who.text, /agent\\n\/workspace\\n42\\n0/);
		assert.doesNotMatch(secrets.text, /TELEGRAM|OP_SERVICE|test-token|auth\.json/);
		assert.match(web.text, /200/);
		assert.match(peer.text, /unreachable/);
	});
	await step("writes files the owner can receive", async () => {
		const [write, , send] = await script([
			["write", { path: "/workspace/notes/a.txt", content: "from the agent" }],
			["bash", { command: "cat notes/a.txt" }],
			["telegram_send_file", { path: "notes/a.txt" }],
		]);
		assert.ok(!write.error && !send.error, send.text);
		assert.equal(readFileSync(join(workspace, "notes/a.txt"), "utf8"), "from the agent");
		assert.ok((await api("/state")).uploads.some((upload) => upload.raw.includes("from the agent")));
	});
	await step("signs in to a site with a vault credential it never sees", async () => {
		const [list, item, , , , , page, shot, view] = await script([
			["vault_list", {}],
			["vault_list", { item: "Site" }],
			["browser", { args: ["open", "http://fakes:8080/site"] }],
			["vault_fill", { selector: "#p", reference: "op://Assistant/Site/password" }],
			["browser", { args: ["click", "#go"] }],
			["browser", { args: ["wait", "1000"] }],
			["browser", { args: ["snapshot"] }],
			["browser", { args: ["screenshot", "/workspace/shots/page.png"] }],
			["read", { path: "/workspace/shots/page.png" }],
		]);
		assert.match(list.text, /Site/);
		assert.match(item.text, /op:\/\/Assistant\/Site\/password/);
		assert.match(page.text, /Welcome back, Isaac/);
		assert.ok(!shot.error && existsSync(join(workspace, "shots/page.png")), shot.text);
		assert.match(view.text, /"type":"image"/);
	});
	await step("uses a credential in a command and hides it in the output", async () => {
		const [run] = await script([
			["vault_run", { command: 'echo "$PW ${#PW}"', secrets: [{ name: "PW", reference: "op://Assistant/Site/password" }] }],
		]);
		assert.match(run.text, /\[secret\] 14/);
	});
	await step("scripts its tools in code mode, across all containers", async () => {
		const [result] = await script([
			["codemode", { code: `
				await tools.write({ path: "/workspace/notes/b.txt", content: "from a script" });
				const [who, page] = await Promise.all([
					tools.bash({ command: "whoami; cat notes/b.txt" }),
					tools.browser({ args: ["get", "title"] }),
				]);
				const vault = await tools.vault_run({ command: "echo got $PASS", secrets: [{ name: "PASS", reference: "op://Assistant/Site/password" }] });
				console.log(who.output, page, vault);
			` }],
		]);
		assert.ok(!result.error, result.text);
		assert.match(result.text, /agent\\nfrom a script/);
		assert.match(result.text, /Site/);
		assert.match(result.text, /got /);
		assert.doesNotMatch(result.text, /hunter2/);
	});
	await step("runs a scheduled script in the sandbox and sends what it prints, without the model", async () => {
		const [added] = await script([
			["job", { op: "add", name: "watch", command: "whoami; pwd; echo $((6 * 7))", cron: "* * * * *", notify: "owner", once: true }],
		]);
		assert.ok(!added.error, added.text);
		const { model } = await api("/state");
		const done = await until("the job's message", async () => {
			const now = await api("/state");
			return now.sent.some((message) => message.body.includes("agent\\n/workspace\\n42")) && now;
		}, 80_000);
		assert.equal(done.model.length, model.length);
		const [dom] = await script([["bash", { command: "chromium --headless --no-sandbox --dump-dom 'data:text/html,<p id=a></p><script>a.textContent=6*7</script>' 2>/dev/null" }]]);
		assert.match(dom.text, />42</);
	});
	await step("stays signed in when the browser is rebuilt, and reconnects to it", async () => {
		compose("up", "-d", "--wait", "--force-recreate", "--no-deps", "browser");
		const [, page] = await script([
			["browser", { args: ["open", "http://fakes:8080/site"] }],
			["browser", { args: ["snapshot"] }],
		]);
		assert.match(page.text, /Welcome back, Isaac/);
	});
	await step("gives watch scripts a browser from anywhere in the workspace", async () => {
		const code = 'import { watch } from "/opt/feather/watch.mjs"; await watch(async ({ open, price }) => { await open("data:text/html,<b></b><script>setTimeout(()=>document.querySelector(`b`).textContent=`$42`,900)</script>"); return { found: true, now: String(await price("b")) }; });';
		const [read] = await script([["bash", { command: `mkdir -p /workspace/scripts/w && cd /workspace/scripts/w && printf %s '${code}' > check.mjs && node check.mjs && npm prefix` }]]);
		const lines = '{"found":true,"now":"42"}\n/workspace/scripts/w';
		assert.ok(read.text.includes(JSON.stringify(lines).slice(1, -1)), read.text);
	});

	await step("reconnects to a rebuilt sandbox and keeps its files", async () => {
		await script([["bash", { command: "echo kept > ~/kept.txt" }]]);
		compose("up", "-d", "--wait", "--force-recreate", "--no-deps", "sandbox");
		const [files] = await script([["bash", { command: "cat ~/kept.txt notes/a.txt" }]]);
		assert.match(files.text, /kept\\nfrom the agent/);
	});
	await step("finishes its work after the bot is killed mid-answer", async () => {
		const [result] = await script([["bash", { command: "echo survived" }]], {
			slow: true,
			during: async () => {
				await new Promise((r) => setTimeout(r, 3000));
				compose("kill", "-s", "KILL", "bot");
				compose("up", "-d", "bot");
			},
		});
		assert.match(result.text, /survived/);
	});
	await step("serves the browser view", async () => {
		assert.equal((await fetch("http://127.0.0.1:16080/vnc.html")).status, 200);
	});
	await step("never shows the credential to the model or the chat, or logs it", async () => {
		assert.ok(!JSON.stringify(await api("/state")).includes(SECRET));
		assert.ok(!compose("logs").includes(SECRET));
	});
	console.log("\nAll checks passed.");
} catch (error) {
	console.error(`\nFAILED: ${error.stderr || error.stack}`);
	try {
		console.error(compose("logs", "--tail", "40", "bot"));
	} catch {}
	process.exitCode = 1;
} finally {
	if (process.argv.includes("--keep")) console.log(`Left running (project feather-test, view on port 16080, files in ${workspace})`);
	else compose("down", "-v", "--remove-orphans");
}

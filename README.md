# feather

My personal, self-improving assistant on Telegram. It runs on my own hardware in Docker, on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) with Claude.

- **Tends its own notes.** What it learns about me goes into Markdown files that it keeps current. Their index is in every prompt.
- **Skills:** methods it saved for itself, with scripts where useful, and uses when they fit.
- **Jobs:** scripts it runs on a cron schedule, for example to watch a website. They use no model calls until there is something to report.
- **Routines:** work it does itself at a set time, once or repeating. Plain reminders are routines too.
- **Watches:** "tell me when there's a Saturday opening" or "when it's under $200". It writes a script, shows what it reads right now, messages me once when it's there, and ends by itself. The checks use a signed-out browser and no model calls.
- **`/jobs`** lists all of them, with buttons to run one now, see what it last printed, pause it or delete it. No model call is needed for that.
- **Does real work.** It runs code in a Linux sandbox with internet access, and can script its own tools (code mode) for longer jobs.
- **Uses the web as a person would.** It has a real Chrome that stays signed in, and I can watch or take over from my phone.
- **Handles credentials carefully.** It can use logins from one 1Password vault without the model seeing the values.
- **Keeps going.** Jobs, routines and unfinished work survive restarts.
- **Asks with buttons.** When it needs a decision, I tap an option or "Other" to type my own.
- **Connects to [remote MCP servers](docs/mcp-login.md).** One Google sign-in gives access to Gmail and Calendar. Known reads run freely. Other Google tools are either blocked or require a tap on the exact call.
- **Asks first.** The bot enforces approvals for MCP tools outside the read list. For other routes, including the browser and shell, asking before it spends money, messages people, publishes or deletes is still only an instruction.

In Telegram: `/jobs`, `/model`, `/thinking`, `/new`, `/clear`, `/stop`, `/compact`, `/status`, `/help`.

This is a personal project, shared as it is. Fork it if it is useful to you.

## How it fits together

| Container | What it does |
|---|---|
| `bot` | The assistant: conversations, Claude login, 1Password. Runs no agent commands; code mode scripts run in an isolated VM here and can only call the agent's tools. |
| `sandbox` | Linux with internet access, where the agent's commands run. |
| `browser` | A real Chrome with a permanent profile, viewable from your own browser. |

All three share `./workspace` as `/workspace`. The agent's notes, skills and scripts are plain files there, and its instructions are in `workspace/AGENTS.md`.

## Set up

You need Docker, a Telegram account and a Claude login. To commit changes, also install [gitleaks](https://github.com/gitleaks/gitleaks).

1. `./scripts/setup.sh` creates `.env` and the workspace, and turns on the secret check before each commit.
2. In `.env`, set `TELEGRAM_BOT_TOKEN` (from @BotFather) and `TELEGRAM_ALLOWED_USER_IDS` (your numeric id, from @userinfobot).
3. Sign in to Claude: `docker compose run --rm bot login anthropic`
4. Start: `docker compose up -d --build`
5. Message the bot.

**1Password (optional).** Create a vault for the assistant and a service account with read-only access to that vault alone. Set `OP_SERVICE_ACCOUNT_TOKEN` in `.env` and add `vault` to `PI_PLUGINS`. The agent works with references and does not see values, though a command it runs with a credential could still send it somewhere.

**Browser.** Open the link the bot sends, or `http://localhost:6080/vnc.html` with the `BROWSER_VNC_PASSWORD` from `.env`. Sign in to sites there once; the logins stay.

## On a server

`just deploy` sends this checkout to a Linux server over SSH, builds it there and restarts what changed. The server keeps its own `.env`, workspace and data. It needs Docker with buildx, rsync, nftables, [gVisor](https://gvisor.dev) (`runsc` and its containerd shim) and an SSH user with passwordless sudo.

`deploy/` assumes other services share the server. The sandbox runs under gVisor, memory and CPU are capped, and a firewall lets the containers reach only each other and the public internet. Disk use is not capped.

First time:

1. On the server, create `/srv/feather`, owned by your SSH user with mode 700, and `/srv/feather/workspace`, owned by user id 1000.
2. Put a `.env` there with the settings from above, plus `COMPOSE_FILE=compose.yml:deploy/compose.server.yml`.
3. In `.env` on your own machine, set `FEATHER_HOST` to the server's SSH name.
4. Run `just deploy`. If the server has no Claude login yet, it reports that the bot did not start: sign in there with `sudo docker compose run --rm bot login anthropic`, then deploy again.
5. For the browser view over Tailscale, run `sudo tailscale serve --bg --https=8443 http://127.0.0.1:6080` on the server and set `BROWSER_VIEW_URL=https://<machine>.<tailnet>.ts.net:8443` in its `.env`.

Then `just logs`, `just status` and `just shell`. Never run two copies with the same bot token.

Anyone who can edit this directory or run Docker can reach the bot's credentials.

## Backups

`just backup` copies the conversations, logins, notes, browser profile, sandbox home and the server's `.env` to `~/Backups/feather` on this Mac, and checks that the databases are sound. The bot and browser pause briefly while their files are copied. `just backup-nightly` does this every night at 04:00 (macOS), keeps the newest 14 and sends a Telegram message if one fails. Packages installed with `apt` in the sandbox and browser caches are not included.

`just restore FILE` puts one back, after a backup of what is there now. On a new server, restore first and then run `just deploy`.

Backups are not encrypted and hold working logins. If the server is a virtual machine on the same Mac, they protect against a lost or broken VM, but not against losing the Mac or its disk: copy them somewhere else for that.

## Connect Gmail and Calendar

From this checkout on your Mac, run `just mcp-login google /path/to/client.json` with a Google **Desktop app** OAuth client. See [setup, permissions and disconnect](docs/mcp-login.md). No public callback server or changes to `.env` are needed. Keep the client JSON outside this repository.

## Everyday commands

When it runs on this machine:

```sh
docker compose logs -f bot           # what it is doing
docker compose up -d --build bot     # apply a code change; unfinished work resumes
node test/run.mjs                    # check all containers against fake outside services
```

`docker compose down` keeps all data. Adding `-v` deletes the conversations, Claude login and browser logins.

## License and credits

[MIT](LICENSE). `bot/` is a fork of [smixs/pi-durable-telegram](https://github.com/smixs/pi-durable-telegram), under its [MIT license](bot/LICENSE).

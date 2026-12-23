# feather

My personal, self-improving assistant on Telegram. It runs on my own hardware in Docker, on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) with Claude.

- **Improves with use.** It writes what it learns about me to Markdown notes, corrects old ones, and can write its own skills in `workspace/skills/`.
- **Does real work.** It runs code in a Linux sandbox with internet access, and can script its own tools (code mode) for longer jobs.
- **Uses the web as a person would.** It has a real Chrome that stays signed in, and I can watch or take over from my phone.
- **Handles credentials carefully.** It can use logins from one 1Password vault without the model seeing the values.
- **Keeps going.** Reminders and unfinished work survive restarts.
- **Asks first.** It is told to get my approval before it spends money, messages people, publishes or deletes. Nothing enforces this beyond its instructions.

In Telegram: `/model`, `/thinking`, `/new`, `/stop`, `/compact`, `/status`, `/help`.

This is a personal project, shared as it is. Fork it if it is useful to you.

## How it fits together

| Container | What it does |
|---|---|
| `bot` | The assistant: conversations, Claude login, 1Password. Runs no agent commands; code mode scripts run in an isolated VM here and can only call the agent's tools. |
| `sandbox` | Linux with internet access, where the agent's commands run. |
| `browser` | A real Chrome with a permanent profile, viewable from your own browser. |

All three share `./workspace` as `/workspace`. The agent's memory is Markdown in `workspace/memory/`.

## Set up

You need Docker, a Telegram account and a Claude login. To commit changes, also install [gitleaks](https://github.com/gitleaks/gitleaks).

1. `./scripts/setup.sh` creates `.env` and the workspace, and turns on the secret check before each commit.
2. In `.env`, set `TELEGRAM_BOT_TOKEN` (from @BotFather) and `TELEGRAM_ALLOWED_USER_IDS` (your numeric id, from @userinfobot).
3. Sign in to Claude: `docker compose run --rm bot login anthropic`
4. Start: `docker compose up -d --build`
5. Message the bot.

**1Password (optional).** Create a vault for the assistant and a service account with read-only access to that vault alone. Set `OP_SERVICE_ACCOUNT_TOKEN` in `.env` and add `vault` to `PI_PLUGINS`. The agent works with references and does not see values, though a command it runs with a credential could still send it somewhere.

**Browser.** Open the link the bot sends, or `http://localhost:6080/vnc.html` with the `BROWSER_VNC_PASSWORD` from `.env`. Sign in to sites there once; the logins stay.

## On the mini PC

The same steps work on x86-64 and arm64 Linux with Docker. For access over Tailscale:

```sh
sudo tailscale up --ssh        # you and trusted agents can SSH in, as your tailnet policy allows
tailscale serve --bg 6080      # the browser view, on your tailnet only
```

Then set `BROWSER_VIEW_URL=https://<machine>.<tailnet>.ts.net` in `.env` and run `docker compose up -d`.

Anyone who can edit this directory or run Docker can reach the bot's credentials.

## Everyday commands

```sh
docker compose logs -f bot           # what it is doing
docker compose up -d --build bot     # apply a code change; unfinished work resumes
node test/run.mjs                    # check all containers against fake outside services
```

`docker compose down` keeps all data. Adding `-v` deletes the conversations, Claude login and browser logins.

## License and credits

[MIT](LICENSE). `bot/` is a fork of [smixs/pi-durable-telegram](https://github.com/smixs/pi-durable-telegram), under its [MIT license](bot/LICENSE).

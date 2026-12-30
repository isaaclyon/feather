# Feather on the web (prototype)

The assistant without Telegram: a web app with a list of conversations, like messaging people. All of them share one workspace, with its notes and skills. Each routine has a conversation of its own.

On the owner's Mac it runs at login and is shared on the tailnet:

```sh
FEATHER_WEB_USERS=you@example.com scripts/web-install.sh   # installs, starts and prints the address
scripts/web-credentials.sh                                  # 1Password token and Google login, from the live bot
launchctl kickstart -k gui/$UID/local.feather-web           # restart, after a change to the code or credentials
tail -f ~/Library/Logs/feather-web.log
```

It uses pi's Claude login in `~/.pi/agent/auth.json` when that exists at install (`PI_AUTH_FILE` picks another file). Otherwise sign in to Claude in the app, under the bell. To run it by hand instead: `FEATHER_LOCAL_SHELL=1 npm run web` in `bot/`.

**There is no sandbox.** The agent's commands run as you on this Mac, and can read your files, also the credentials below. Hiding secrets from the model and the approval of MCP calls guard against mistakes, not against a command that sets out to get around them.

- **Who gets in:** through Tailscale, the logins in `FEATHER_WEB_USERS`, on the addresses in `FEATHER_WEB_DEVICES` if that is set. Tailscale Serve reaches the app through a secret path, so nothing else on this machine can claim to be you. Without Tailscale, the key in `web-key` opens the app.
- **Remote MCP:** calls that only read run at once. Every other call shows its exact arguments with Allow Once and Deny, for an hour. A typed message refuses it. Google may then ask its own question about the call. For a new calendar event, your first tap answers that too; for anything else it is a second card.
- **Browser:** a Chrome window of its own on this Mac, with its own profile. Sign in to sites there.
- **Remove it:** `launchctl bootout gui/$UID/local.feather-web`, delete the plist in `~/Library/LaunchAgents`, and `tailscale serve --https=8444 off`.

Settings: `FEATHER_WEB_PORT` (3850), `FEATHER_WEB_HOST` (127.0.0.1), `PI_DATA_DIR` (`~/.local/state/feather-web`), `PI_WORKDIR` (`workspace` in there), `PI_PROVIDER`, `PI_ACCOUNT` (the entry in the sign-in file to use for that provider, such as `anthropic-2`), `PI_MODEL`, `PI_THINKING`, `PI_TIMEZONE`.

| File | What it does |
| --- | --- |
| `docs.ts` | The stored list of chats and routines |
| `open.ts` | Puts the agent together: models, tools, prompt, storage |
| `routine-tool.ts`, `routine-task.ts` | The `routine` tool, and the durable task behind each schedule |
| `ask.ts` | The `ask` tool: a question with buttons |
| `approvals.ts` | Allow or deny one MCP call |
| `local-browser.ts`, `push.ts`, `model-login.ts` | Chrome on this Mac, notifications, signing in to the model |
| `shelf.ts` | Archiving and restoring chats, stopping, restarting and editing routines |
| `schedule.ts` | A schedule in words, and reading one written in plain words |
| `project.ts` | Turns a conversation into the messages the app shows |
| `access.ts` | Who may use the app |
| `hub.ts`, `server.ts` | Watches the conversations, and serves the app and its API |
| `../../web/` | The app. See the design system below |

## Design system

The app uses **Cobalt**, the design system it shares with Workbench (once Herdr Chat). Its source and description are in the workbench repo (`herdr/DESIGN.md`, `herdr/chat/web/`).

`styles.css`, `markdown.js`, `patch.js`, `sheets.js`, `tools.js` and `fonts/` in `bot/web/` are exact copies: do not edit them here. Change and commit them in workbench, then run `scripts/sync-design.sh`. It looks in `~/Developer/personal/workbench`, or `WORKBENCH_DIR`. With `--check` it only compares. What only Feather needs goes in `feather.css`, with the shared tokens.

A routine has a `prompt` (wakes the assistant), a `command` (a script), or both. A command that prints nothing costs no model call and shows nothing. An answer that starts with 🔇 is kept and does not mark the chat unread.

Workbench (`herdr/chat` in the workbench repo) shows the same chats as **Helper**. It signs in with `web-key`, passes requests on to this API, and listens to `/api/alerts` to send the notifications itself.

Not here yet: helpers, the `watch` tool, attachments, voice, offline use, and a backup of its data.

# Working on feather

- `bot/` is a fork of [smixs/pi-durable-telegram](https://github.com/smixs/pi-durable-telegram) (MIT), taken at commit `0abc82938e89b080ab3d53d6db90fd5c85d73881`. Keep changes to upstream files small so newer versions can be merged.
- Our additions: `src/runtime/remote.ts` (SSH to the other containers), `src/plugins/browser.ts`, `src/plugins/vault.ts`, `scripts/bundle-anthropic-auth.mjs`, `src/channel/choice.ts` and `src/channel/commands/model.ts` (`/model`, `/thinking`). Our edits to upstream: `src/agent/open.ts` (commands run in the sandbox; code mode), `src/agent/providers.ts` (Claude subscription shaping), `src/agent/tools/image-read.ts` (images in code mode scripts), `src/plugins/load.ts`, small hooks for `/model` and `/thinking` in `src/channel/` and `src/agent/fallback.ts`, "personal assistant" and English button examples in `src/agent/prompt.ts`, no mention of voice in `/help` and `/status` while it is off, and the npm packaging test is removed.
- Pi packages are pinned to 1.11.0 and patched at install by `scripts/patch-pi-durable.mjs`, which refuses other versions. Upgrade them only together with upstream.
- After a change: in `bot/`, run `npx tsc --noEmit`, `npx biome check .` and `npm test`; then `node test/run.mjs` at the top.
- Deploy with `docker compose up -d --build`. Never run `docker compose down -v` on the real project: it deletes the logins and conversations.
- `.env` and the `bot-data` and `browser-profile` volumes hold credentials. Do not print or copy them.
- The repository is public. `.githooks/pre-commit` runs gitleaks on staged changes (`scripts/setup.sh` turns it on) and GitHub Actions scans the history. Never bypass it with `--no-verify`. Mark a made-up value with `gitleaks:allow`, or list it in `.gitleaksignore`.

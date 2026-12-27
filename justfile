set dotenv-load

host := env("FEATHER_HOST", "")
remote := "cd /srv/feather && sudo docker compose"

_default:
    @just --list

# Check the code, as before a deploy
check:
    cd bot && npx tsc --noEmit -p tsconfig.json && npx biome check . && npm test

# Send this checkout to the server and restart what changed
deploy:
    ./deploy/deploy.sh

# Connect Google or a named remote MCP server using a private file on this Mac
mcp-login name file:
    node scripts/mcp-login.mjs {{quote(name)}} {{quote(file)}}

# Forget a connection on the server (also revoke it with the provider)
mcp-remove name:
    node scripts/mcp-login.mjs --remove {{quote(name)}}

# Copy the bot's data from the server to ~/Backups/feather on this Mac
backup:
    ./scripts/backup.sh

# Replace the bot's data on the server with a backup (asks first)
restore file:
    ./scripts/backup.sh restore {{quote(file)}}

# Back up every night at 04:00 from this Mac
backup-nightly:
    ./scripts/backup.sh install

# Follow the bot's log on the server
logs:
    ssh -t {{host}} '{{remote}} logs -f --tail 100 bot'

# What is running on the server, and which version
status:
    ssh {{host}} 'cat /srv/feather/REVISION; {{remote}} ps'

# A shell in the assistant's workspace on the server
shell:
    ssh -t {{host}} '{{remote}} exec -u agent -w /workspace sandbox bash'

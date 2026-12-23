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

# Follow the bot's log on the server
logs:
    ssh -t {{host}} '{{remote}} logs -f --tail 100 bot'

# What is running on the server, and which version
status:
    ssh {{host}} 'cat /srv/feather/REVISION; {{remote}} ps'

# A shell in the assistant's workspace on the server
shell:
    ssh -t {{host}} '{{remote}} exec -u agent -w /workspace sandbox bash'

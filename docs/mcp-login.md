# Connect a remote MCP server

Run this on your own machine, from the top of the checkout:

```sh
just mcp-login google ~/Downloads/client_secret_XXXX.json
just mcp-login things ~/private/things.json
```

It signs in with your browser if the server needs that, sends the login to the server in `FEATHER_HOST` over SSH, and restarts the bot. Running it again for the same name replaces the login. `just` calls `node scripts/mcp-login.mjs`, which needs Node 22.19 or newer.

The login is kept on the server. This command never prints it or passes it as an argument, and saves no copy here. The JSON file you give it is a secret: keep it out of this checkout, and delete it when you are done.

## What the bot can see

Use this with a single trusted Telegram owner. All allowed users and agent conversations share the same accounts. Connections are stored in `/data/mcp.sqlite` in the bot's private volume, not encrypted separately. Anyone with server or Docker admin access can read them. Model requests and conversations may include email and event content; approval prompts also show the exact arguments in Telegram.

Connect only servers you trust. The bot treats results as untrusted data, but malicious instructions in mail, events or tool descriptions could still mislead it. MCP approvals don't restrict the browser, shell or other tools. Check the recipient, content and any notifications before approving. Decline unfamiliar requests. For generic servers, only put tools you have verified in `read`.

Tools are discovered at startup. Check `/status` after connecting, then try “What's on my calendar tomorrow?” or “Which newsletters arrived today?” A successful login alone doesn't verify your permissions. For a safe write test, ask for a draft and tap **Deny**. The bot won't send that request to the server. A typed reply cannot approve a call. The first prompt expires after an hour by default. Google's additional prompt expires after five minutes or a restart.

## Google: Gmail and Calendar

One sign-in covers both.

1. Open Google's [quick setup for personal use](https://developers.google.com/workspace/guides/configure-mcp-servers#quick-setup). Choose **Desktop app** as the application type and leave **Use this client for an AI-powered agent** selected. Google rejects clients without that setting.
2. Download the client's JSON file.
3. Run `just mcp-login google <file>`, sign in, and tick every permission.

A Google Workspace administrator can block this for a work account.

It asks for these permissions, which are the ones Google lists for the two servers:

| Service | Scopes |
|---|---|
| Gmail | `gmail.readonly`, `gmail.compose`, `gmail.modify`, `gmail.settings.basic` |
| Calendar | `calendar.calendarlist.readonly`, `calendar.events.freebusy`, `calendar.events.readonly`, `calendar.events` |

Together they allow sending mail, changing mail filters and deleting events. What the assistant may do with them is up to the bot: only known read tools run without your tap in Telegram.

The bot uses Google's `/mcp/v1` addresses, where Google also asks for approval itself before some actions, such as sending mail, inviting guests or moving things to the trash. Expect a second question in Telegram for those: first the bot's, then Google's. In the web app, one tap answers both for a new calendar event. A Google Workspace administrator can make Google ask for more, including reads.

To disconnect, run `just mcp-remove google`. To end Google's side too, delete the app in your [Google Account connections](https://myaccount.google.com/connections).

### Sign-in ends early

If you made the client without the quick setup, and its consent screen is External and still in Testing, Google ends the sign-in after 7 days. The command says so when Google reports an end date. Use the quick setup, or publish the app.

## Other servers

The name is up to 24 of `a-z 0-9 _ -`, starting with a letter. `google`, `gmail` and `calendar` are taken.

With a fixed key:

```json
{
  "url": "https://mcp.example.com/mcp",
  "headers": { "Authorization": "Bearer YOUR_KEY" },
  "read": ["search", "get_item"]
}
```

`read` names the tools that only read. They run without asking; every other tool needs your tap in Telegram. Leave it out and every tool asks.

With OAuth, for a client you have already registered with the provider:

```json
{
  "url": "https://mcp.example.com/mcp",
  "read": ["search"],
  "oauth": {
    "clientId": "YOUR_CLIENT_ID",
    "clientSecret": "YOUR_CLIENT_SECRET",
    "authorizationUrl": "https://login.example.com/authorize",
    "tokenUrl": "https://login.example.com/token",
    "scopes": ["offline_access", "items.read"],
    "redirectUri": "http://127.0.0.1:8123/callback"
  }
}
```

| Setting | |
|---|---|
| `clientSecret` | Leave out for a public client. It is sent in the request body (`client_secret_post`). |
| `scopes` | Include what the provider needs to give a refresh token, often `offline_access`. Without a refresh token the command stops. |
| `redirectUri` | Must match the registration, on `127.0.0.1` or `localhost`, with a port. Left out, it is `http://127.0.0.1` with any free port. |
| `resource` | The server the login is for. Default: `url`. Set `null` if the provider refuses it. |
| `authorizationParams` | Extra parameters for the sign-in page, such as `{ "audience": "..." }`. |

The provider must support PKCE with S256. Automatic client registration is not supported.

## Disconnect

```sh
just mcp-remove things
```

This deletes the login from the server and restarts the bot. The provider may still count the login as valid, so also remove the app or key in your account there. `google` removes Gmail and Calendar together. Without `just`, run `node scripts/mcp-login.mjs --remove things` with `FEATHER_HOST` set.

## Check the command

```sh
node --test scripts/mcp-login.test.mjs
```

This uses no network, account or server.

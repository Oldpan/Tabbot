# skills.md (cli-gateway)

This doc is for running `cli-gateway` with Codex/Claude/Gemini style CLI agents via ACP (stdio).

## Config location

`cli-gateway` loads all configuration from:

- `~/.cli-gateway/config.json`

Override the home directory (useful for testing):

- `CLI_GATEWAY_HOME=/path/to/dir`

On first run, `cli-gateway` creates a minimal default `config.json` if missing.
When run in an interactive terminal, first run opens a setup wizard.

## Example config.json

Create `~/.cli-gateway/config.json`:

```json
{
  "dbPath": "~/.cli-gateway/data/gateway.db",
  "workspaceRoot": "~",

  "acpAgentCommand": "npx",
  "acpAgentArgs": ["-y", "@zed-industries/codex-acp@latest"],

  "uiDefaultMode": "verbose",
  "uiJsonMaxChars": 12000,

  "schedulerEnabled": true,
  "runtimeIdleTtlSeconds": 900,
  "maxBindingRuntimes": 30,

  "contextReplayEnabled": true,
  "contextReplayRuns": 8,
  "contextReplayMaxChars": 12000,

  "discordToken": "...",
  "discordAllowChannelId": "...",

  "telegramToken": "...",

  "feishuAppId": "...",
  "feishuAppSecret": "...",
  "feishuVerificationToken": "...",
  "feishuListenPort": 3030,

  "slackBotToken": "xoxb-...",
  "slackAppToken": "xapp-..."
}
```

Notes:
- `workspaceRoot` defaults to `~` (home dir). It is the default tool sandbox root.
- `dbPath` and `workspaceRoot` accept `~` / `~/...`.
- Relative paths are resolved relative to `~/.cli-gateway/`.

## Run (dev)

```bash
npm i
npm run dev
```

## Run (prod-ish)

```bash
npm run build
node dist/main.js
```

## Process guard (auto restart)

For crash-protection and auto-restart, use:

```bash
npm run build
npm run start:guard
```

This wraps `node dist/main.js` and restarts it with exponential backoff when
the process exits abnormally.

Useful env vars:

- `RESTART_BASE_DELAY_SECONDS` (default `2`)
- `RESTART_MAX_DELAY_SECONDS` (default `30`)
- `RESTART_MAX_ATTEMPTS` (default `0`, unlimited)
- `RESTART_ON_EXIT_0` (default `0`, do not restart on clean exit)

Examples:

```bash
# dev mode with auto restart on crash
npm run dev:guard

# restart even on exit 0 (rarely needed)
RESTART_ON_EXIT_0=1 bash scripts/run-guard.sh
```

For long-running production hosts, prefer `systemd` to supervise the guard
script, so service startup at boot and log collection are managed by OS.

## Switching workspace from chat

Per conversation binding (persistent via DB):

- Show: `/workspace show` (alias: `/ws show`)
- Set: `/workspace /abs/path`
- Set to home: `/workspace ~`

Changing workspace closes the current runtime so the next message starts in the new workspace.

## Permission UX

- Discord/Telegram: interactive Allow/Deny buttons.
- Fallback: `/allow <n>` and `/deny`.

## Telegram streaming & reactions

- Private chats: streams partial output via `sendMessageDraft` (best-effort) and sends a final message on completion.
- Group chats: falls back to `sendMessage` + `editMessageText`.
- The bot reacts to user messages and permission cards via `setMessageReaction` (best-effort).

## Slack setup

Slack uses **Socket Mode** — no public URL needed, connects via WebSocket.

### 1. Create a Slack App

Go to [api.slack.com/apps](https://api.slack.com/apps) → Create New App → From scratch.

### 2. Enable Socket Mode

Settings → Socket Mode → Enable → Create an App-Level Token with `connections:write` scope.
This gives you the **App Token** (`xapp-...`).

### 3. Add Bot scopes

OAuth & Permissions → Bot Token Scopes, add:
- `chat:write`
- `reactions:write`
- `app_mentions:read`
- `channels:history`
- `im:history`
- `groups:history`

### 4. Enable Events

Event Subscriptions → Enable Events → Subscribe to bot events:
- `app_mention` (for @mentions in channels)
- `message.im` (for DMs)

### 5. Enable Interactivity

Interactivity & Shortcuts → Enable (required for permission buttons).

### 6. Install App

Install App → Install to Workspace → copy the **Bot Token** (`xoxb-...`).

### 7. Enable App Home Messages tab (for DMs)

App Home → Messages Tab → enable "Allow users to send Slash commands and messages from the messages tab".

### 8. Configure cli-gateway

```json
{
  "slackBotToken": "xoxb-...",
  "slackAppToken": "xapp-..."
}
```

### Conversation isolation

- DM: isolated per user
- Channel @mention: isolated per channel (shared across members)
- Thread: replies always go into the same thread

### Reaction acks

- 🤔 `thinking_face` while the agent is running
- ✅ `white_check_mark` on success
- ❌ `x` on error

### Permission UI

Interactive Allow / Deny buttons posted as Block Kit messages in-thread.
Fallback: `/allow <n>` and `/deny` text commands still work.

## CI / coverage

- `npm run coverage` enforces >= 90% (lines/functions/statements)
- GitHub Actions CI runs coverage on every push/PR.

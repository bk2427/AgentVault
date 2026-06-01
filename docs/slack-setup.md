# Slack approvals — setup

AgentVault can route any `require_approval` action to Slack so you can **Approve/Deny
right from a Slack message**. Two modes:

| Mode | What you get | Setup effort |
|------|--------------|--------------|
| **Socket Mode** (recommended) | Interactive **Approve / Deny buttons** inside Slack. No public URL needed. | Create a small Slack app, get 2 tokens |
| **Webhook** | A notify-only message with a link back to the local approval page. | Paste one incoming-webhook URL |

The local approval page (`http://localhost:9876`) always works regardless — Slack is additive.

---

## Socket Mode (interactive buttons)

1. **Create an app** at <https://api.slack.com/apps> → *Create New App* → *From scratch*.
2. **Enable Socket Mode**: left nav → *Socket Mode* → toggle on. When prompted, generate an
   **App-Level Token** with the `connections:write` scope. Copy it — it starts with `xapp-`.
3. **Add bot scopes**: *OAuth & Permissions* → *Scopes* → *Bot Token Scopes* → add:
   - `chat:write` (post + update approval messages)
4. **Enable interactivity**: *Interactivity & Shortcuts* → toggle on. (With Socket Mode you do
   **not** need a Request URL.)
5. **Install** the app to your workspace: *Install App* → copy the **Bot User OAuth Token**
   (starts with `xoxb-`).
6. **Invite the bot** to the channel you'll use: in Slack, `/invite @YourApp` in e.g.
   `#agent-approvals`. Note the channel name or ID.
7. **Configure AgentVault:**
   ```bash
   agentvault slack configure \
     --mode socket \
     --bot-token xoxb-... \
     --app-token xapp-... \
     --channel '#agent-approvals'
   agentvault slack test          # posts a sample message
   ```
8. Start the server (`agentvault server`, or your IDE launches it). Socket Mode connects
   automatically; button clicks resolve the approval and update the message.

## Webhook (notify-only)

1. <https://api.slack.com/apps> → your app → *Incoming Webhooks* → toggle on → *Add New
   Webhook to Workspace* → pick a channel → copy the URL.
2. Configure:
   ```bash
   agentvault slack configure --mode webhook --webhook-url https://hooks.slack.com/services/...
   agentvault slack test
   ```
3. The Slack message includes an **Open approval page** button linking to
   `http://localhost:9876`, where you click Approve/Deny.

---

## Security properties

- **Fail-closed:** if Slack is unreachable, the request stays `pending` and ultimately
  **times out to denied** — a notifier failure can never auto-approve an action.
- Tokens are stored in `~/.agentvault/config.json` (file mode `0600`). Treat that file as a
  secret. Remove Slack with `agentvault slack disable`.
- The bot only needs `chat:write` — it can post and update its own approval messages, nothing
  else.

# Using AgentVault end to end

This is the full path from "I have the repo link" to "my AI agent is making real,
policy-checked actions with human sign-off." Plan for ~10 minutes.

> **What you get:** your agent never holds your API keys. It asks AgentVault to act;
> AgentVault checks your rules and either does it, blocks it, or pings you to approve.

---

## 0. Prerequisites

- **Node.js 20+** (`node --version`)
- An AI tool that speaks MCP: Claude Desktop, Cursor, Claude Code, or Codex
- (Optional) a Slack workspace where you can add an app

---

## 1. Clone & install

```bash
git clone <your-repo-url> agentvault
cd agentvault
npm install     # also builds the project automatically
```

## 2. Run the setup wizard

```bash
npm run setup -- --demo
```

You'll be asked to **choose a vault passphrase** (this encrypts your secrets and is never
stored — you'll need it whenever the server starts). The wizard then:

- creates your encrypted vault at `~/.agentvault/`
- registers an agent and prints its `AGENTVAULT_AGENT_ID` / `AGENTVAULT_AGENT_SECRET`
- creates a `mock_drive` demo integration so you can try things with no real account
- **prints a copy-paste MCP config block** for each AI tool

Keep that output handy — you'll paste one block in the next step. (Re-print anytime with
`node dist/cli.js mcp-config`.)

## 3. Connect your AI tool

Paste the block the wizard printed into your tool. Each block launches AgentVault's MCP
server with your agent identity + passphrase in its environment.

| Tool | Where the config goes |
|------|----------------------|
| **Claude Desktop** | Settings → Developer → Edit Config (`claude_desktop_config.json`). Merge into `mcpServers`. Restart Claude Desktop. |
| **Cursor** | Settings → MCP → Add, or edit `~/.cursor/mcp.json`. |
| **Claude Code** | Run the printed `claude mcp add …` command in your project. |
| **Codex** | Add the printed block to `~/.codex/config.toml`. |

After restarting the tool, you should see an `agentvault` MCP server with tools
`request_action`, `poll_approval`, `list_integrations`, `get_audit_log`.

> The MCP server also starts a local dashboard at **http://localhost:9876** whenever it runs.

## 4. Add a real integration (e.g. GitHub)

Open the dashboard:

```bash
npm run ui      # http://localhost:9876
```

Click **+ Create New** and fill in:

- **Title**: e.g. `GitHub: my-repo`
- **Service type**: `GitHub`
- **owner / repo / branch**: your repository
- **Login**: your GitHub username
- **Password / API token**: a GitHub personal access token (stored encrypted)
- **Permissions**: flip **Read** on, set **Write** to *Require my approval*, keep **Protect
  secrets** on (this blocks `.env`, keys, etc. no matter what)
- **Advanced Permissions** (optional): paste a JSON rule array for custom rules, e.g.
  ```json
  [{ "action_pattern": "merge_*", "decision": "require_approval", "description": "Merges need approval" }]
  ```

Click **Save**. Your toggles are compiled into enforced policy immediately.

## 5. (Optional) Connect Slack for approvals

So you can approve/deny from Slack instead of the web page. Quick version:

```bash
node dist/cli.js slack configure --mode socket \
  --bot-token xoxb-... --app-token xapp-... --channel '#agent-approvals'
node dist/cli.js slack test
```

Step-by-step Slack app creation (2 tokens, no public URL): [slack-setup.md](slack-setup.md).

## 6. Use it

In your AI tool, ask the agent to do something that touches the integration. The agent calls
`request_action`, and AgentVault decides:

- **Read an allowed file** → AgentVault fetches it and returns the content. The agent never
  sees your token.
- **Read `.env`** → blocked. The agent gets a denial and a reason.
- **Edit a file** (write = require approval) → you get a request on the dashboard
  **Approvals** tab (and in Slack if configured). Click **Approve** → AgentVault performs the
  edit and returns the result to the agent. Click **Deny** → it's blocked. No response in 10
  minutes → automatically denied.

Every decision is recorded in **Audit Log** (and `node dist/cli.js log`).

### Try it without your AI tool

A bundled demo agent connects over MCP exactly like Claude would and runs the three cases:

```bash
export AGENTVAULT_PASSPHRASE='your-passphrase'
export AGENTVAULT_AGENT_ID=ag_...        # from `npm run setup`
export AGENTVAULT_AGENT_SECRET=...
node examples/agent-usage/demo-agent.mjs
# It will pause on the edit — open http://localhost:9876 → Approvals → Approve.
```

---

## Everyday commands

```bash
npm run ui                       # dashboard
node dist/cli.js doctor          # check everything is wired up
node dist/cli.js log             # audit trail
node dist/cli.js mcp-config      # re-print IDE config
node dist/cli.js agent add <name># register another agent
node dist/cli.js slack disable   # turn Slack off
```

## Troubleshooting

- **Tool doesn't show AgentVault** → fully restart the AI app after editing its config; run
  `node dist/cli.js doctor`; make sure the path in the config points to this repo's
  `dist/cli.js` and that `npm install` built it.
- **"Incorrect vault passphrase"** → the `AGENTVAULT_PASSPHRASE` in the tool's config must
  match the passphrase you chose in setup.
- **Port 9876 in use** → set `AGENTVAULT_APPROVAL_PORT` in the environment.
- **Slack buttons do nothing** → buttons need Socket Mode *and* the server running
  (`agentvault server`, which your AI tool launches). Webhook mode is notify-only — approve on
  the web page.

## Security notes

- Secrets are encrypted with AES-256-GCM; the master key is derived from your passphrase and
  never written to disk. Treat `~/.agentvault/` as sensitive.
- Slack/notifier failures are **fail-closed**: a request never gets auto-approved because a
  notification couldn't be sent.
- This is a POC: the local dashboard has no auth (it trusts localhost), and the passphrase is
  supplied via env for the server. See the README's limitations section.

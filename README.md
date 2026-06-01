# AgentVault (POC)

A **policy-aware credential proxy for AI agents**. Agents never receive your raw API
keys or passwords. Instead they ask AgentVault to perform an action; AgentVault checks
your policy and either does it on their behalf, denies it, or asks you to approve it.

This is a **vertical-slice proof of concept** of the [PRD](docs/PRD.md):
one full loop working end to end (vault → policy → proxy execution → human approval → audit),
rather than the full 5-package monorepo.

## Get started (clone → running in ~2 min)

Requires **Node 20+**.

```bash
git clone <your-repo-url> agentvault
cd agentvault
npm install                 # installs deps AND builds (via the prepare script)

npm run setup -- --demo     # creates your vault, an agent, and a demo integration
#  → prompts for a vault passphrase, then PRINTS a copy-paste MCP config
#    block for Claude Desktop / Cursor / Claude Code / Codex.

npm run ui                  # opens the vault dashboard at http://localhost:9876
```

Paste the printed config block into your AI tool (see [Integrate](#integrate-into-your-ide--agent)),
optionally connect Slack, and your agent now goes through AgentVault for every external action.
Full walkthrough: [docs/end-to-end.md](docs/end-to-end.md).

## The key idea: the proxy model

The security only works because **AgentVault executes the action itself** and the agent
never holds the credential. If we handed the agent a token, it could bypass every rule.
Because we proxy the call:

- "Deny reading `.env`" is actually enforceable — we make the API call and refuse.
- "Edits require approval" holds — the agent can't edit without going through us.
- Every action is auditable, because every action flows through one choke point.

```
Agent ──request_action──▶ AgentVault ──┬─ policy: allow  ─▶ proxy executes ─▶ result
                                       ├─ policy: deny   ─▶ denied (nothing runs)
                                       └─ policy: approve ─▶ human approves ─▶ proxy executes
```

## Components (in `src/`)

| Module | Role |
|--------|------|
| `vault/` | AES-256-GCM encryption, scrypt key derivation. Master key never persisted. |
| `policy/` | Glob action/resource matching + JSON condition evaluator. First match wins, default deny. |
| `proxy/` | Executors that perform the real call. `mock` (offline demo) + `github` (real API). Agent never sees the secret. |
| `notifier/` | Local human-in-the-loop approval web page (`localhost:9876`) + timeout→deny. |
| `mcp/` | MCP server exposing `request_action`, `poll_approval`, `list_integrations`, `get_audit_log`. |
| `core/` | Orchestrator tying policy + approval + proxy together. |
| `cli.ts` | Operator CLI: init, vault, policy, agent, log, server. |

## Quick start

```bash
npm install
npm run build

# One-shot onboarding: init vault, register an agent, print IDE/agent config.
# Add --demo to also create an offline mock integration to play with.
node dist/cli.js setup --demo
```

`setup` prints ready-to-paste MCP config for **Claude Desktop, Cursor, Claude Code, and
Codex** — each one launches `node dist/cli.js server` with the agent identity + vault
passphrase in its environment. Paste the block for your tool and you're integrated.

Then open the vault UI to manage credentials and permissions:

```bash
node dist/cli.js ui          # → http://localhost:9876
```

### The vault UI

A local, Keeper-style web app at `http://localhost:9876`:
- **My Vault** — each integration with its Login / Password (show-hide), plus simple
  **Read** toggle, **Write** select (Deny / Require approval / Allow), and a **Protect
  secrets** toggle. An **Advanced Permissions** box accepts custom JSON rules.
- **Approvals** — pending human-in-the-loop requests with Approve/Deny.
- **Audit Log** — every decision, immutable.

Changing a toggle recompiles the integration's policy rules immediately, so it affects what
connected agents can do on their next request.

## Integrate into your IDE / agent

```bash
# Print config for one host (or omit --host for all of them):
node dist/cli.js mcp-config --host claude-desktop   # or cursor | claude-code | codex
node dist/cli.js doctor                              # sanity-check the setup
```

See [`examples/claude-mcp-config.json`](examples/claude-mcp-config.json) for the raw shape.

## Slack approvals (sign-off from Slack)

Route `require_approval` actions to Slack and approve/deny from a message:

```bash
node dist/cli.js slack configure --mode socket \
  --bot-token xoxb-... --app-token xapp-... --channel '#agent-approvals'
node dist/cli.js slack test
```

Socket Mode gives interactive buttons with **no public URL**; a webhook mode (notify-only) is
also supported. Full walkthrough: [`docs/slack-setup.md`](docs/slack-setup.md). Slack is
fail-closed — if it's unreachable, requests still time out to **denied**, never auto-approved.

## Real GitHub integration

```bash
node dist/cli.js vault-add        # executor: github, supply owner/repo + a PAT
node dist/cli.js policy import github_myrepo examples/policies/github.json
```

Now an agent calling `request_action { integration_id: "github_myrepo", action: "read_file",
resource: ".env" }` is denied twice over — by the policy rule *and* by the executor's hard
safety floor (`guard()`), which refuses `.env` regardless of policy.

## Tests

```bash
npm test
```

Covers the security-critical core: crypto round-trip + tamper detection, policy evaluation
(priority ordering, conditions, default-deny), and the full proxy loop including approval,
denial, and timeout semantics.

## What this POC deliberately leaves for later

- **Email / SMS notifiers** — Slack (Socket Mode + webhook) is implemented; others are TODO.
- **OS keychain** for the passphrase — the POC reads `AGENTVAULT_PASSPHRASE` for server mode.
- **Natural-language LLM rules** — only the native JSON conditions are implemented.
- **Per-agent policies, scoped-token issuance, web settings UI, monorepo split.**

## Security notes / honest limitations

- `action`/`resource` are partly agent-reported. The proxy derives the real effect where it
  can (e.g. GitHub paths) and `guard()` is the hard floor, but a richer integration spec
  (PRD open question #4) would tighten this.
- The local approval page has no auth — it trusts whoever can reach `localhost`. Fine for a
  single-user POC; production needs auth or Slack/email routing.

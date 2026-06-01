# AgentVault — Product Requirements & Architecture

**Version:** 0.1 (pre-build)  
**Status:** Planning  
**Author:** Bridget Kegelman  
**Date:** June 2026

---

## Table of Contents

1. [Problem Statement](#1-problem-statement)
2. [Product Vision](#2-product-vision)
3. [Use Cases](#3-use-cases)
4. [Functional Requirements](#4-functional-requirements)
5. [Non-Functional Requirements](#5-non-functional-requirements)
6. [System Architecture](#6-system-architecture)
7. [Data Models](#7-data-models)
8. [Policy Engine Specification](#8-policy-engine-specification)
9. [MCP Server API](#9-mcp-server-api)
10. [HITL (Human-in-the-Loop) Flows](#10-hitl-flows)
11. [CLI Specification](#11-cli-specification)
12. [Repo Structure](#12-repo-structure)
13. [Tech Stack](#13-tech-stack)
14. [Build Phases & Milestones](#14-build-phases--milestones)
15. [Open Questions](#15-open-questions)

---

## 1. Problem Statement

AI agents are increasingly running autonomously — writing code, editing files, calling APIs, managing calendars, and transacting on behalf of users. Today, there is no standard security layer between an agent and the external services it accesses. The two dominant patterns are:

- **Full access:** The agent is handed a raw API key and can do anything the key permits.
- **No access:** The agent cannot touch external services at all.

Neither is acceptable for production use. What is missing is a **policy-aware credential proxy** — something that holds secrets, enforces rules about what an agent may do with them, and routes sensitive actions to a human for approval before they execute.

This is the gap AgentVault fills.

---

## 2. Product Vision

AgentVault is an **MCP server + local vault + policy engine** that sits between AI agents and every external service they touch. Agents never receive raw credentials. Instead, they call AgentVault tools to request permission for an action. AgentVault checks the stored policy for that integration, then either:

- **Approves** the action and returns a scoped, time-limited token or executes on the agent's behalf.
- **Denies** the action and returns a structured reason.
- **Escalates** the action to the human owner via Slack, waits for approval or rejection, then returns the result.

The user manages policies through a CLI (Phase 1) and later a local web UI (Phase 2).

**Core design principles:**
- **Local-first:** All secrets are encrypted on the user's machine. Nothing is sent to a cloud service.
- **Least privilege:** Agents get the minimum access needed, scoped to the action requested.
- **Auditable:** Every request, decision, and approval is logged immutably.
- **Agent-agnostic:** Any agent that supports MCP can connect — Claude, GPT-based agents, LangChain, custom scripts.

---

## 3. Use Cases

### 3.1 Google Drive — Conditional Edit Access

**Setup:** The user has configured AgentVault with their Google Drive OAuth token. The policy for Google Drive says:
- Read: `allow`
- Create new files: `allow`
- Edit existing files: `require_approval`
- Delete: `deny`

**Flow:**
1. An AI agent (e.g., a document assistant) needs to update a quarterly report in Google Drive.
2. The agent calls AgentVault MCP tool: `request_action` with `integration: "google_drive"`, `action: "edit_file"`, `resource: "Q2 Report.docx"`, `reason: "Updating revenue figures in section 3 per user instruction"`.
3. AgentVault checks policy → action is `require_approval`.
4. AgentVault posts a Slack message to the user:
   ```
   🔐 AgentVault Approval Request
   Agent wants to: Edit "Q2 Report.docx" in Google Drive
   Reason: Updating revenue figures in section 3 per user instruction
   [✅ Approve] [❌ Deny]
   ```
5. User clicks Approve.
6. AgentVault issues a scoped Google Drive edit token, returns it to the agent.
7. Agent performs the edit. AgentVault logs the action.

**If user does not respond in 10 minutes:** AgentVault returns `status: timeout, result: denied`. Agent handles gracefully.

---

### 3.2 GitHub — File-Level Restrictions

**Setup:** The user's coding agent has access to a GitHub repo. Policy says:
- Push commits: `allow`
- Create/delete branches: `allow`
- View or edit `.env` files: `deny`
- View or edit `README.md`: `deny`
- Merge pull requests: `require_approval`

**Flow A — Blocked file access:**
1. Agent calls `request_action` with `integration: "github"`, `action: "read_file"`, `resource: ".env"`.
2. Policy engine evaluates: matches rule `deny` for `.env` files.
3. AgentVault returns: `status: denied, reason: "Reading .env files is not permitted for this integration"`.
4. Agent receives denial and adjusts behavior without ever seeing the credential.

**Flow B — Normal commit:**
1. Agent calls `request_action` with `action: "push_commit"`, `resource: "src/auth.ts"`.
2. Policy engine evaluates: `allow`.
3. AgentVault returns a short-lived GitHub token scoped to that repo.
4. Agent pushes the commit. Audit log records: timestamp, agent ID, action, resource, decision.

---

### 3.3 Stripe — Dollar-Amount Gating

**Setup:** A billing agent manages subscriptions. Policy for Stripe says:
- Read customer data: `allow`
- Issue refunds under $50: `allow`
- Issue refunds $50–$500: `require_approval`
- Issue refunds over $500: `deny`
- Cancel subscriptions: `require_approval`

**Flow:**
1. Agent calls `request_action` with `integration: "stripe"`, `action: "issue_refund"`, `resource: "customer_id_123"`, `metadata: { amount: 75 }`.
2. Policy engine evaluates `amount: 75` against rule — falls in `require_approval` band.
3. Slack message sent to user with refund details, customer name, reason.
4. User approves. Agent receives approval token and executes refund.

---

### 3.4 Slack — Scoped Messaging

**Setup:** An assistant agent can post to certain Slack channels but not others. Policy:
- Post to `#general`: `deny`
- Post to `#ai-updates`: `allow`
- Post to any DM: `require_approval`

**Flow:**
1. Agent tries to DM a team member.
2. AgentVault escalates to the user via their own DM for approval.
3. User approves. Message is sent. Logged.

---

### 3.5 Email (Gmail/Outlook) — Send on Behalf

**Setup:** Executive assistant agent can draft emails but not send without approval. Policy:
- Draft email: `allow`
- Send email to internal team: `require_approval`
- Send email to external recipients: `require_approval` + `cc_user: true`

**Flow:**
1. Agent drafts and wants to send an email to a client.
2. Approval request sent to user via Slack with full email preview.
3. User approves. Email is sent. User is CC'd per policy.

---

## 4. Functional Requirements

### 4.1 Vault

| ID | Requirement |
|----|------------|
| V-01 | Store integration credentials (API keys, OAuth tokens, username/password pairs) encrypted at rest using AES-256-GCM |
| V-02 | Each credential entry has: `integration_id`, `name`, `credential_type`, `encrypted_value`, `created_at`, `last_used_at` |
| V-03 | Master encryption key is derived from a user-supplied passphrase using PBKDF2 or Argon2id and stored nowhere |
| V-04 | Vault is a local SQLite database at a configurable path (default: `~/.agentvault/vault.db`) |
| V-05 | CLI can add, list, rotate, and delete credentials |
| V-06 | Vault supports multiple credential types: `api_key`, `oauth_token`, `bearer_token`, `username_password`, `custom` |

### 4.2 Policy Engine

| ID | Requirement |
|----|------------|
| P-01 | Each integration has a policy file (stored in SQLite) with a set of rules |
| P-02 | Rule structure: `{ action_pattern, resource_pattern, condition, decision }` |
| P-03 | Decisions: `allow`, `deny`, `require_approval` |
| P-04 | Rules are evaluated in order; first match wins |
| P-05 | A default catch-all rule can be set per integration (default: `deny`) |
| P-06 | Conditions support: metadata field comparisons (`amount < 50`), resource path globs (`*.env`, `.env*`), regex on resource strings |
| P-07 | Advanced rules: user may supply a free-text natural language rule that is evaluated by a local LLM call at runtime |
| P-08 | CLI can view, add, edit, and delete rules per integration |

### 4.3 MCP Server

| ID | Requirement |
|----|------------|
| M-01 | Expose an MCP server that agents connect to via stdio or HTTP/SSE transport |
| M-02 | Tool: `request_action` — agent submits an action request; receives `approved`, `denied`, or `pending` |
| M-03 | Tool: `poll_approval` — agent polls on a pending request ID to check if human has responded |
| M-04 | Tool: `list_integrations` — agent can see which integrations are available (no credentials returned) |
| M-05 | Tool: `get_audit_log` — agent or user can retrieve recent audit entries |
| M-06 | MCP server requires an agent to identify itself with an `agent_id` on connection (configured by user) |
| M-07 | All tool responses are structured JSON with consistent shape: `{ status, request_id, result, reason, expires_at }` |

### 4.4 HITL — Slack Notifier

| ID | Requirement |
|----|------------|
| H-01 | Send approval requests to a configured Slack webhook or bot |
| H-02 | Slack message includes: agent ID, integration, action, resource, reason supplied by agent, timestamp |
| H-03 | Slack message includes interactive buttons: Approve / Deny |
| H-04 | Approval/denial response is received via a lightweight local HTTP listener (or Slack Socket Mode) |
| H-05 | Pending requests time out after a configurable duration (default: 10 minutes) |
| H-06 | On timeout, the request resolves as `denied` |
| H-07 | User can optionally require a comment when denying (for audit purposes) |

### 4.5 Audit Log

| ID | Requirement |
|----|------------|
| A-01 | Every `request_action` call is logged regardless of outcome |
| A-02 | Log fields: `timestamp`, `agent_id`, `integration_id`, `action`, `resource`, `metadata`, `decision`, `decided_by` (`policy` or `human: user@email`), `decision_at`, `notes` |
| A-03 | Audit log is append-only (no deletes, no edits) |
| A-04 | CLI command to tail and filter the audit log |

### 4.6 CLI

| ID | Requirement |
|----|------------|
| C-01 | `agentvault vault add` — add a credential |
| C-02 | `agentvault vault list` — list integrations (no secrets shown) |
| C-03 | `agentvault vault rotate <id>` — replace credential value |
| C-04 | `agentvault policy show <integration>` — print rules for an integration |
| C-05 | `agentvault policy add-rule <integration>` — interactive rule builder |
| C-06 | `agentvault policy set-default <integration> <allow\|deny\|require_approval>` — set catch-all |
| C-07 | `agentvault agent list` — show registered agents |
| C-08 | `agentvault agent add <name>` — register an agent, returns an `agent_id` |
| C-09 | `agentvault log tail` — stream recent audit entries |
| C-10 | `agentvault log filter --integration <id> --decision <deny\|approved>` — filtered log view |
| C-11 | `agentvault server start` — start the MCP server |
| C-12 | `agentvault server status` — show running server info and connected agents |

---

## 5. Non-Functional Requirements

| Category | Requirement |
|----------|------------|
| Security | All secrets encrypted at rest (AES-256-GCM). Master key never persisted. Vault DB has 0600 file permissions. |
| Security | No network calls except Slack notifications and outbound API calls made on agent's behalf |
| Privacy | No telemetry, no analytics, no external data transmission |
| Performance | `request_action` must evaluate and respond in < 100ms for `allow`/`deny` decisions (no network call) |
| Performance | MCP server should handle at least 10 concurrent agent connections |
| Reliability | If Slack notifier fails, the request should fall back to `denied` with an error logged, never silently approved |
| Portability | Runs on macOS and Linux. Windows support optional in Phase 2. |
| Auditability | Audit log entries cannot be deleted via any CLI command. Deletion requires direct DB access. |

---

## 6. System Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                        AI AGENT(S)                          │
│   (Claude, GPT, LangChain, custom scripts, etc.)            │
└────────────────────────┬────────────────────────────────────┘
                         │ MCP protocol (stdio or HTTP/SSE)
                         ▼
┌─────────────────────────────────────────────────────────────┐
│                    MCP SERVER                               │
│  Tools: request_action, poll_approval,                      │
│         list_integrations, get_audit_log                    │
│                                                             │
│  - Validates agent_id                                       │
│  - Parses and routes requests                               │
│  - Returns structured responses                             │
└──────┬───────────────────────────────────────┬─────────────┘
       │                                       │
       ▼                                       ▼
┌─────────────────┐                  ┌──────────────────────┐
│  POLICY ENGINE  │                  │    VAULT MODULE      │
│                 │                  │                      │
│  - Load rules   │                  │  - Decrypt secrets   │
│  - Match action │                  │  - Issue scoped      │
│  - Evaluate     │                  │    tokens            │
│    conditions   │                  │  - Rotate creds      │
│  - Return       │                  │  - Log last_used     │
│    decision     │                  └──────────────────────┘
└──────┬──────────┘                           │
       │                                      │
       │ decision = require_approval           │
       ▼                                      │
┌─────────────────┐                           │
│  HITL NOTIFIER  │                           │
│                 │                           │
│  - Build Slack  │                           │
│    message      │                           │
│  - Send webhook │                           │
│  - Listen for   │                           │
│    response     │                           │
│  - Handle       │                           │
│    timeout      │                           │
└──────┬──────────┘                           │
       │                                      │
       └──────────────────┬───────────────────┘
                          ▼
┌─────────────────────────────────────────────────────────────┐
│                    SQLITE DATABASE                          │
│                                                             │
│  Tables:                                                    │
│  - credentials  (encrypted)                                 │
│  - integrations (metadata, policy rules)                    │
│  - agents       (registered agent IDs)                      │
│  - approval_requests (pending/resolved)                     │
│  - audit_log    (append-only)                               │
└─────────────────────────────────────────────────────────────┘
       ▲
       │
┌──────┴──────────┐
│   CLI           │
│  (agentvault)   │
│  Vault mgmt,    │
│  policy config, │
│  log viewer,    │
│  server control │
└─────────────────┘
```

### Component Interactions

**Happy path (allow):**
```
Agent → MCP Server → Policy Engine → allow
                   → Vault (issue token)
                   → Audit Log (write)
                   → Agent (return token + expires_at)
```

**Escalation path (require_approval):**
```
Agent → MCP Server → Policy Engine → require_approval
                   → Audit Log (write: pending)
                   → HITL Notifier → Slack message
                   → Return { status: pending, request_id }

Agent → MCP Server → poll_approval(request_id)
                   → Check approval_requests table
                   → [waiting] → return { status: pending }

User clicks Approve in Slack →
  → Local HTTP listener receives callback
  → approval_requests table updated
  → Audit Log updated

Agent → MCP Server → poll_approval(request_id)
                   → status: approved
                   → Vault (issue token)
                   → Return token to agent
```

**Deny path:**
```
Agent → MCP Server → Policy Engine → deny
                   → Audit Log (write: denied)
                   → Return { status: denied, reason }
```

---

## 7. Data Models

### 7.1 `integrations` table

```sql
CREATE TABLE integrations (
  id            TEXT PRIMARY KEY,       -- e.g. "google_drive", "github_myrepo"
  name          TEXT NOT NULL,
  credential_id TEXT REFERENCES credentials(id),
  default_rule  TEXT NOT NULL DEFAULT 'deny',  -- allow | deny | require_approval
  created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

### 7.2 `credentials` table

```sql
CREATE TABLE credentials (
  id              TEXT PRIMARY KEY,
  integration_id  TEXT NOT NULL,
  cred_type       TEXT NOT NULL,  -- api_key | oauth_token | bearer_token | username_password | custom
  encrypted_value BLOB NOT NULL,  -- AES-256-GCM encrypted JSON
  iv              BLOB NOT NULL,  -- 12-byte nonce
  auth_tag        BLOB NOT NULL,  -- 16-byte GCM auth tag
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_used_at    DATETIME
);
```

### 7.3 `policy_rules` table

```sql
CREATE TABLE policy_rules (
  id              TEXT PRIMARY KEY,
  integration_id  TEXT NOT NULL REFERENCES integrations(id),
  priority        INTEGER NOT NULL,   -- lower = evaluated first
  action_pattern  TEXT NOT NULL,      -- glob or regex, e.g. "edit_*", "read_file"
  resource_pattern TEXT,              -- glob, e.g. "*.env", ".env*", null = any
  condition_expr  TEXT,               -- JSON expression or natural language
  decision        TEXT NOT NULL,      -- allow | deny | require_approval
  description     TEXT,               -- human-readable note
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

### 7.4 `agents` table

```sql
CREATE TABLE agents (
  id          TEXT PRIMARY KEY,   -- UUID assigned on registration
  name        TEXT NOT NULL,
  description TEXT,
  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_seen   DATETIME
);
```

### 7.5 `approval_requests` table

```sql
CREATE TABLE approval_requests (
  id              TEXT PRIMARY KEY,    -- UUID
  agent_id        TEXT NOT NULL,
  integration_id  TEXT NOT NULL,
  action          TEXT NOT NULL,
  resource        TEXT,
  reason          TEXT,                -- agent-supplied justification
  metadata        TEXT,                -- JSON string (amount, etc.)
  status          TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | denied | timeout
  decided_by      TEXT,                -- 'policy' | 'human:<slack_user>'
  decided_at      DATETIME,
  human_note      TEXT,                -- optional note from approver
  expires_at      DATETIME NOT NULL,
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

### 7.6 `audit_log` table

```sql
CREATE TABLE audit_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp       DATETIME DEFAULT CURRENT_TIMESTAMP,
  agent_id        TEXT NOT NULL,
  integration_id  TEXT NOT NULL,
  action          TEXT NOT NULL,
  resource        TEXT,
  metadata        TEXT,               -- JSON
  decision        TEXT NOT NULL,      -- allow | deny | approved | timeout
  decided_by      TEXT NOT NULL,      -- policy | human:<id>
  request_id      TEXT,               -- references approval_requests if applicable
  note            TEXT
  -- NO DELETE permission on this table via application layer
);
```

---

## 8. Policy Engine Specification

### 8.1 Rule Evaluation Algorithm

```
function evaluate(agent_id, integration_id, action, resource, metadata):
  1. Load all rules for integration_id, ordered by priority ASC
  2. For each rule:
     a. Match action against action_pattern (glob match)
     b. If resource_pattern exists, match resource against it (glob match)
     c. If condition_expr exists, evaluate it against metadata
     d. If all match: return rule.decision
  3. If no rule matched: return integration.default_rule
```

### 8.2 Condition Expression Format (Simple)

Simple conditions are JSON expressions evaluated natively:

```json
{ "field": "amount", "op": "<", "value": 50 }
{ "field": "amount", "op": "between", "value": [50, 500] }
{ "field": "recipient_domain", "op": "eq", "value": "internal.company.com" }
{ "field": "channel", "op": "in", "value": ["#general", "#announcements"] }
```

Supported operators: `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `between`, `in`, `not_in`, `matches` (regex)

### 8.3 Advanced Rules (Natural Language)

Users may enter free-text rules in the advanced settings section:

```
"Allow if the commit does not touch any file ending in .env or containing the word 'secret'"
"Deny if the refund amount exceeds the customer's total spend in the last 30 days"
"Require approval if the email recipient is not in the user's contacts"
```

At runtime, when a rule has a `condition_expr` of type `natural_language`, the policy engine sends the rule text + action metadata to a local Claude API call (using the user's own Claude API key stored in vault) and receives `true`/`false`. This is the only case where an LLM is invoked at decision time.

### 8.4 Example Policy (JSON representation)

```json
{
  "integration_id": "github_myrepo",
  "default_rule": "deny",
  "rules": [
    {
      "priority": 1,
      "action_pattern": "*",
      "resource_pattern": ".env*",
      "decision": "deny",
      "description": "Never allow access to .env files"
    },
    {
      "priority": 2,
      "action_pattern": "*",
      "resource_pattern": "README.md",
      "decision": "deny",
      "description": "Block README edits"
    },
    {
      "priority": 3,
      "action_pattern": "merge_pull_request",
      "decision": "require_approval",
      "description": "Human must approve all merges"
    },
    {
      "priority": 4,
      "action_pattern": "push_commit",
      "decision": "allow",
      "description": "Commits to any other file are fine"
    },
    {
      "priority": 5,
      "action_pattern": "read_file",
      "decision": "allow",
      "description": "Reading is allowed everywhere (except .env, caught above)"
    }
  ]
}
```

---

## 9. MCP Server API

### Tool: `request_action`

Agents call this to request permission before taking any action on an external service.

**Input:**
```json
{
  "integration_id": "string",      // required — which integration to act on
  "action": "string",              // required — what the agent wants to do
  "resource": "string",            // optional — specific file, channel, customer, etc.
  "reason": "string",              // optional but strongly recommended — why
  "metadata": { ... }              // optional — any structured data for condition eval
}
```

**Output (allow):**
```json
{
  "status": "approved",
  "request_id": "uuid",
  "decided_by": "policy",
  "credential": { ... },           // scoped credential or token
  "expires_at": "ISO8601"
}
```

**Output (deny):**
```json
{
  "status": "denied",
  "request_id": "uuid",
  "decided_by": "policy",
  "reason": "Reading .env files is not permitted for integration github_myrepo"
}
```

**Output (pending):**
```json
{
  "status": "pending",
  "request_id": "uuid",
  "message": "Approval request sent to user via Slack. Poll for resolution.",
  "expires_at": "ISO8601"
}
```

---

### Tool: `poll_approval`

Agents call this after receiving a `pending` response to check if the human has decided.

**Input:**
```json
{
  "request_id": "uuid"
}
```

**Output:**
```json
{
  "status": "pending" | "approved" | "denied" | "timeout",
  "credential": { ... },           // only present if approved
  "decided_by": "human:U012AB3CD", // Slack user ID
  "human_note": "string"           // optional note from approver
}
```

---

### Tool: `list_integrations`

Returns integrations visible to the connecting agent. No secrets returned.

**Output:**
```json
{
  "integrations": [
    { "id": "google_drive", "name": "Google Drive", "default_rule": "require_approval" },
    { "id": "github_myrepo", "name": "GitHub: my-repo", "default_rule": "deny" }
  ]
}
```

---

### Tool: `get_audit_log`

**Input:**
```json
{
  "limit": 50,
  "integration_id": "string",       // optional filter
  "decision": "string"              // optional filter: allow | deny | approved | timeout
}
```

**Output:**
```json
{
  "entries": [ ... ]
}
```

---

## 10. HITL Flows

### 10.1 Slack Approval Message Format

```
🔐 *AgentVault Approval Request*

*Agent:* my-coding-agent
*Integration:* GitHub (my-repo)
*Action:* merge_pull_request
*Resource:* PR #42 — "Add user authentication"
*Reason:* All tests passing. Merging as instructed by user.
*Requested:* 2026-06-01 14:32 UTC
*Expires:* 2026-06-01 14:42 UTC (10 min)

[✅ Approve]  [❌ Deny]
```

### 10.2 Approval Callback

When the user clicks Approve or Deny in Slack:

- Slack sends an interactive callback to the local HTTP listener (`http://localhost:PORT/slack/callback`)
- AgentVault updates `approval_requests` table: `status`, `decided_by`, `decided_at`
- Audit log is updated
- Next `poll_approval` call from the agent receives the resolved state

### 10.3 Local HTTP Listener

- Starts automatically when MCP server starts
- Listens on a configurable port (default: `9876`)
- Only accepts requests from Slack's IP ranges (validation via `X-Slack-Signature` header)
- If Slack cannot reach localhost (e.g., no public URL), Socket Mode is used instead (requires Slack app setup)

### 10.4 Timeout Handling

- A background timer runs for each pending request
- On expiry: status is set to `timeout`, audit log records `decision: timeout, decided_by: system`
- Agent receives `{ status: timeout, reason: "No response within 10 minutes. Request denied." }`
- **Security guarantee:** Timeout always results in denial, never approval.

---

## 11. CLI Specification

### Installation

```bash
npm install -g agentvault
# or
npx agentvault
```

### First-time setup

```bash
agentvault init
# Prompts for vault passphrase (never stored)
# Creates ~/.agentvault/vault.db
# Creates ~/.agentvault/config.json

agentvault slack configure
# Prompts for Slack webhook URL or app bot token
# Tests the connection
```

### Credential management

```bash
agentvault vault add
# Interactive: integration name, cred type, credential value

agentvault vault list
# Output:
# ID               NAME            TYPE          LAST USED
# google_drive     Google Drive    oauth_token   2026-06-01 09:12
# github_myrepo    GitHub: my-repo api_key       2026-05-30 17:44

agentvault vault rotate google_drive
# Prompts for new credential value. Old value is overwritten.

agentvault vault delete google_drive
# Requires confirmation. Removes credential and all associated policies.
```

### Policy management

```bash
agentvault policy show google_drive
# Prints all rules in priority order

agentvault policy add-rule google_drive
# Interactive wizard:
#   Action pattern: edit_file
#   Resource pattern (optional): *
#   Condition (optional): 
#   Decision [allow/deny/require_approval]: require_approval
#   Description: All file edits need human approval

agentvault policy set-default google_drive require_approval

agentvault policy delete-rule google_drive --rule-id <id>
```

### Agent management

```bash
agentvault agent add "my-coding-agent"
# Output: Agent registered. ID: ag_a1b2c3d4
# Add this ID to your agent's MCP config as agent_id

agentvault agent list
# ID              NAME               LAST SEEN
# ag_a1b2c3d4     my-coding-agent    2026-06-01 14:30

agentvault agent revoke ag_a1b2c3d4
# Agent can no longer connect to MCP server
```

### Log viewer

```bash
agentvault log tail
# Streams new audit entries in real time

agentvault log filter --integration github_myrepo --decision denied --since 24h
# Table of matching audit entries

agentvault log show <request_id>
# Full detail for one audit entry
```

### Server

```bash
agentvault server start
# Starts MCP server (stdio mode by default)
# Use --transport http for HTTP/SSE mode

agentvault server start --transport http --port 8080

agentvault server status
# Running: yes
# Transport: http :8080
# Connected agents: 2 (my-coding-agent, my-research-agent)
# Pending approvals: 1
```

---

## 12. Repo Structure

```
agentvault/
├── packages/
│   ├── mcp-server/
│   │   ├── src/
│   │   │   ├── index.ts           # Entry point, MCP server setup
│   │   │   ├── tools/
│   │   │   │   ├── request-action.ts
│   │   │   │   ├── poll-approval.ts
│   │   │   │   ├── list-integrations.ts
│   │   │   │   └── get-audit-log.ts
│   │   │   ├── middleware/
│   │   │   │   └── agent-auth.ts  # Validate agent_id on connect
│   │   │   └── types.ts
│   │   ├── package.json
│   │   └── tsconfig.json
│   │
│   ├── policy-engine/
│   │   ├── src/
│   │   │   ├── index.ts           # evaluate() main function
│   │   │   ├── matcher.ts         # Glob and regex pattern matching
│   │   │   ├── condition-eval.ts  # Simple condition expression evaluator
│   │   │   ├── nl-eval.ts         # Natural language condition via Claude API
│   │   │   └── types.ts
│   │   ├── package.json
│   │   └── tsconfig.json
│   │
│   ├── vault/
│   │   ├── src/
│   │   │   ├── index.ts           # Vault class: add, get, rotate, delete
│   │   │   ├── crypto.ts          # AES-256-GCM encrypt/decrypt, key derivation
│   │   │   ├── db.ts              # SQLite setup, migrations
│   │   │   ├── token-issuer.ts    # Scoped token generation
│   │   │   └── types.ts
│   │   ├── package.json
│   │   └── tsconfig.json
│   │
│   ├── notifier/
│   │   ├── src/
│   │   │   ├── index.ts           # Notifier class: send(), listen()
│   │   │   ├── slack.ts           # Slack message builder + webhook sender
│   │   │   ├── callback-server.ts # Local HTTP listener for Slack callbacks
│   │   │   ├── timeout.ts         # Expiry timer management
│   │   │   └── types.ts
│   │   ├── package.json
│   │   └── tsconfig.json
│   │
│   └── cli/
│       ├── src/
│       │   ├── index.ts           # CLI entry point (commander.js)
│       │   ├── commands/
│       │   │   ├── init.ts
│       │   │   ├── vault.ts
│       │   │   ├── policy.ts
│       │   │   ├── agent.ts
│       │   │   ├── log.ts
│       │   │   ├── server.ts
│       │   │   └── slack.ts
│       │   └── ui/
│       │       ├── prompts.ts     # Interactive CLI prompts (inquirer.js)
│       │       └── table.ts       # Formatted table output
│       ├── package.json
│       └── tsconfig.json
│
├── schema/
│   └── migrations/
│       ├── 001_initial.sql
│       └── 002_audit_log.sql
│
├── examples/
│   ├── claude-mcp-config.json     # Example Claude Desktop MCP config
│   ├── policies/
│   │   ├── github-example.json
│   │   ├── google-drive-example.json
│   │   └── stripe-example.json
│   └── agent-usage/
│       └── example-agent.ts       # Example agent using AgentVault
│
├── docs/
│   ├── getting-started.md
│   ├── policy-guide.md
│   ├── slack-setup.md
│   └── security-model.md
│
├── package.json                   # Workspace root
├── tsconfig.base.json
├── turbo.json                     # Turborepo config (optional)
└── README.md
```

---

## 13. Tech Stack

| Layer | Technology | Rationale |
|-------|-----------|-----------|
| Language | TypeScript | MCP SDK is TS-native; strong typing for security-critical code |
| MCP SDK | `@modelcontextprotocol/sdk` | Official SDK; supports stdio and HTTP/SSE transports |
| Database | `better-sqlite3` | Synchronous, embedded, no server required, fast |
| Encryption | Node.js `crypto` (built-in) | AES-256-GCM via native crypto — no third-party dep for core crypto |
| Key derivation | `node:crypto` `scrypt` or `argon2` | Argon2id preferred; fall back to scrypt if native binding fails |
| CLI framework | `commander` + `inquirer` | Battle-tested, good interactive prompt support |
| CLI output | `cli-table3` + `chalk` | Tables and colored output |
| HTTP listener | `express` (minimal) | For Slack callback endpoint |
| Slack | Slack Webhooks (Phase 1), Socket Mode (Phase 2) | Webhooks simple to start; Socket Mode for when localhost isn't public |
| Monorepo | npm workspaces | Simplest; add Turborepo later if build caching is needed |
| Testing | `vitest` | Fast, TypeScript-native |
| Linting | `eslint` + `prettier` | Standard |

---

## 14. Build Phases & Milestones

### Phase 1 — Working Core (target: 2–3 weeks solo dev)

**Goal:** A real MCP server an agent can connect to, with a working policy engine, encrypted vault, Slack approvals, and CLI for configuration.

| Milestone | Tasks |
|-----------|-------|
| M1: Repo scaffolding | Init monorepo, packages, TypeScript configs, linting |
| M2: Vault | SQLite schema + migrations, AES-256-GCM encrypt/decrypt, CLI vault commands |
| M3: Policy engine | Rule data model, glob matcher, condition evaluator, unit tests |
| M4: MCP server | `request_action` + `poll_approval` tools wired to vault + policy engine |
| M5: Slack HITL | Message builder, webhook sender, local callback listener, timeout handler |
| M6: Agent auth | `agent_id` validation on MCP connection, `agents` table, CLI agent commands |
| M7: Audit log | Append-only log on all decisions, CLI tail/filter commands |
| M8: Integration testing | End-to-end test: agent → MCP → policy → Slack → approval → credential return |

### Phase 2 — Hardening & UX (target: weeks 4–6)

| Milestone | Tasks |
|-----------|-------|
| M9: Scoped token issuer | Short-lived, action-scoped tokens instead of raw credentials |
| M10: Natural language rules | LLM-evaluated conditions via Claude API |
| M11: Slack Socket Mode | Remove need for public localhost URL |
| M12: Local web UI | React + Vite settings dashboard: integrations, policies, audit log viewer |
| M13: Per-agent policies | Different rule sets per agent_id, not just per integration |
| M14: Additional notifiers | Email (nodemailer), SMS (Twilio) as Slack alternatives |
| M15: Windows support | Path handling, packaging |

### Phase 3 — Distribution (target: weeks 7–9)

| Milestone | Tasks |
|-----------|-------|
| M16: npm publish | `agentvault` CLI on npm |
| M17: Plugin/extension packaging | Installable as Claude Code plugin or MCP plugin |
| M18: Example integrations | Pre-built policy templates for GitHub, Google Drive, Stripe, Slack, Gmail |
| M19: Docs site | Getting started guide, policy reference, security model |

---

## 15. Open Questions

| # | Question | Impact | Suggested Answer |
|---|----------|--------|-----------------|
| 1 | How does the agent authenticate to AgentVault itself? `agent_id` is a UUID — should there be a shared secret too? | High | Yes: issue a `agent_id` + `agent_secret` pair on registration. Secret validated on MCP connect. |
| 2 | What happens when OAuth tokens expire mid-session? | Medium | Vault module detects 401 responses and triggers a re-auth flow with user notification |
| 3 | Should the vault passphrase be required on every server start, or cached in macOS Keychain? | Medium | Support both: `--keychain` flag stores derived key in system keychain for daemon mode |
| 4 | How do agents know *which actions* to call — do we need a per-integration action schema registry? | High | Yes, Phase 2: an `integration_spec.json` per integration defines valid action names and resource formats |
| 5 | Should scoped tokens be real API tokens or does AgentVault proxy the API call on the agent's behalf? | High | Proxy model is safer (agent never sees real credential) but adds latency. Recommend proxy for Phase 2; return raw token for Phase 1 for simplicity. |
| 6 | Multi-user: what if a team wants to share one AgentVault with multiple human approvers? | Low (Phase 3) | Route approvals to a Slack channel instead of DM; any team member can approve |
| 7 | How do we handle integrations that use OAuth (requiring browser redirect) vs simple API keys? | Medium | CLI opens browser for OAuth flow, captures token, stores in vault. Phase 2. |

---

*End of document. Take this to a Claude Code session and begin with M1 (repo scaffolding). Recommended first command: `mkdir agentvault && cd agentvault && npm init -y && npm init -w packages/vault -w packages/policy-engine -w packages/mcp-server -w packages/notifier -w packages/cli`*

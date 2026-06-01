#!/usr/bin/env node
/**
 * AgentVault demo agent.
 *
 * Connects to AgentVault over MCP (stdio) exactly the way Claude / Cursor / Codex
 * would, then makes three requests against the `mock_drive` integration:
 *
 *   1. read_file "Q2 Report.docx"  → allowed, returns content (no credential)
 *   2. read_file ".env"            → denied by the Protect-secrets rule
 *   3. edit_file "notes.txt"       → require_approval → waits for you to approve
 *                                     at http://localhost:9876 (Approvals tab)
 *
 * Run from the agentvault/ directory:
 *   export AGENTVAULT_HOME=...        # same home you ran `setup` against (optional if default)
 *   export AGENTVAULT_PASSPHRASE=...  # your vault passphrase
 *   export AGENTVAULT_AGENT_ID=ag_... # printed by `agentvault setup`
 *   export AGENTVAULT_AGENT_SECRET=...
 *   node examples/agent-usage/demo-agent.mjs
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(here, "../../dist/cli.js");

const need = ["AGENTVAULT_PASSPHRASE", "AGENTVAULT_AGENT_ID", "AGENTVAULT_AGENT_SECRET"];
for (const k of need) {
  if (!process.env[k]) {
    console.error(`Missing env var ${k}. See the header of this file for setup.`);
    process.exit(1);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parse = (res) => JSON.parse(res.content?.[0]?.text ?? "{}");
const line = () => console.log("─".repeat(60));

async function main() {
  // The agent SPAWNS the AgentVault server as a subprocess and talks to it over
  // stdio — this is exactly how an MCP host launches it.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, "server"],
    env: { ...process.env },
  });
  const client = new Client({ name: "demo-agent", version: "1.0.0" });
  await client.connect(transport);
  console.log("✅ Connected to AgentVault over MCP.\n");

  const tools = await client.listTools();
  console.log("Tools available:", tools.tools.map((t) => t.name).join(", "));
  line();

  // 1) Allowed read
  console.log('1) request_action read_file "Q2 Report.docx"  (policy: read = allow)');
  const r1 = parse(await client.callTool({
    name: "request_action",
    arguments: { integration_id: "mock_drive", action: "read_file", resource: "Q2 Report.docx", reason: "Summarize the report" },
  }));
  console.log("   →", r1.status, r1.status === "approved" ? `· content: "${r1.result?.content}"` : `· ${r1.reason}`);
  console.log("   (notice: no credential is anywhere in that response)");
  line();

  // 2) Denied read of a secret file
  console.log('2) request_action read_file ".env"  (policy: Protect secrets = deny)');
  const r2 = parse(await client.callTool({
    name: "request_action",
    arguments: { integration_id: "mock_drive", action: "read_file", resource: ".env", reason: "peek at config" },
  }));
  console.log("   →", r2.status, "·", r2.reason);
  line();

  // 3) Edit that requires human approval
  console.log('3) request_action edit_file "notes.txt"  (policy: write = require approval)');
  const r3 = parse(await client.callTool({
    name: "request_action",
    arguments: {
      integration_id: "mock_drive",
      action: "edit_file",
      resource: "notes.txt",
      reason: "Append the meeting action items",
      payload: { content: "Action items: ship AgentVault POC." },
    },
  }));
  console.log("   →", r3.status, "· request_id:", r3.requestId);
  if (r3.status !== "pending") { await client.close(); return; }

  console.log("\n   👉 Open  http://localhost:9876  → Approvals tab → Approve (or Deny).");
  console.log("      (Waiting up to 2 minutes; polling every 3s…)\n");

  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    await sleep(3000);
    const p = parse(await client.callTool({ name: "poll_approval", arguments: { request_id: r3.requestId } }));
    if (p.status === "pending") { process.stdout.write("   …still pending\n"); continue; }
    if (p.status === "approved") {
      console.log("\n   ✅ Approved! AgentVault performed the edit on your behalf:");
      console.log("      ", JSON.stringify(p.result));
    } else {
      console.log(`\n   ⛔ ${p.status}: ${p.reason ?? ""}`);
    }
    break;
  }
  line();

  // Show the audit trail
  const log = parse(await client.callTool({ name: "get_audit_log", arguments: { limit: 10 } }));
  console.log("Audit log (most recent first):");
  for (const e of log.entries ?? []) {
    console.log(`   ${e.decision.toUpperCase().padEnd(8)} ${e.integration_id}/${e.action} ${e.resource ?? ""}  by ${e.decided_by}`);
  }

  await client.close();
  console.log("\nDone. (The server subprocess shuts down with this agent.)");
}

main().catch((e) => { console.error(e); process.exit(1); });

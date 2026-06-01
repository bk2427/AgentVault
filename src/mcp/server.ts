import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type Database from "better-sqlite3";
import type { Vault } from "../vault/index.js";
import { requestAction, pollApproval } from "../core/orchestrator.js";
import { queryAudit } from "../audit.js";
import { hashSecret } from "../vault/crypto.js";

/**
 * Authenticate the connecting agent. The agent host (e.g. Claude Desktop) sets
 * AGENTVAULT_AGENT_ID / AGENTVAULT_AGENT_SECRET in the MCP server's environment.
 * We validate the secret against the stored hash. Returns the agent id or throws.
 */
function authenticateAgent(db: Database.Database): string {
  const id = process.env.AGENTVAULT_AGENT_ID;
  const secret = process.env.AGENTVAULT_AGENT_SECRET;
  if (!id || !secret) {
    throw new Error(
      "Set AGENTVAULT_AGENT_ID and AGENTVAULT_AGENT_SECRET in the MCP server environment.",
    );
  }
  const row = db
    .prepare("SELECT secret_hash, revoked FROM agents WHERE id = ?")
    .get(id) as { secret_hash: string; revoked: number } | undefined;
  if (!row || row.revoked) throw new Error("Agent is not registered or has been revoked.");
  if (row.secret_hash !== hashSecret(secret)) throw new Error("Invalid agent secret.");
  db.prepare("UPDATE agents SET last_seen = CURRENT_TIMESTAMP WHERE id = ?").run(id);
  return id;
}

function jsonContent(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

export async function startMcpServer(db: Database.Database, vault: Vault): Promise<void> {
  const agentId = authenticateAgent(db);

  const server = new McpServer({ name: "agentvault", version: "0.1.0-poc" });

  server.tool(
    "request_action",
    "Request permission to perform an action on an external service. AgentVault checks " +
      "policy and either performs the action on your behalf (you never receive credentials), " +
      "denies it, or escalates to a human for approval (poll with poll_approval).",
    {
      integration_id: z.string().describe("Which integration to act on, e.g. 'github_myrepo'."),
      action: z.string().describe("What to do, e.g. 'read_file', 'edit_file', 'push_commit'."),
      resource: z.string().optional().describe("Target resource, e.g. a file path or channel."),
      reason: z.string().optional().describe("Why you need this — shown to the human approver."),
      metadata: z.record(z.unknown()).optional().describe("Structured data for policy conditions."),
      payload: z
        .record(z.unknown())
        .optional()
        .describe("Data needed to perform the action, e.g. { content: '...' } for an edit."),
    },
    async (args) => {
      const res = await requestAction(db, vault, {
        agentId,
        integrationId: args.integration_id,
        action: args.action,
        resource: args.resource,
        reason: args.reason,
        metadata: args.metadata,
        payload: args.payload,
      });
      return jsonContent(res);
    },
  );

  server.tool(
    "poll_approval",
    "Check whether a pending approval request has been resolved by the human. " +
      "On approval the action is executed and the result returned.",
    { request_id: z.string().describe("The request_id from a 'pending' response.") },
    async (args) => {
      const res = await pollApproval(db, vault, args.request_id);
      return jsonContent(res);
    },
  );

  server.tool(
    "list_integrations",
    "List integrations available to this agent. No credentials are ever returned.",
    {},
    async () => {
      const rows = db
        .prepare("SELECT id, name, default_rule FROM integrations ORDER BY id")
        .all();
      return jsonContent({ integrations: rows });
    },
  );

  server.tool(
    "get_audit_log",
    "Retrieve recent audit entries (every decision is logged).",
    {
      limit: z.number().optional(),
      integration_id: z.string().optional(),
      decision: z.string().optional(),
    },
    async (args) => {
      const entries = queryAudit(db, {
        limit: args.limit,
        integrationId: args.integration_id,
        decision: args.decision,
      });
      return jsonContent({ entries });
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[agentvault] MCP server connected (agent: ${agentId})`);
}

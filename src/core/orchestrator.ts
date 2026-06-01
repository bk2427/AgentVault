import type Database from "better-sqlite3";
import type { Vault } from "../vault/index.js";
import { evaluate } from "../policy/engine.js";
import { getExecutor } from "../proxy/index.js";
import type { ExecuteContext, ExecuteResult } from "../proxy/types.js";
import { audit } from "../audit.js";
import {
  createApproval,
  getApproval,
  cacheResult,
  type ApprovalRequest,
} from "../notifier/store.js";
import { notifyApproval } from "../notifier/index.js";

export interface ActionRequest {
  agentId: string;
  integrationId: string;
  action: string;
  resource?: string;
  reason?: string;
  metadata?: Record<string, unknown>;
  payload?: Record<string, unknown>;
}

export type ActionResponse =
  | { status: "approved"; requestId: string; decidedBy: string; result: unknown }
  | { status: "denied"; requestId: string; decidedBy: string; reason: string }
  | { status: "pending"; requestId: string; message: string; expiresAt: string }
  | { status: "timeout"; requestId: string; reason: string }
  | { status: "error"; reason: string };

interface IntegrationRow {
  id: string;
  executor: string;
  config: string | null;
}

function loadIntegration(db: Database.Database, id: string): IntegrationRow | undefined {
  return db
    .prepare("SELECT id, executor, config FROM integrations WHERE id = ?")
    .get(id) as IntegrationRow | undefined;
}

/** Run the proxy executor for an integration. Secrets are fetched here, never returned. */
async function runExecutor(
  db: Database.Database,
  vault: Vault,
  integration: IntegrationRow,
  req: ActionRequest,
): Promise<ExecuteResult> {
  const executor = getExecutor(integration.executor);
  if (!executor) {
    return { ok: false, error: `No executor named "${integration.executor}".` };
  }

  // Hard safety floor — enforced even if policy says allow.
  const veto = executor.guard?.({
    action: req.action,
    resource: req.resource,
    metadata: req.metadata,
  });
  if (veto) return { ok: false, error: veto };

  const ctx: ExecuteContext = {
    integrationId: integration.id,
    action: req.action,
    resource: req.resource,
    metadata: req.metadata,
    payload: req.payload,
    config: integration.config ? (JSON.parse(integration.config) as Record<string, unknown>) : {},
    getSecret: () => vault.reveal(integration.id),
  };
  return executor.execute(ctx);
}

/**
 * Entry point for an agent's request_action call. Evaluates policy and then:
 *  - allow            → execute immediately, return result
 *  - deny             → return denial (nothing executed, no credential touched)
 *  - require_approval → create a pending request for the human; agent polls
 */
export async function requestAction(
  db: Database.Database,
  vault: Vault,
  req: ActionRequest,
): Promise<ActionResponse> {
  const integration = loadIntegration(db, req.integrationId);
  if (!integration) {
    return { status: "error", reason: `Unknown integration "${req.integrationId}".` };
  }

  const verdict = evaluate(db, {
    integrationId: req.integrationId,
    action: req.action,
    resource: req.resource,
    metadata: req.metadata,
  });

  if (verdict.decision === "deny") {
    audit(db, {
      agentId: req.agentId,
      integrationId: req.integrationId,
      action: req.action,
      resource: req.resource,
      metadata: req.metadata,
      decision: "deny",
      decidedBy: "policy",
      note: verdict.reason,
    });
    return {
      status: "denied",
      requestId: verdict.matchedRuleId ?? "policy",
      decidedBy: "policy",
      reason: verdict.reason,
    };
  }

  if (verdict.decision === "require_approval") {
    const requestId = createApproval(db, {
      agentId: req.agentId,
      integrationId: req.integrationId,
      action: req.action,
      resource: req.resource,
      reason: req.reason,
      metadata: req.metadata,
      payload: req.payload,
    });
    const approval = getApproval(db, requestId)!;
    audit(db, {
      agentId: req.agentId,
      integrationId: req.integrationId,
      action: req.action,
      resource: req.resource,
      metadata: req.metadata,
      decision: "deny", // pending is recorded as not-yet-allowed; resolved on poll
      decidedBy: "policy",
      requestId,
      note: "require_approval — escalated to human",
    });
    // Fire the Slack notification (no-op if Slack isn't configured).
    await notifyApproval(approval);
    return {
      status: "pending",
      requestId,
      message:
        "Approval required. A human must approve this at the AgentVault approval page. Poll with poll_approval.",
      expiresAt: approval.expires_at,
    };
  }

  // allow → execute immediately
  const result = await runExecutor(db, vault, integration, req);
  audit(db, {
    agentId: req.agentId,
    integrationId: req.integrationId,
    action: req.action,
    resource: req.resource,
    metadata: req.metadata,
    decision: result.ok ? "allow" : "error",
    decidedBy: "policy",
    note: result.ok ? verdict.reason : result.error,
  });
  if (!result.ok) {
    return { status: "error", reason: result.error ?? "Execution failed." };
  }
  return { status: "approved", requestId: "policy", decidedBy: "policy", result: result.data };
}

/**
 * Entry point for an agent's poll_approval call. If the human approved, the
 * action is executed now (lazily) and the result cached so repeated polls are
 * idempotent.
 */
export async function pollApproval(
  db: Database.Database,
  vault: Vault,
  requestId: string,
): Promise<ActionResponse> {
  const r: ApprovalRequest | undefined = getApproval(db, requestId);
  if (!r) return { status: "error", reason: `Unknown request_id "${requestId}".` };

  if (r.status === "pending") {
    return {
      status: "pending",
      requestId,
      message: "Still awaiting human decision.",
      expiresAt: r.expires_at,
    };
  }

  if (r.status === "denied") {
    return {
      status: "denied",
      requestId,
      decidedBy: r.decided_by ?? "human",
      reason: r.human_note || "Denied by human reviewer.",
    };
  }

  if (r.status === "timeout") {
    return {
      status: "timeout",
      requestId,
      reason: "No response before expiry. Request denied.",
    };
  }

  // approved — execute once, cache result.
  if (r.executed && r.result) {
    return {
      status: "approved",
      requestId,
      decidedBy: r.decided_by ?? "human",
      result: JSON.parse(r.result),
    };
  }

  const integration = loadIntegration(db, r.integration_id);
  if (!integration) return { status: "error", reason: "Integration no longer exists." };

  const result = await runExecutor(db, vault, integration, {
    agentId: r.agent_id,
    integrationId: r.integration_id,
    action: r.action,
    resource: r.resource ?? undefined,
    metadata: r.metadata ? JSON.parse(r.metadata) : undefined,
    payload: r.payload ? JSON.parse(r.payload) : undefined,
  });

  cacheResult(db, requestId, result.ok ? result.data : { error: result.error });
  audit(db, {
    agentId: r.agent_id,
    integrationId: r.integration_id,
    action: r.action,
    resource: r.resource ?? undefined,
    decision: result.ok ? "approved" : "error",
    decidedBy: r.decided_by ?? "human",
    requestId,
    note: result.ok ? "executed after approval" : result.error,
  });

  if (!result.ok) return { status: "error", reason: result.error ?? "Execution failed." };
  return {
    status: "approved",
    requestId,
    decidedBy: r.decided_by ?? "human",
    result: result.data,
  };
}

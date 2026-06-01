import type Database from "better-sqlite3";
import crypto from "node:crypto";
import { DEFAULT_APPROVAL_TIMEOUT_MS } from "../config.js";

export type ApprovalStatus = "pending" | "approved" | "denied" | "timeout";

export interface ApprovalRequest {
  id: string;
  agent_id: string;
  integration_id: string;
  action: string;
  resource: string | null;
  reason: string | null;
  metadata: string | null;
  payload: string | null;
  status: ApprovalStatus;
  decided_by: string | null;
  decided_at: string | null;
  human_note: string | null;
  result: string | null;
  executed: number;
  expires_at: string;
  created_at: string;
}

export interface CreateApprovalInput {
  agentId: string;
  integrationId: string;
  action: string;
  resource?: string;
  reason?: string;
  metadata?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  timeoutMs?: number;
}

export function createApproval(db: Database.Database, input: CreateApprovalInput): string {
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + (input.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS));
  db.prepare(
    `INSERT INTO approval_requests
       (id, agent_id, integration_id, action, resource, reason, metadata, payload, status, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(
    id,
    input.agentId,
    input.integrationId,
    input.action,
    input.resource ?? null,
    input.reason ?? null,
    input.metadata ? JSON.stringify(input.metadata) : null,
    input.payload ? JSON.stringify(input.payload) : null,
    expiresAt.toISOString(),
  );
  return id;
}

export function getApproval(db: Database.Database, id: string): ApprovalRequest | undefined {
  return db.prepare("SELECT * FROM approval_requests WHERE id = ?").get(id) as
    | ApprovalRequest
    | undefined;
}

export function listPending(db: Database.Database): ApprovalRequest[] {
  expireStale(db);
  return db
    .prepare("SELECT * FROM approval_requests WHERE status = 'pending' ORDER BY created_at ASC")
    .all() as ApprovalRequest[];
}

/** Resolve a request as approved/denied by a human. No-op if already resolved. */
export function resolveApproval(
  db: Database.Database,
  id: string,
  status: "approved" | "denied",
  decidedBy: string,
  note?: string,
): boolean {
  const result = db
    .prepare(
      `UPDATE approval_requests
         SET status = ?, decided_by = ?, decided_at = CURRENT_TIMESTAMP, human_note = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .run(status, decidedBy, note ?? null, id);
  return result.changes > 0;
}

/**
 * Flip any pending request past its expiry to `timeout`. Security guarantee:
 * timeout always resolves as denied, never approved.
 */
export function expireStale(db: Database.Database): void {
  db.prepare(
    `UPDATE approval_requests
       SET status = 'timeout', decided_by = 'system', decided_at = CURRENT_TIMESTAMP
     WHERE status = 'pending' AND expires_at < ?`,
  ).run(new Date().toISOString());
}

export function cacheResult(
  db: Database.Database,
  id: string,
  result: unknown,
): void {
  db.prepare("UPDATE approval_requests SET result = ?, executed = 1 WHERE id = ?").run(
    JSON.stringify(result),
    id,
  );
}

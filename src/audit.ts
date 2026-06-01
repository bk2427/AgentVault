import type Database from "better-sqlite3";

export interface AuditEntry {
  agentId: string;
  integrationId: string;
  action: string;
  resource?: string;
  metadata?: Record<string, unknown>;
  decision: "allow" | "deny" | "approved" | "timeout" | "error";
  decidedBy: string; // policy | human:<id> | system
  requestId?: string;
  note?: string;
}

/** Append an immutable entry to the audit log. The app layer never deletes. */
export function audit(db: Database.Database, entry: AuditEntry): void {
  db.prepare(
    `INSERT INTO audit_log
       (agent_id, integration_id, action, resource, metadata, decision, decided_by, request_id, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.agentId,
    entry.integrationId,
    entry.action,
    entry.resource ?? null,
    entry.metadata ? JSON.stringify(entry.metadata) : null,
    entry.decision,
    entry.decidedBy,
    entry.requestId ?? null,
    entry.note ?? null,
  );
}

export interface AuditQuery {
  limit?: number;
  integrationId?: string;
  decision?: string;
}

export function queryAudit(db: Database.Database, q: AuditQuery = {}): unknown[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (q.integrationId) {
    clauses.push("integration_id = ?");
    params.push(q.integrationId);
  }
  if (q.decision) {
    clauses.push("decision = ?");
    params.push(q.decision);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  params.push(q.limit ?? 50);
  return db
    .prepare(`SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT ?`)
    .all(...params);
}

import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import type { Vault, CredentialType } from "../vault/index.js";
import { APPROVAL_PORT } from "../config.js";
import { listPending, getApproval, resolveApproval } from "../notifier/store.js";
import { audit, queryAudit } from "../audit.js";
import {
  compilePermissions,
  getPermissions,
  DEFAULT_PERMISSIONS,
  type Permissions,
} from "../policy/compile.js";
import { initNotifier } from "../notifier/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML = path.join(__dirname, "public", "index.html");

interface IntegrationBody {
  id: string;
  name: string;
  executor: string;
  config?: Record<string, unknown>;
  login?: string;
  secret?: string;
  permissions?: Permissions;
}

/**
 * Local web server: the Keeper-style vault UI plus the human-in-the-loop
 * approvals and audit views. Runs alongside the MCP server (same process) so
 * editing a permission immediately affects what connected agents may do.
 */
export function startWebServer(db: Database.Database, vault: Vault, port = APPROVAL_PORT) {
  initNotifier(db); // wires up Slack if configured; no-op otherwise

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  app.get("/", (_req, res) => res.sendFile(INDEX_HTML));

  // ── Integrations ──────────────────────────────────────────────────────────
  app.get("/api/integrations", (_req, res) => {
    const rows = db
      .prepare(
        `SELECT i.id, i.name, i.executor, i.login, i.permissions, i.default_rule,
                (SELECT 1 FROM credentials c WHERE c.integration_id = i.id) AS has_cred
         FROM integrations i ORDER BY i.name`,
      )
      .all() as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        executor: r.executor,
        login: r.login ?? "",
        hasCredential: !!r.has_cred,
        permissions: r.permissions
          ? { ...DEFAULT_PERMISSIONS, ...(JSON.parse(r.permissions as string) as Permissions) }
          : { ...DEFAULT_PERMISSIONS },
      })),
    );
  });

  app.get("/api/integrations/:id", (req, res) => {
    const r = db
      .prepare("SELECT id, name, executor, config, login FROM integrations WHERE id = ?")
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!r) return res.status(404).json({ error: "not found" });
    res.json({
      id: r.id,
      name: r.name,
      executor: r.executor,
      config: r.config ? JSON.parse(r.config as string) : {},
      login: r.login ?? "",
      hasCredential: vault.hasCredential(req.params.id),
      permissions: getPermissions(db, req.params.id),
    });
  });

  app.post("/api/integrations", (req, res) => {
    const body = req.body as IntegrationBody;
    if (!body.id || !body.name || !body.executor) {
      return res.status(400).json({ error: "id, name and executor are required" });
    }
    const id = String(body.id).trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
    const config = JSON.stringify(body.config ?? {});
    const login = body.login ?? "";

    db.prepare(
      `INSERT INTO integrations (id, name, executor, config, login)
         VALUES (?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, executor=excluded.executor,
         config=excluded.config, login=excluded.login, updated_at=CURRENT_TIMESTAMP`,
    ).run(id, body.name, body.executor, config, login);

    compilePermissions(db, id, body.permissions ?? { ...DEFAULT_PERMISSIONS });

    // Credential: store a new secret if provided; otherwise keep the existing
    // one but refresh the stored login.
    const credType: CredentialType = body.executor === "github" ? "api_key" : "custom";
    if (body.secret && body.secret.length > 0) {
      vault.addCredential({ integrationId: id, credType, value: { login, secret: body.secret } });
    } else if (vault.hasCredential(id)) {
      const old = vault.reveal(id) ?? {};
      vault.addCredential({
        integrationId: id,
        credType,
        value: { login, secret: old.secret ?? old.token ?? "" },
      });
    }

    res.json({ ok: true, id });
  });

  app.post("/api/integrations/:id/reveal", (req, res) => {
    const secret = vault.reveal(req.params.id);
    if (!secret) return res.status(404).json({ error: "no credential" });
    res.json({ login: secret.login ?? "", secret: secret.secret ?? secret.token ?? "" });
  });

  app.delete("/api/integrations/:id", (req, res) => {
    db.prepare("DELETE FROM integrations WHERE id = ?").run(req.params.id);
    res.json({ ok: true });
  });

  // ── Approvals ─────────────────────────────────────────────────────────────
  app.get("/api/pending", (_req, res) => res.json(listPending(db)));

  app.post("/api/decide", (req, res) => {
    const { id, decision, note } = req.body as { id?: string; decision?: string; note?: string };
    if (!id || (decision !== "approve" && decision !== "deny")) {
      return res.status(400).json({ error: "bad request" });
    }
    const request = getApproval(db, id);
    if (!request) return res.status(404).json({ error: "no such request" });
    const status = decision === "approve" ? "approved" : "denied";
    if (resolveApproval(db, id, status, "human:local-user", note)) {
      audit(db, {
        agentId: request.agent_id,
        integrationId: request.integration_id,
        action: request.action,
        resource: request.resource ?? undefined,
        decision: status === "approved" ? "approved" : "deny",
        decidedBy: "human:local-user",
        requestId: id,
        note,
      });
    }
    res.json({ ok: true });
  });

  // ── Audit ─────────────────────────────────────────────────────────────────
  app.get("/api/audit", (req, res) => {
    res.json(queryAudit(db, { limit: Number(req.query.limit ?? 50) }));
  });

  const server = app.listen(port, () => {
    console.error(`[agentvault] vault UI → http://localhost:${port}`);
  });
  return server;
}

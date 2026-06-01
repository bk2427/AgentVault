import type Database from "better-sqlite3";
import { randomId } from "../vault/crypto.js";

/**
 * High-level permission settings as edited in the vault UI. These are the
 * single source of truth the UI reads/writes; on save they are compiled into
 * the low-level policy_rules the engine evaluates.
 */
export interface Permissions {
  read: "allow" | "deny";
  write: "allow" | "require_approval" | "deny";
  /** Always block secret-bearing files (.env, keys) regardless of read/write. */
  protectSecrets: boolean;
  /**
   * Advanced custom rules. If the text begins with "[" it is parsed as a JSON
   * array of rule objects and ENFORCED. Otherwise it is treated as a
   * natural-language note (stored, shown in the UI, but not yet enforced —
   * see PRD Phase 2 for LLM-evaluated NL rules).
   */
  advanced?: string;
}

export const DEFAULT_PERMISSIONS: Permissions = {
  read: "allow",
  write: "require_approval",
  protectSecrets: true,
  advanced: "",
};

// Action-name globs we treat as "reads" vs "writes". Executors use these verbs.
const READ_ACTIONS = ["read_*", "get_*", "list_*", "view_*"];
const WRITE_ACTIONS = [
  "edit_*",
  "write_*",
  "update_*",
  "create_*",
  "push_*",
  "delete_*",
  "post_*",
  "send_*",
  "merge_*",
  "issue_*",
];
const SECRET_RESOURCES = [".env*", "*.env", "*.pem", "*.key", "id_rsa*", "*credentials*"];

interface AdvancedRule {
  action_pattern: string;
  resource_pattern?: string;
  condition_expr?: unknown;
  decision: "allow" | "deny" | "require_approval";
  description?: string;
}

export function parseAdvancedRules(advanced: string | undefined): AdvancedRule[] {
  const text = (advanced ?? "").trim();
  if (!text.startsWith("[")) return [];
  try {
    const parsed = JSON.parse(text) as AdvancedRule[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** True when advanced text is prose (kept as a note) rather than enforceable JSON. */
export function advancedIsNote(advanced: string | undefined): boolean {
  const text = (advanced ?? "").trim();
  return text.length > 0 && !text.startsWith("[");
}

/**
 * Replace an integration's managed policy rules from high-level permissions.
 * Priority bands (lower = evaluated first):
 *   1–9    protect-secrets (hard blocks)
 *   10–29  advanced custom rules (override the simple toggles)
 *   40–49  read
 *   50–69  write
 * Default rule is always deny.
 */
export function compilePermissions(
  db: Database.Database,
  integrationId: string,
  perms: Permissions,
): void {
  const tx = db.transaction(() => {
    db.prepare("UPDATE integrations SET default_rule = 'deny', permissions = ? WHERE id = ?").run(
      JSON.stringify(perms),
      integrationId,
    );
    db.prepare("DELETE FROM policy_rules WHERE integration_id = ?").run(integrationId);

    const insert = db.prepare(
      `INSERT INTO policy_rules
         (id, integration_id, priority, action_pattern, resource_pattern, condition_expr, decision, description)
       VALUES (?,?,?,?,?,?,?,?)`,
    );
    const add = (
      priority: number,
      action: string,
      decision: string,
      resource: string | null,
      condition: unknown,
      description: string,
    ) =>
      insert.run(
        randomId("rule"),
        integrationId,
        priority,
        action,
        resource,
        condition ? JSON.stringify(condition) : null,
        decision,
        description,
      );

    if (perms.protectSecrets) {
      let p = 1;
      for (const res of SECRET_RESOURCES) {
        add(p++, "*", "deny", res, null, "Protect secrets: never touch secret-bearing files");
      }
    }

    let p = 10;
    for (const r of parseAdvancedRules(perms.advanced)) {
      add(
        p++,
        r.action_pattern,
        r.decision,
        r.resource_pattern ?? null,
        r.condition_expr ?? null,
        r.description ?? "Advanced custom rule",
      );
    }

    let rp = 40;
    for (const a of READ_ACTIONS) {
      add(rp++, a, perms.read, null, null, `Read access: ${perms.read}`);
    }

    let wp = 50;
    for (const a of WRITE_ACTIONS) {
      add(wp++, a, perms.write, null, null, `Write access: ${perms.write}`);
    }
  });
  tx();
}

/** Read back the stored high-level permissions for an integration. */
export function getPermissions(db: Database.Database, integrationId: string): Permissions {
  const row = db
    .prepare("SELECT permissions FROM integrations WHERE id = ?")
    .get(integrationId) as { permissions: string | null } | undefined;
  if (!row?.permissions) return { ...DEFAULT_PERMISSIONS };
  try {
    return { ...DEFAULT_PERMISSIONS, ...(JSON.parse(row.permissions) as Permissions) };
  } catch {
    return { ...DEFAULT_PERMISSIONS };
  }
}

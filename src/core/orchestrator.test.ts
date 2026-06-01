import { describe, it, expect, beforeEach } from "vitest";
import type Database from "better-sqlite3";
import { getMemoryDb } from "../db/index.js";
import { Vault } from "../vault/index.js";
import { deriveKey, generateSalt } from "../vault/crypto.js";
import { requestAction, pollApproval } from "./orchestrator.js";
import { resolveApproval, getApproval } from "../notifier/store.js";

function setup(): { db: Database.Database; vault: Vault } {
  const db = getMemoryDb();
  const key = deriveKey("test-pass", generateSalt());
  const vault = Vault._forTest(db, key);

  db.prepare("INSERT INTO integrations (id, name, executor, config, default_rule) VALUES (?,?,?,?,?)").run(
    "mock_drive",
    "Mock Drive",
    "mock",
    "{}",
    "deny",
  );
  vault.addCredential({ integrationId: "mock_drive", credType: "custom", value: { token: "t" } });

  const ins = db.prepare(
    `INSERT INTO policy_rules (id, integration_id, priority, action_pattern, resource_pattern, condition_expr, decision, description)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  ins.run("1", "mock_drive", 1, "*", ".env*", null, "deny", "no env");
  ins.run("2", "mock_drive", 2, "read_file", null, null, "allow", "read ok");
  ins.run("3", "mock_drive", 3, "edit_file", null, null, "require_approval", "edit needs approval");
  ins.run("4", "mock_drive", 4, "delete_file", null, null, "deny", "no delete");

  db.prepare("INSERT INTO agents (id, secret_hash, name) VALUES (?,?,?)").run("ag_test", "x", "test");
  return { db, vault };
}

const base = { agentId: "ag_test", integrationId: "mock_drive" };

describe("orchestrator (proxy model)", () => {
  let db: Database.Database;
  let vault: Vault;
  beforeEach(() => {
    ({ db, vault } = setup());
  });

  it("allows and executes a read, returning content but never the credential", async () => {
    const res = await requestAction(db, vault, { ...base, action: "read_file", resource: "Q2 Report.docx" });
    expect(res.status).toBe("approved");
    if (res.status === "approved") {
      expect(JSON.stringify(res.result)).toContain("Revenue");
      expect(JSON.stringify(res)).not.toContain("\"token\"");
    }
  });

  it("denies reading .env via policy", async () => {
    const res = await requestAction(db, vault, { ...base, action: "read_file", resource: ".env" });
    expect(res.status).toBe("denied");
  });

  it("escalates an edit, then executes after human approval", async () => {
    const res = await requestAction(db, vault, {
      ...base,
      action: "edit_file",
      resource: "notes.txt",
      reason: "update notes",
      payload: { content: "new content" },
    });
    expect(res.status).toBe("pending");
    if (res.status !== "pending") return;

    // Before approval: still pending.
    expect((await pollApproval(db, vault, res.requestId)).status).toBe("pending");

    // Human approves.
    resolveApproval(db, res.requestId, "approved", "human:tester");
    const after = await pollApproval(db, vault, res.requestId);
    expect(after.status).toBe("approved");
    if (after.status === "approved") {
      expect(JSON.stringify(after.result)).toContain("updated");
    }
    // Result is cached / idempotent on repeated poll.
    expect((await pollApproval(db, vault, res.requestId)).status).toBe("approved");
    expect(getApproval(db, res.requestId)?.executed).toBe(1);
  });

  it("returns denied when the human rejects", async () => {
    const res = await requestAction(db, vault, { ...base, action: "edit_file", resource: "notes.txt", payload: { content: "x" } });
    if (res.status !== "pending") throw new Error("expected pending");
    resolveApproval(db, res.requestId, "denied", "human:tester", "not now");
    expect((await pollApproval(db, vault, res.requestId)).status).toBe("denied");
  });

  it("denies a delete via policy", async () => {
    const res = await requestAction(db, vault, { ...base, action: "delete_file", resource: "notes.txt" });
    expect(res.status).toBe("denied");
  });

  it("writes an audit entry for every decision", async () => {
    await requestAction(db, vault, { ...base, action: "read_file", resource: "notes.txt" });
    await requestAction(db, vault, { ...base, action: "delete_file", resource: "notes.txt" });
    const count = (db.prepare("SELECT COUNT(*) c FROM audit_log").get() as { c: number }).c;
    expect(count).toBeGreaterThanOrEqual(2);
  });
});

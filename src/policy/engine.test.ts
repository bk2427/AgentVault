import { describe, it, expect, beforeEach } from "vitest";
import type Database from "better-sqlite3";
import { getMemoryDb } from "../db/index.js";
import { evaluate } from "./engine.js";
import { globMatch } from "./matcher.js";
import { evaluateCondition } from "./conditions.js";

function addIntegration(db: Database.Database, id: string, def = "deny") {
  db.prepare("INSERT INTO integrations (id, name, executor, default_rule) VALUES (?,?,?,?)").run(
    id,
    id,
    "mock",
    def,
  );
}

function addRule(
  db: Database.Database,
  integration: string,
  priority: number,
  action: string,
  decision: string,
  resource: string | null = null,
  condition: unknown = null,
) {
  db.prepare(
    `INSERT INTO policy_rules (id, integration_id, priority, action_pattern, resource_pattern, condition_expr, decision)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(`r${priority}`, integration, priority, action, resource, condition ? JSON.stringify(condition) : null, decision);
}

describe("globMatch", () => {
  it("matches wildcards and anchors", () => {
    expect(globMatch("edit_*", "edit_file")).toBe(true);
    expect(globMatch(".env*", ".env.local")).toBe(true);
    expect(globMatch("*.env", "prod.env")).toBe(true);
    expect(globMatch("read_file", "read_file")).toBe(true);
    expect(globMatch("read_file", "read_files")).toBe(false);
  });
});

describe("evaluateCondition", () => {
  it("handles numeric and set ops", () => {
    expect(evaluateCondition({ field: "amount", op: "lt", value: 50 }, { amount: 30 })).toBe(true);
    expect(evaluateCondition({ field: "amount", op: "between", value: [50, 500] }, { amount: 75 })).toBe(true);
    expect(evaluateCondition({ field: "amount", op: "between", value: [50, 500] }, { amount: 9 })).toBe(false);
    expect(evaluateCondition({ field: "ch", op: "in", value: ["#a"] }, { ch: "#a" })).toBe(true);
  });
});

describe("policy engine", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = getMemoryDb();
  });

  it("returns default rule when nothing matches", () => {
    addIntegration(db, "x", "deny");
    expect(evaluate(db, { integrationId: "x", action: "anything" }).decision).toBe("deny");
  });

  it("first matching rule wins by priority", () => {
    addIntegration(db, "gh", "deny");
    addRule(db, "gh", 1, "*", "deny", ".env*");
    addRule(db, "gh", 2, "read_file", "allow");
    // .env caught by priority 1 even though read_file would allow
    expect(evaluate(db, { integrationId: "gh", action: "read_file", resource: ".env" }).decision).toBe("deny");
    // ordinary file falls through to allow
    expect(evaluate(db, { integrationId: "gh", action: "read_file", resource: "src/a.ts" }).decision).toBe("allow");
  });

  it("applies conditions on metadata", () => {
    addIntegration(db, "stripe", "deny");
    addRule(db, "stripe", 1, "issue_refund", "allow", null, { field: "amount", op: "lt", value: 50 });
    addRule(db, "stripe", 2, "issue_refund", "require_approval");
    expect(
      evaluate(db, { integrationId: "stripe", action: "issue_refund", metadata: { amount: 20 } }).decision,
    ).toBe("allow");
    expect(
      evaluate(db, { integrationId: "stripe", action: "issue_refund", metadata: { amount: 200 } }).decision,
    ).toBe("require_approval");
  });

  it("denies unknown integrations", () => {
    expect(evaluate(db, { integrationId: "ghost", action: "x" }).decision).toBe("deny");
  });
});

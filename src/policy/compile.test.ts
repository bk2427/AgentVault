import { describe, it, expect, beforeEach } from "vitest";
import type Database from "better-sqlite3";
import { getMemoryDb } from "../db/index.js";
import { compilePermissions, getPermissions } from "./compile.js";
import { evaluate } from "./engine.js";

function mk(db: Database.Database) {
  db.prepare("INSERT INTO integrations (id, name, executor, default_rule) VALUES ('x','X','mock','deny')").run();
}

describe("permission compiler → policy engine", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = getMemoryDb();
    mk(db);
  });

  it("read=allow, write=require_approval compiles to enforced decisions", () => {
    compilePermissions(db, "x", { read: "allow", write: "require_approval", protectSecrets: true, advanced: "" });
    expect(evaluate(db, { integrationId: "x", action: "read_file", resource: "a.txt" }).decision).toBe("allow");
    expect(evaluate(db, { integrationId: "x", action: "edit_file", resource: "a.txt" }).decision).toBe("require_approval");
    expect(evaluate(db, { integrationId: "x", action: "delete_file", resource: "a.txt" }).decision).toBe("require_approval");
  });

  it("protectSecrets blocks .env regardless of read setting", () => {
    compilePermissions(db, "x", { read: "allow", write: "allow", protectSecrets: true, advanced: "" });
    expect(evaluate(db, { integrationId: "x", action: "read_file", resource: ".env" }).decision).toBe("deny");
    expect(evaluate(db, { integrationId: "x", action: "read_file", resource: "config.key" }).decision).toBe("deny");
  });

  it("write=deny blocks edits", () => {
    compilePermissions(db, "x", { read: "allow", write: "deny", protectSecrets: false, advanced: "" });
    expect(evaluate(db, { integrationId: "x", action: "edit_file", resource: "a.txt" }).decision).toBe("deny");
  });

  it("advanced JSON rules override the simple toggles", () => {
    const advanced = JSON.stringify([
      { action_pattern: "merge_*", decision: "deny", description: "no merges" },
    ]);
    compilePermissions(db, "x", { read: "allow", write: "allow", protectSecrets: false, advanced });
    expect(evaluate(db, { integrationId: "x", action: "merge_pr", resource: "p" }).decision).toBe("deny");
    // round-trips back out for the UI
    expect(getPermissions(db, "x").advanced).toContain("merge_*");
  });

  it("prose advanced text is stored but not compiled into rules", () => {
    compilePermissions(db, "x", {
      read: "allow",
      write: "deny",
      protectSecrets: false,
      advanced: "Please only allow edits during business hours",
    });
    // No crash; prose doesn't create a matching rule, write stays denied.
    expect(evaluate(db, { integrationId: "x", action: "edit_file" }).decision).toBe("deny");
    expect(getPermissions(db, "x").advanced).toContain("business hours");
  });
});

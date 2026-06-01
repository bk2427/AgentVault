import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DB_PATH, ensureHome } from "../config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let db: Database.Database | null = null;

/** Open (and lazily migrate) the SQLite database. */
export function getDb(dbPath: string = DB_PATH): Database.Database {
  if (db) return db;
  ensureHome();
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  // Lock down file permissions — vault DB holds encrypted secrets.
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch {
    /* best effort */
  }

  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  db.exec(schema);
  ensureColumns(db);
  return db;
}

/** Lightweight forward migrations: add columns to pre-existing databases. */
function ensureColumns(database: Database.Database): void {
  const cols = (database.prepare("PRAGMA table_info(integrations)").all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
  if (!cols.includes("login")) database.exec("ALTER TABLE integrations ADD COLUMN login TEXT");
  if (!cols.includes("permissions"))
    database.exec("ALTER TABLE integrations ADD COLUMN permissions TEXT");
}

/** Test helper: open an in-memory database with the schema applied. */
export function getMemoryDb(): Database.Database {
  const mem = new Database(":memory:");
  mem.pragma("foreign_keys = ON");
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  mem.exec(schema);
  return mem;
}

export function closeDb(): void {
  db?.close();
  db = null;
}

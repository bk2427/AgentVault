import type Database from "better-sqlite3";
import { deriveKey, seal, open, randomId, type Sealed } from "./crypto.js";
import { loadConfig } from "../config.js";

export type CredentialType =
  | "api_key"
  | "oauth_token"
  | "bearer_token"
  | "username_password"
  | "custom";

export interface CredentialInput {
  integrationId: string;
  credType: CredentialType;
  /** The secret material as a JSON-serializable object, e.g. { token: "ghp_..." }. */
  value: Record<string, unknown>;
}

/**
 * The Vault holds encrypted credentials. The decrypted master key lives only in
 * memory for the lifetime of a Vault instance. Nothing returns a raw secret to
 * the outside world except {@link reveal}, which is intended for the proxy
 * executor alone — agents never call it.
 */
export class Vault {
  private constructor(
    private readonly db: Database.Database,
    private readonly key: Buffer,
  ) {}

  /** Test-only: construct a vault directly from a raw key (bypasses on-disk config). */
  static _forTest(db: Database.Database, key: Buffer): Vault {
    return new Vault(db, key);
  }

  /** Unlock the vault by deriving the master key from the passphrase + stored salt. */
  static unlock(db: Database.Database, passphrase: string): Vault {
    const config = loadConfig();
    if (!config) {
      throw new Error("AgentVault is not initialized. Run `agentvault init` first.");
    }
    const salt = Buffer.from(config.kdfSalt, "hex");
    const key = deriveKey(passphrase, salt);
    const vault = new Vault(db, key);
    // Verify the passphrase against any existing credential (fail fast on wrong passphrase).
    vault.verifyKey();
    return vault;
  }

  private verifyKey(): void {
    const row = this.db
      .prepare("SELECT encrypted_value, iv, auth_tag FROM credentials LIMIT 1")
      .get() as { encrypted_value: Buffer; iv: Buffer; auth_tag: Buffer } | undefined;
    if (!row) return; // no credentials yet — nothing to verify against
    try {
      open(this.key, {
        ciphertext: row.encrypted_value,
        iv: row.iv,
        authTag: row.auth_tag,
      });
    } catch {
      throw new Error("Incorrect vault passphrase (failed to decrypt existing credential).");
    }
  }

  /** Store a credential for an integration, encrypted at rest. Replaces any existing one. */
  addCredential(input: CredentialInput): string {
    const sealed: Sealed = seal(this.key, JSON.stringify(input.value));
    const id = randomId("cred");
    // One credential per integration in the POC: clear then insert.
    this.db.prepare("DELETE FROM credentials WHERE integration_id = ?").run(input.integrationId);
    this.db
      .prepare(
        `INSERT INTO credentials (id, integration_id, cred_type, encrypted_value, iv, auth_tag)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.integrationId, input.credType, sealed.ciphertext, sealed.iv, sealed.authTag);
    return id;
  }

  /**
   * Decrypt and return the raw secret for an integration. INTERNAL USE ONLY —
   * called by the proxy executor at the moment it makes an API call. The result
   * must never be returned to an agent.
   */
  reveal(integrationId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare(
        "SELECT encrypted_value, iv, auth_tag FROM credentials WHERE integration_id = ?",
      )
      .get(integrationId) as
      | { encrypted_value: Buffer; iv: Buffer; auth_tag: Buffer }
      | undefined;
    if (!row) return null;
    const json = open(this.key, {
      ciphertext: row.encrypted_value,
      iv: row.iv,
      authTag: row.auth_tag,
    });
    this.db
      .prepare("UPDATE credentials SET last_used_at = CURRENT_TIMESTAMP WHERE integration_id = ?")
      .run(integrationId);
    return JSON.parse(json) as Record<string, unknown>;
  }

  hasCredential(integrationId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM credentials WHERE integration_id = ?")
      .get(integrationId);
    return !!row;
  }
}

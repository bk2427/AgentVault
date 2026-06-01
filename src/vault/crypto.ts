import crypto from "node:crypto";

/**
 * Crypto primitives for the vault.
 *
 * - Master key is derived from the user passphrase with scrypt (memory-hard KDF).
 *   The passphrase and derived key are never written to disk; only the salt is.
 * - Secrets are sealed with AES-256-GCM, which provides confidentiality and
 *   integrity (the auth tag detects tampering of the encrypted DB).
 */

const KEY_LEN = 32; // AES-256
const IV_LEN = 12; // GCM nonce
const SCRYPT_PARAMS = { N: 1 << 15, r: 8, p: 1 }; // ~32MB work factor

export function generateSalt(): Buffer {
  return crypto.randomBytes(16);
}

/** Derive a 32-byte master key from the passphrase + salt. */
export function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, KEY_LEN, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: 64 * 1024 * 1024,
  });
}

export interface Sealed {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
}

/** Encrypt a UTF-8 plaintext (typically JSON) under the master key. */
export function seal(key: Buffer, plaintext: string): Sealed {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { ciphertext, iv, authTag };
}

/** Decrypt a sealed value. Throws if the key is wrong or the data was tampered with. */
export function open(key: Buffer, sealed: Sealed): string {
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, sealed.iv);
  decipher.setAuthTag(sealed.authTag);
  return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString("utf8");
}

/** Hash an agent secret for storage/comparison (not a password — high-entropy token). */
export function hashSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret).digest("hex");
}

export function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

export function randomSecret(): string {
  return crypto.randomBytes(24).toString("base64url");
}

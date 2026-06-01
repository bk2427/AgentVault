import { describe, it, expect } from "vitest";
import { generateSalt, deriveKey, seal, open } from "./crypto.js";

describe("crypto", () => {
  it("round-trips a secret with the correct key", () => {
    const salt = generateSalt();
    const key = deriveKey("correct horse battery staple", salt);
    const sealed = seal(key, JSON.stringify({ token: "ghp_secret" }));
    expect(open(key, sealed)).toBe(JSON.stringify({ token: "ghp_secret" }));
  });

  it("fails to decrypt with the wrong passphrase", () => {
    const salt = generateSalt();
    const key = deriveKey("right", salt);
    const wrong = deriveKey("wrong", salt);
    const sealed = seal(key, "secret");
    expect(() => open(wrong, sealed)).toThrow();
  });

  it("detects tampering via the auth tag", () => {
    const key = deriveKey("pw", generateSalt());
    const sealed = seal(key, "secret");
    sealed.ciphertext[0] ^= 0xff;
    expect(() => open(key, sealed)).toThrow();
  });
});

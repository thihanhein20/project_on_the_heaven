import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { hashPassword, verifyPassword } from "../../src/crypto.js";
import {
  base32Decode, base32Encode, currentStep, newRecoveryCodes, newTotpSecret, normalizeRecoveryCode, otpauthUri, totpAt, verifyTotp,
} from "../../src/totp.js";

// RFC 6238 appendix B: the SHA-1 secret is the ASCII string "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));

describe("authenticator codes (TOTP)", () => {
  test("base32 round trip and the standard encoding", () => {
    assert.equal(RFC_SECRET, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    assert.equal(base32Decode(RFC_SECRET).toString(), "12345678901234567890");
    const secret = newTotpSecret();
    assert.match(secret, /^[A-Z2-7]{32}$/);
    assert.equal(base32Encode(base32Decode(secret)), secret);
    assert.equal(base32Decode("gezd gnbv-gy3t qoi=").toString(), "123456789"); // spaces, dashes, padding and lowercase from manual entry
  });

  test("matches the RFC 6238 test vectors (last 6 digits)", () => {
    const vectors: [number, string][] = [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"]];
    for (const [seconds, code] of vectors) assert.equal(totpAt(RFC_SECRET, currentStep(seconds * 1000)), code, `t=${seconds}`);
  });

  test("accepts one step of clock drift, refuses older codes", () => {
    const now = 1_800_000_000_000;
    const step = currentStep(now);
    assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step), null, now), step);
    assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 1), null, now), step - 1);
    assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step + 1), null, now), step + 1);
    assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 3), null, now), null);
    assert.equal(verifyTotp(RFC_SECRET, "12345", null, now), null);
    assert.equal(verifyTotp(RFC_SECRET, "abcdef", null, now), null);
  });

  test("a code can't be used twice", () => {
    const now = 1_800_000_000_000;
    const step = currentStep(now);
    const code = totpAt(RFC_SECRET, step);
    assert.equal(verifyTotp(RFC_SECRET, code, step, now), null);
    assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step + 1), step, now), step + 1); // the next one is fine
  });

  test("otpauth link for the QR code", () => {
    assert.equal(
      otpauthUri("ABC", "aye@example.com"),
      "otpauth://totp/Heaven%3Aaye%40example.com?secret=ABC&issuer=Heaven&algorithm=SHA1&digits=6&period=30",
    );
  });

  test("recovery codes look like xxxx-xxxx and are typed forgivingly", () => {
    const codes = newRecoveryCodes();
    assert.equal(codes.length, 10);
    assert.equal(new Set(codes).size, 10);
    for (const c of codes) assert.match(c, /^[0-9a-f]{4}-[0-9a-f]{4}$/);
    assert.equal(normalizeRecoveryCode(" 4F2A 9C1E "), "4f2a-9c1e");
    assert.equal(normalizeRecoveryCode("4f2a9c1e"), "4f2a-9c1e");
  });
});

describe("account passwords", () => {
  test("scrypt hash verifies the right password only", () => {
    const h = hashPassword("correct horse battery");
    assert.match(h, /^scrypt\$16384\$8\$1\$/);
    assert.equal(verifyPassword("correct horse battery", h), true);
    assert.equal(verifyPassword("correct horse batterY", h), false);
    assert.notEqual(hashPassword("same"), hashPassword("same")); // salted
    assert.equal(verifyPassword("x", "not-a-hash"), false);
  });
});

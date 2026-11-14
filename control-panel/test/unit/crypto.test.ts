import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decrypt, encrypt, generatePassword, safeEqual, sign, verify } from "../../src/crypto.js";

describe("encrypt / decrypt (stored database passwords)", () => {
  test("round-trips text", () => {
    const secret = "p@ss wörd/with:symbols";
    assert.equal(decrypt(encrypt(secret)), secret);
  });

  test("the same text encrypts differently each time (random IV)", () => {
    assert.notEqual(encrypt("same"), encrypt("same"));
  });

  test("tampered ciphertext is rejected", () => {
    const buf = Buffer.from(encrypt("secret"), "base64");
    buf[buf.length - 1] ^= 1;
    assert.throws(() => decrypt(buf.toString("base64")));
  });
});

describe("sign / verify (login cookie)", () => {
  test("valid signature returns the value", () => {
    assert.equal(verify(sign("12345")), "12345");
  });

  test("tampered value or signature is rejected", () => {
    const signed = sign("12345");
    assert.equal(verify(signed.replace("12345", "99999")), null);
    assert.equal(verify(`${signed}x`), null);
    assert.equal(verify("no-signature"), null);
  });
});

describe("helpers", () => {
  test("generated passwords are long and URL-safe", () => {
    const pw = generatePassword();
    assert.match(pw, /^[A-Za-z0-9_-]{32}$/);
    assert.notEqual(generatePassword(), pw);
  });

  test("safeEqual compares exactly", () => {
    assert.equal(safeEqual("abc", "abc"), true);
    assert.equal(safeEqual("abc", "abd"), false);
    assert.equal(safeEqual("abc", "abcd"), false);
  });
});

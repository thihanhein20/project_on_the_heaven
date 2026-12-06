import assert from "node:assert/strict";
import { createCipheriv, createECDH, createHash, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { checkCode as serverCheckCode, normalizeLinkId, validPublicKey } from "../../src/links.js";
import {
  checkCode, flatten, formatValue, fromBase64, groupField, newBrowserKey, openRecord, openSealedKey, toBase64, toBase64Url,
} from "../../public/viewer/viewer.js";
import { encryptRecord, sealForBrowser } from "../link-phone.js";

// A record in the documented format, made once with Node's own AES-GCM (not WebCrypto), so the viewer is
// checked against an independent implementation: key = bytes 0..31, nonce = twelve 0x07 bytes.
const VECTOR = {
  key: Uint8Array.from({ length: 32 }, (_, i) => i),
  aadPrefix: "yutori-backup-v1:",
  id: "5F0C8A2E-1B7D-4E39-9A61-3C2D4B5E6F70",
  stored: {
    v: 1, kid: "0951314e",
    enc: "BwcHBwcHBwcHBwcHdEjAflV09ZWr8mbu9HPOqpNyuF+qlOBtm9wxiH38CDlkddNSoySV5mfcm8z1Ie0egnqLeeWNI2XynITAV9b2nCnY3BDgrAj7bu5xcKS7UeiBFWNigepmAKoJXnNRZjG647zMn5p/VroKSo4RoOLac8ATtBRALGwKnv3CtvxLqgKYTjliDO3UQ5fwgi5LtBxc",
  },
  plain: { f: { amount: 12.5, category: "C1", date: 1764892800, note: null }, id: "5F0C8A2E-1B7D-4E39-9A61-3C2D4B5E6F70", k: "moneyEntry" },
};

const importKey = (raw: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);

describe("encrypted records", () => {
  test("the viewer opens the fixed test vector", async () => {
    assert.deepEqual(await openRecord(await importKey(VECTOR.key), VECTOR.aadPrefix, VECTOR.id, VECTOR.stored), VECTOR.plain);
  });

  test("the record's id is part of the check: a record moved to another id doesn't open", async () => {
    await assert.rejects(openRecord(await importKey(VECTOR.key), VECTOR.aadPrefix, "another-id", VECTOR.stored));
    await assert.rejects(openRecord(await importKey(VECTOR.key), "", VECTOR.id, VECTOR.stored));
  });

  test("the test helper makes the same bytes as the vector", async () => {
    const made = await encryptRecord(VECTOR.key, VECTOR.aadPrefix, VECTOR.id, VECTOR.plain, new Uint8Array(12).fill(7));
    assert.equal(made.enc, VECTOR.stored.enc);
  });
});

describe("link with phone", () => {
  test("the check number is the same on the server and in the browser", async () => {
    const { publicRaw } = await newBrowserKey();
    assert.equal(publicRaw.length, 65);
    assert.equal(await checkCode(publicRaw), serverCheckCode(publicRaw));
    assert.match(await checkCode(publicRaw), /^\d{6}$/);
    assert.ok(validPublicKey(toBase64Url(publicRaw)));
  });

  test("public keys must be points on P-256", () => {
    const bad = new Uint8Array(65).fill(1);
    bad[0] = 4;
    assert.equal(validPublicKey(toBase64(bad)), null);
    assert.equal(validPublicKey("not base64!"), null);
    assert.equal(validPublicKey(toBase64(new Uint8Array(33))), null);
  });

  test("link codes can be typed by hand", () => {
    assert.equal(normalizeLinkId("abcde-fghjk"), "ABCDEFGHJK");
    assert.equal(normalizeLinkId(" 0o1il 23456 "), "0011123456");
    assert.equal(normalizeLinkId("ABCDE"), null);
    assert.equal(normalizeLinkId("ABCDE-FGHJU"), null); // U isn't used
  });

  test("a key sealed by an independent implementation opens in the viewer", async () => {
    // The browser's key pair, made with Node so its private key can be handed to WebCrypto.
    const browser = createECDH("prime256v1");
    browser.generateKeys();
    const pub = browser.getPublicKey();
    const jwk = { kty: "EC", crv: "P-256", d: browser.getPrivateKey().toString("base64url"), x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") };
    const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);

    // The phone, step by step as documented: ECDH, HKDF-SHA256, AES-256-GCM.
    const linkId = "ABCDEFGHJK", app = "notes_app", scope = "read";
    const phone = createECDH("prime256v1");
    phone.generateKeys();
    const shared = phone.computeSecret(pub);
    const aesKey = Buffer.from(hkdfSync("sha256", shared, Buffer.from(linkId), Buffer.from("heaven-link-v1"), 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(Buffer.from(`heaven-link-v1:${linkId}:${app}:${scope}`));
    const payload = JSON.stringify({ v: 1, key: Buffer.from(VECTOR.key).toString("base64"), aadPrefix: VECTOR.aadPrefix });
    const sealed = Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);

    const opened = await openSealedKey({
      privateKey, linkId, app, scope, ephemeralPublicKey: phone.getPublicKey().toString("base64"), sealedKey: sealed.toString("base64"),
    });
    assert.equal(opened.aadPrefix, VECTOR.aadPrefix);
    assert.deepEqual(await openRecord(opened.dataKey, opened.aadPrefix, VECTOR.id, VECTOR.stored), VECTOR.plain);
    // Not for another link, app or scope.
    for (const other of [{ linkId: "ABCDEFGHJM" }, { app: "other_app" }, { scope: "write" }]) {
      await assert.rejects(openSealedKey({
        privateKey, linkId, app, scope, ...other, ephemeralPublicKey: phone.getPublicKey().toString("base64"), sealedKey: sealed.toString("base64"),
      }));
    }
  });

  test("seal and open round trip, with the browser's key that can't be exported", async () => {
    const browser = await newBrowserKey();
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const sealed = await sealForBrowser({ browserPublicKey: toBase64Url(browser.publicRaw), linkId: "0123456789", app: "a_app", scope: "read", rawKey, aadPrefix: "x:" });
    const opened = await openSealedKey({ privateKey: browser.privateKey, linkId: "0123456789", app: "a_app", scope: "read", ...sealed });
    const stored = await encryptRecord(rawKey, "x:", "doc1", { hello: "world" });
    assert.deepEqual(await openRecord(opened.dataKey, opened.aadPrefix, "doc1", stored), { hello: "world" });
    await assert.rejects(crypto.subtle.exportKey("raw", opened.dataKey)); // the data key can't be read back out
    assert.deepEqual([...fromBase64(toBase64Url(rawKey))], [...rawKey]);
  });
});

describe("showing records", () => {
  test("groups by a repeating text field and flattens nested fields", () => {
    const values = [
      { f: { amount: 1 }, id: "a", k: "job" }, { f: { amount: 2 }, id: "b", k: "shift" }, { f: { amount: 3 }, id: "c", k: "shift" },
    ];
    assert.equal(groupField(values), "k");
    assert.deepEqual(flatten({ f: { a: 1, b: { c: [1, 2] } }, k: "x" }), { "f.a": 1, "f.b.c": [1, 2], k: "x" });
    assert.equal(groupField([{ id: "a" }, { id: "b" }]), null);
  });

  test("dates stored as seconds since 1970 are shown as dates, other numbers as they are", () => {
    assert.equal(formatValue("f.date", 1764892800), new Date(1764892800 * 1000).toLocaleString());
    assert.equal(formatValue("f.amount", 1764892800), "1764892800");
    assert.equal(formatValue("f.note", null), "—");
    assert.equal(formatValue("f.paid", true), "yes");
  });
});

test("the viewer page pins its script and stylesheet", () => {
  const dir = new URL("../../public/viewer/", import.meta.url);
  const html = readFileSync(new URL("index.html", dir), "utf8");
  for (const file of ["viewer.js", "viewer.css"]) {
    const hash = createHash("sha384").update(readFileSync(new URL(file, dir))).digest("base64");
    assert.ok(html.includes(`"${file}" integrity="sha384-${hash}"`), `Run npm run viewer:pin: ${file} changed (sha384-${hash})`);
  }
  assert.doesNotMatch(html, /<script(?![^>]*src=)/); // no inline scripts
  assert.doesNotMatch(html, /style="/); // no inline styles (the page's CSP blocks them)
});

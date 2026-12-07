import assert from "node:assert/strict";
import { test } from "node:test";
import { externalHost, parseCertInfo, tlsParams, verifiable } from "../../src/certificate.js";
import { config } from "../../src/config.js";

const info = (kind: string) =>
  `kind=${kind}\nissuer=Let's Encrypt\nhost=heaven.example.com\nexpires=2027-03-01T08:00:00Z\nfingerprint=AB:CD\n`;

test("the status file from infra/certs/generate.sh is read", () => {
  assert.deepEqual(parseCertInfo(info("public")), {
    kind: "public", issuer: "Let's Encrypt", host: "heaven.example.com", expires: "2027-03-01T08:00:00Z", fingerprint: "AB:CD",
  });
  assert.equal(parseCertInfo(info("public").replace("Let's Encrypt", "a=b"))?.issuer, "a=b"); // only the first = splits
  assert.equal(parseCertInfo("kind=unknown\nhost=x\nfingerprint=y"), null);
  assert.equal(parseCertInfo("kind=public\nhost=x"), null); // half-written
  assert.equal(parseCertInfo(""), null);
});

test("connection strings verify the certificate only when apps can", () => {
  const pub = parseCertInfo(info("public"));
  assert.ok(verifiable(pub));
  assert.equal(externalHost(pub), "heaven.example.com"); // the name on the certificate, not PUBLIC_HOST
  assert.deepEqual(tlsParams(pub), { postgres: "sslmode=verify-full", mongo: "tls=true" });

  for (const c of [parseCertInfo(info("self-signed")), parseCertInfo(info("local")), null]) {
    assert.ok(!verifiable(c));
    assert.equal(externalHost(c), config.publicHost);
    assert.deepEqual(tlsParams(c), { postgres: "sslmode=require", mongo: "tls=true&tlsAllowInvalidCertificates=true" });
  }
});

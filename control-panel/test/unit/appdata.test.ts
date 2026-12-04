import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_NAME, checkDocument, COLLECTION_NAME, DOCUMENT_ID, documentBytes, Window } from "../../src/appdata.js";

test("app, collection and document names", () => {
  for (const ok of ["expenses", "my_app2", "ab"]) assert.match(ok, APP_NAME);
  for (const bad of ["a", "Expenses", "2app", "my-app", "x".repeat(31), ""]) assert.doesNotMatch(bad, APP_NAME);
  for (const ok of ["expenses", "Trip-2026", "a"]) assert.match(ok, COLLECTION_NAME);
  for (const bad of ["_x", "1x", "a/b", "a.b", "x".repeat(65)]) assert.doesNotMatch(bad, COLLECTION_NAME);
  for (const ok of [crypto.randomUUID(), "2026-12-04", "a:b.c_d"]) assert.match(ok, DOCUMENT_ID);
  for (const bad of ["", "a/b", "a b", "../x", "x".repeat(129)]) assert.doesNotMatch(bad, DOCUMENT_ID);
});

test("documents must be plain JSON objects with safe field names", () => {
  assert.equal(checkDocument({ amount: 12.5, tags: ["food"], when: { day: 4 } }), null);
  assert.equal(checkDocument({}), null);
  for (const bad of [null, [], "text", 5]) assert.match(checkDocument(bad)!, /JSON object/);
  assert.match(checkDocument({ $where: 1 })!, /can't start with "\$"/);
  assert.match(checkDocument({ a: { "b.c": 1 } })!, /contain "\."/);
  assert.match(checkDocument({ list: [{ $gt: 1 }] })!, /\$/);
  let deep: Record<string, unknown> = {};
  const root = deep;
  for (let i = 0; i < 40; i++) deep = (deep.x = {}) as Record<string, unknown>;
  assert.match(checkDocument(root)!, /nested/);
});

test("document size is measured as stored", () => {
  assert.ok(documentBytes({ a: "x".repeat(1000) }) > 1000);
  assert.ok(documentBytes({}) < 10);
});

test("the request window counts per key and resets", () => {
  const w = new Window(60_000);
  for (let i = 0; i < 3; i++) assert.equal(w.hit("u1", 3), 0);
  const wait = w.hit("u1", 3);
  assert.ok(wait > 0 && wait <= 60, `wait ${wait}`);
  assert.equal(w.hit("u2", 3), 0);
});

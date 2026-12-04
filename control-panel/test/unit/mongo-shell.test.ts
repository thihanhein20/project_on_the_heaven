import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ObjectId } from "mongodb";
import { parseArgs, parseMongo } from "../../src/mongo-shell.js";

describe("parseMongo", () => {
  test("find with filter, projection and chained calls", () => {
    const op = parseMongo("db.users.find({ age: { $gt: 18 } }, { name: 1 }).sort({ name: 1 }).limit(10);");
    assert.equal(op.kind, "collection");
    if (op.kind !== "collection") return;
    assert.equal(op.collection, "users");
    assert.equal(op.call.method, "find");
    assert.deepEqual(op.call.args, [{ age: { $gt: 18 } }, { name: 1 }]);
    assert.deepEqual(op.chain.map((c) => c.method), ["sort", "limit"]);
    assert.deepEqual(op.chain[1].args, [10]);
  });

  test("show collections", () => {
    assert.deepEqual(parseMongo("show collections"), { kind: "showCollections" });
    assert.deepEqual(parseMongo("  SHOW TABLES ; "), { kind: "showCollections" });
  });

  test("db-level commands", () => {
    const op = parseMongo('db.createCollection("logs")');
    assert.equal(op.kind, "db");
    if (op.kind === "db") assert.deepEqual(op.args, ["logs"]);
    assert.equal(parseMongo("db.runCommand({ ping: 1 })").kind, "db");
  });

  test("getCollection for names that are not identifiers", () => {
    const op = parseMongo('db.getCollection("my-logs").countDocuments({})');
    assert.equal(op.kind, "collection");
    if (op.kind === "collection") assert.equal(op.collection, "my-logs");
  });

  test("brackets and parentheses inside strings do not confuse the parser", () => {
    const op = parseMongo('db.notes.insertOne({ text: "a ) tricky ] string }", n: 1 })');
    assert.equal(op.kind, "collection");
    if (op.kind === "collection") assert.deepEqual(op.call.args, [{ text: "a ) tricky ] string }", n: 1 }]);
  });

  test("rejects input that is not a command", () => {
    assert.throws(() => parseMongo("users.find()"), /start with "db\."/);
    assert.throws(() => parseMongo("db.users.find({ a: 1 }"), /Missing closing/);
    assert.throws(() => parseMongo("db.users.find() garbage"), /Unexpected text/);
    assert.throws(() => parseMongo("db.users"), /Expected \.method/);
  });

  test("errors carry HTTP status 400", () => {
    try {
      parseMongo("nope");
      assert.fail("should throw");
    } catch (err) {
      assert.equal((err as { statusCode?: number }).statusCode, 400);
    }
  });
});

describe("parseArgs", () => {
  test("relaxed syntax: unquoted keys, single quotes, trailing commas", () => {
    assert.deepEqual(parseArgs("{ name: 'Aye', tags: ['a', 'b',], }"), [{ name: "Aye", tags: ["a", "b"] }]);
  });

  test("ObjectId and ISODate become real BSON values", () => {
    const [doc] = parseArgs("{ _id: ObjectId('65a000000000000000000001'), at: ISODate('2026-11-14T08:00:00Z'), d: new Date(\"2026-01-02\") }") as [Record<string, unknown>];
    assert.ok(doc._id instanceof ObjectId);
    assert.equal((doc._id as ObjectId).toHexString(), "65a000000000000000000001");
    assert.ok(doc.at instanceof Date);
    assert.equal((doc.at as Date).toISOString(), "2026-11-14T08:00:00.000Z");
    assert.ok(doc.d instanceof Date);
  });

  test("arguments are data: function calls are rejected, never executed", () => {
    assert.throws(() => parseArgs("process.exit(1)"), /Could not read the arguments/);
    assert.throws(() => parseArgs("{ a: require('fs') }"), /Could not read the arguments/);
  });

  test("empty argument list", () => {
    assert.deepEqual(parseArgs(""), []);
    assert.deepEqual(parseArgs("   "), []);
  });
});

test("the App view's preview query parses", () => {
  const meta = `{ _id: "$key", _owner: "$owner" }`;
  const op = parseMongo(`db.documents.aggregate([
  { $match: { collection: "jobs", deleted: false, owner: "5f0c" } },
  { $sort: { updatedAt: -1 } },
  { $replaceWith: { $mergeObjects: [${meta}, "$data", ${meta}] } }
]).limit(50)`);
  assert.equal(op.kind, "collection");
  if (op.kind !== "collection") return;
  assert.equal(op.collection, "documents");
  assert.equal(op.call.method, "aggregate");
  const pipeline = op.call.args[0] as Record<string, unknown>[];
  assert.deepEqual(pipeline[0], { $match: { collection: "jobs", deleted: false, owner: "5f0c" } });
  assert.deepEqual(pipeline[2], { $replaceWith: { $mergeObjects: [{ _id: "$key", _owner: "$owner" }, "$data", { _id: "$key", _owner: "$owner" }] } });
  assert.deepEqual(op.chain, [{ method: "limit", args: [50] }]);
});

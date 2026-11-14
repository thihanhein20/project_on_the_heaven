import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { before, describe, test } from "node:test";
import {
  bucketDir,
  createBucketDir,
  encodePath,
  list,
  makeFolder,
  move,
  remove,
  resolvePath,
  signPath,
  statFile,
  verifySignature,
  writeFile,
} from "../../src/storage.js";

const BUCKET = "unit-bucket";
const body = (text: string | Buffer) => Readable.from([Buffer.from(text)]);

/** Assert that a promise rejects with a StorageError carrying this HTTP status. */
async function rejectsWith(p: Promise<unknown>, status: number) {
  await assert.rejects(p, (err: Error & { statusCode?: number }) => {
    assert.equal(err.statusCode, status, err.message);
    return true;
  });
}

before(async () => {
  await createBucketDir(BUCKET);
});

describe("resolvePath (path safety)", () => {
  test("normalizes leading and trailing slashes", () => {
    assert.equal(resolvePath(BUCKET, "/images/cat.png/").rel, "images/cat.png");
  });

  test("keeps every path inside the bucket", () => {
    for (const bad of ["../x", "a/../../x", "a/./b", "a//b", "..", "a\\b", "a\u0000b", "a\nb"]) {
      assert.throws(() => resolvePath(BUCKET, bad), { statusCode: 400 }, `should reject ${JSON.stringify(bad)}`);
    }
  });

  test("root is only allowed when asked for", () => {
    assert.throws(() => resolvePath(BUCKET, ""), { statusCode: 400 });
    assert.equal(resolvePath(BUCKET, "", { allowRoot: true }).abs, bucketDir(BUCKET));
  });

  test("rejects over-long names", () => {
    assert.throws(() => resolvePath(BUCKET, "x".repeat(256)), { statusCode: 400 });
    assert.throws(() => resolvePath(BUCKET, `${"a/".repeat(600)}b`), { statusCode: 400 });
  });

  test("allows spaces and unicode", () => {
    assert.equal(resolvePath(BUCKET, "My Docs/résumé (1).pdf").rel, "My Docs/résumé (1).pdf");
  });
});

describe("files and folders", () => {
  test("write, read back and stat a file in a nested folder", async () => {
    const info = await writeFile(BUCKET, "docs/hello world.txt", body("hello"));
    assert.equal(info.path, "docs/hello world.txt");
    assert.equal(info.size, 5);
    assert.equal(info.contentType, "text/plain");
    assert.equal(readFileSync(join(bucketDir(BUCKET), "docs/hello world.txt"), "utf8"), "hello");
    assert.equal((await statFile(BUCKET, "docs/hello world.txt")).size, 5);
  });

  test("overwrite=false refuses; autoRename picks a free name", async () => {
    await writeFile(BUCKET, "img/cat.png", body("1"));
    await rejectsWith(writeFile(BUCKET, "img/cat.png", body("2"), { overwrite: false }), 409);
    const renamed = await writeFile(BUCKET, "img/cat.png", body("3"), { overwrite: false, autoRename: true });
    assert.equal(renamed.path, "img/cat (1).png");
  });

  test("files over MAX_UPLOAD_MB are rejected and leave nothing behind", async () => {
    const big = Buffer.alloc(1024 * 1024 + 10, 1); // MAX_UPLOAD_MB=1 in setup-env
    await rejectsWith(writeFile(BUCKET, "big.bin", body(big)), 413);
    assert.equal(existsSync(join(bucketDir(BUCKET), "big.bin")), false);
    const tmp = join(bucketDir(BUCKET), "..", ".tmp");
    assert.deepEqual(existsSync(tmp) ? readdirSync(tmp) : [], []);
  });

  test("list shows folders and files sorted naturally", async () => {
    await makeFolder(BUCKET, "list/b");
    await writeFile(BUCKET, "list/file10.txt", body("x"));
    await writeFile(BUCKET, "list/file2.txt", body("x"));
    const res = await list(BUCKET, "list");
    assert.deepEqual(res.folders.map((f) => f.name), ["b"]);
    assert.deepEqual(res.files.map((f) => f.name), ["file2.txt", "file10.txt"]);
    await rejectsWith(list(BUCKET, "does/not/exist"), 404);
  });

  test("move renames, refuses to overwrite and refuses moving a folder into itself", async () => {
    await writeFile(BUCKET, "mv/a.txt", body("a"));
    await writeFile(BUCKET, "mv/b.txt", body("b"));
    assert.deepEqual(await move(BUCKET, "mv/a.txt", "mv/sub/c.txt"), { from: "mv/a.txt", to: "mv/sub/c.txt" });
    await rejectsWith(move(BUCKET, "mv/b.txt", "mv/sub/c.txt"), 409);
    await rejectsWith(move(BUCKET, "mv", "mv/sub/inner"), 400);
    await rejectsWith(move(BUCKET, "mv/missing.txt", "x.txt"), 404);
  });

  test("remove: empty folders directly, full folders only with recursive", async () => {
    await writeFile(BUCKET, "rm/keep.txt", body("x"));
    await rejectsWith(remove(BUCKET, "rm", false), 409);
    await remove(BUCKET, "rm", true);
    assert.equal(existsSync(join(bucketDir(BUCKET), "rm")), false);
    await rejectsWith(remove(BUCKET, "rm", true), 404);
  });

  test("a file in the way of a folder path gives 409", async () => {
    await writeFile(BUCKET, "blocker", body("x"));
    await rejectsWith(writeFile(BUCKET, "blocker/inside.txt", body("y")), 409);
  });
});

describe("signed links", () => {
  const key = "hvn_unit_test_key";

  test("a fresh signature verifies", () => {
    const { expires, signature } = signPath(key, BUCKET, "docs/a.pdf", 60);
    assert.equal(verifySignature(key, BUCKET, "docs/a.pdf", String(expires), signature), true);
  });

  test("tampering with path, bucket, expiry or key fails", () => {
    const { expires, signature } = signPath(key, BUCKET, "docs/a.pdf", 60);
    assert.equal(verifySignature(key, BUCKET, "docs/b.pdf", String(expires), signature), false);
    assert.equal(verifySignature(key, "other", "docs/a.pdf", String(expires), signature), false);
    assert.equal(verifySignature(key, BUCKET, "docs/a.pdf", String(expires + 1000), signature), false);
    assert.equal(verifySignature("other-key", BUCKET, "docs/a.pdf", String(expires), signature), false);
    assert.equal(verifySignature(key, BUCKET, "docs/a.pdf", "abc", signature), false);
  });

  test("expired links fail", () => {
    const { expires, signature } = signPath(key, BUCKET, "docs/a.pdf", -5);
    assert.equal(verifySignature(key, BUCKET, "docs/a.pdf", String(expires), signature), false);
  });

  test("encodePath keeps slashes and encodes each segment", () => {
    assert.equal(encodePath("My Docs/a #1.pdf"), "My%20Docs/a%20%231.pdf");
  });
});

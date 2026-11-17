import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { aclRules, keyPrefix } from "../../src/engines/redis.js";
import { parseRedisLine, parseRedisScript } from "../../src/redis-shell.js";

describe("parseRedisLine (console input)", () => {
  test("splits words", () => {
    assert.deepEqual(parseRedisLine("HSET app:user:1 name Aye"), ["HSET", "app:user:1", "name", "Aye"]);
  });

  test("double quotes keep spaces and understand escapes", () => {
    assert.deepEqual(parseRedisLine('SET app:k "hello world"'), ["SET", "app:k", "hello world"]);
    assert.deepEqual(parseRedisLine('SET app:k "say \\"hi\\"\\n\\x41"'), ["SET", "app:k", 'say "hi"\nA']);
  });

  test("single quotes are literal", () => {
    assert.deepEqual(parseRedisLine("SET app:k 'a \\n b'"), ["SET", "app:k", "a \\n b"]);
    assert.deepEqual(parseRedisLine("SET app:k 'it\\'s'"), ["SET", "app:k", "it's"]);
  });

  test("JSON values survive", () => {
    assert.deepEqual(parseRedisLine(`JSON.SET app:doc $ '{"a": [1, 2]}'`), ["JSON.SET", "app:doc", "$", '{"a": [1, 2]}']);
  });

  test("unclosed quotes are reported with the line number", () => {
    assert.throws(() => parseRedisLine('SET app:k "oops', 3), /Line 3: missing closing "/);
    assert.throws(() => parseRedisLine("SET app:k 'oops", 1), /missing closing '/);
  });
});

describe("parseRedisScript", () => {
  test("one command per line; blank lines and # comments are skipped", () => {
    const cmds = parseRedisScript("# warm-up\nSET app:a 1\n\n  INCR app:a  \n");
    assert.deepEqual(cmds, [{ line: 2, args: ["SET", "app:a", "1"] }, { line: 4, args: ["INCR", "app:a"] }]);
  });

  test("empty input and very long scripts are refused", () => {
    assert.throws(() => parseRedisScript("  \n# nothing"), /Type a Redis command/);
    assert.throws(() => parseRedisScript("PING\n".repeat(101)), /At most 100/);
  });
});

describe("Redis ACL rules for an app user", () => {
  const rules = aclRules("blog_cache", "s3cret");

  test("starts from a clean user and limits keys and channels to the prefix", () => {
    assert.equal(keyPrefix("blog_cache"), "blog_cache:");
    assert.deepEqual(rules.slice(0, 3), ["reset", "on", ">s3cret"]);
    assert.ok(rules.includes("~blog_cache:*"));
    assert.ok(rules.includes("&blog_cache:*"));
    assert.ok(!rules.some((r) => r === "~*" || r === "allkeys" || r === "&*" || r === "allchannels"));
  });

  test("server-wide and key-listing commands are removed after +@all", () => {
    const after = rules.slice(rules.indexOf("+@all") + 1);
    for (const r of ["-@admin", "-@dangerous", "-@search", "-select", "-scan", "-keys", "-randomkey", "-function", "-ts.queryindex", "-pubsub|channels"]) {
      assert.ok(after.includes(r), `missing ${r}`);
    }
  });
});

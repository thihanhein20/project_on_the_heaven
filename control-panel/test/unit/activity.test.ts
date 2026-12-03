import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type HealthState, nextHealth, usageLevel } from "../../src/activity.js";
import { Throttle } from "../../src/auth.js";

describe("database down / recovered events", () => {
  const run = (results: boolean[]) => {
    let state: HealthState = { failures: 0, down: false };
    const events: string[] = [];
    for (const ok of results) {
      const r = nextHealth(state, ok);
      state = r.state;
      if (r.event) events.push(r.event);
    }
    return events;
  };

  test("one failed check is not an outage", () => {
    assert.deepEqual(run([true, false, true, false, true]), []);
  });

  test("two failures in a row: down once, however long it lasts", () => {
    assert.deepEqual(run([true, false, false, false, false, false]), ["down"]);
  });

  test("the first success after an outage: recovered once", () => {
    assert.deepEqual(run([false, false, true, true, false, false, true]), ["down", "recovered", "down", "recovered"]);
  });

  test("a database that was down before a restart is not reported again", () => {
    const r = nextHealth({ failures: 1, down: true }, false);
    assert.equal(r.event, null);
    assert.equal(nextHealth(r.state, true).event, "recovered");
  });
});

describe("usage levels", () => {
  test("ok below 85%, warn from 85%, critical from 95%", () => {
    assert.equal(usageLevel(10), "ok");
    assert.equal(usageLevel(84.9), "ok");
    assert.equal(usageLevel(85), "warn");
    assert.equal(usageLevel(94.9), "warn");
    assert.equal(usageLevel(95), "critical");
    assert.equal(usageLevel(100), "critical");
  });

  test("custom thresholds (Redis warns earlier)", () => {
    assert.equal(usageLevel(80, 80, 95), "warn");
  });
});

describe("wrong password throttle", () => {
  test("blocks an IP after max failures, and reports the block once", () => {
    const t = new Throttle(3, 60_000);
    assert.equal(t.fail("1.2.3.4"), false);
    assert.equal(t.fail("1.2.3.4"), false);
    assert.equal(t.blocked("1.2.3.4"), false);
    assert.equal(t.fail("1.2.3.4"), true);
    assert.equal(t.blocked("1.2.3.4"), true);
    assert.equal(t.fail("1.2.3.4"), false); // already blocked: no second "blocked" event
    assert.equal(t.blocked("5.6.7.8"), false); // other addresses are not affected
  });

  test("the block ends when the window does", () => {
    const t = new Throttle(1, -1); // window already over
    t.fail("1.2.3.4");
    assert.equal(t.blocked("1.2.3.4"), false);
  });
});

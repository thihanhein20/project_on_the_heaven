import assert from "node:assert/strict";
import { test } from "node:test";
import { inactiveTooLong } from "../../src/accounts.js";

const MIN = 60_000;
const now = Date.UTC(2026, 11, 5, 8, 0);

test("the server's own record ends sessions, also for clients that report nothing", () => {
  // An app or API client: no idle report, last request 20 minutes ago, setting 15 minutes.
  assert.equal(inactiveTooLong(now - 20 * MIN, 0, 15, now), true);
  assert.equal(inactiveTooLong(now - 10 * MIN, 0, 15, now), false);
  // A dashboard tab opened again in the morning reports 0 ms idle, but the server remembers last night.
  assert.equal(inactiveTooLong(now - 9 * 60 * MIN, 0, 15, now), true);
});

test("the dashboard's report ends a tab left open, whose automatic refresh keeps the server's record fresh", () => {
  assert.equal(inactiveTooLong(now - 10_000, 16 * MIN, 15, now), true);
  assert.equal(inactiveTooLong(now - 10_000, 14 * MIN, 15, now), false);
});

test("the server's record may lag by its 30-second write step, so that much doesn't count", () => {
  assert.equal(inactiveTooLong(now - 15 * MIN - 20_000, 0, 15, now), false);
  assert.equal(inactiveTooLong(now - 15 * MIN - 40_000, 0, 15, now), true);
});

test("0 minutes means never", () => {
  assert.equal(inactiveTooLong(now - 11 * 60 * MIN, 11 * 60 * MIN, 0, now), false);
});

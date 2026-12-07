import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BUSY_MINUTES, CALM_MINUTES, type CpuAlertState, cpuBetween, nextCpuAlert, parseProcStat } from "../../src/cpu.js";

describe("CPU use", () => {
  test("reads the cpu line of /proc/stat", () => {
    const text = "cpu  100 5 50 800 20 3 2 20 0 0\ncpu0 50 2 25 400 10 1 1 10 0 0\nintr 1 2 3\n";
    assert.deepEqual(parseProcStat(text), { total: 1000, idle: 820, steal: 20 });
    assert.equal(parseProcStat("intr 1 2\n"), null);
  });

  test("percent busy and steal between two readings", () => {
    assert.deepEqual(cpuBetween({ total: 1000, idle: 820, steal: 20 }, { total: 1200, idle: 870, steal: 30 }), { pct: 75, stealPct: 5 });
    assert.equal(cpuBetween({ total: 1000, idle: 800, steal: 0 }, { total: 1000, idle: 800, steal: 0 }), null);
  });

  const run = (minutes: number[]) => {
    let state: CpuAlertState = { busy: 0, calm: 0, alerting: false };
    const events: string[] = [];
    for (const m of minutes) {
      const r = nextCpuAlert(state, m);
      state = r.state;
      if (r.event) events.push(r.event);
    }
    return events;
  };

  test("a deploy's few busy minutes don't warn", () => {
    assert.deepEqual(run([20, 100, 100, 100, 95, 30, 20]), []);
  });

  test("busy for long enough: one warning, then one all-clear once it has calmed down", () => {
    const busy = Array(BUSY_MINUTES + 5).fill(99);
    const calm = Array(CALM_MINUTES).fill(10);
    assert.deepEqual(run([...busy, 80, ...calm.slice(1), 10, ...busy]), ["busy", "calm", "busy"]);
  });

  test("dipping briefly doesn't end the warning", () => {
    assert.deepEqual(run([...Array(BUSY_MINUTES).fill(99), 10, 10, 99, 10]), ["busy"]);
  });
});

/**
 * The TypeScript must answer exactly like the models proven in proofs/ (Lean). The cases are generated from
 * those models by `lake exe cases` (see proofs/README.md); CI regenerates them and fails if they are stale.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { type CpuAlertState, nextCpuAlert } from "../../src/cpu.js";
import { resolvePath, StorageError } from "../../src/storage.js";

interface Cases {
  cpu: { tenths: number[]; events: ("busy" | "calm" | null)[] }[];
  paths: ({ input: string; ok: string } | { input: string; error: string })[];
}

const cases: Cases = JSON.parse(readFileSync(new URL("./proven-cases.json", import.meta.url), "utf8"));

describe("matches the proven models (proofs/)", () => {
  test(`CPU alert: ${cases.cpu.length} made-up CPU histories`, () => {
    assert.ok(cases.cpu.length >= 100);
    for (const [i, c] of cases.cpu.entries()) {
      let state: CpuAlertState = { busy: 0, calm: 0, alerting: false };
      const events = c.tenths.map((t) => {
        const r = nextCpuAlert(state, t / 10);
        state = r.state;
        return r.event ?? null;
      });
      assert.deepEqual(events, c.events, `history #${i}`);
    }
  });

  test(`storage paths: ${cases.paths.length} awkward paths`, () => {
    assert.ok(cases.paths.length >= 1000);
    for (const c of cases.paths) {
      let got: { ok: string } | { error: string };
      try {
        got = { ok: resolvePath("bucket", c.input).rel };
      } catch (err) {
        assert.ok(err instanceof StorageError, `unexpected error for ${JSON.stringify(c.input)}`);
        got = { error: err.message };
      }
      const want = "ok" in c ? { ok: c.ok } : { error: c.error };
      assert.deepEqual(got, want, `path ${JSON.stringify(c.input)}`);
    }
  });
});

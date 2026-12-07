# Proofs

Some of Heaven's rules are proven in [Lean 4](https://lean-lang.org): Lean checks that they hold for
**every possible input**, not just the cases a test happens to try. Plain Lean only (no Mathlib), so a full
check takes a few seconds and little memory.

## What is proven

**Storage paths never leave their bucket** ([`HeavenProofs/StoragePath.lean`](HeavenProofs/StoragePath.lean)),
for `resolvePath` in `control-panel/src/storage.ts`:

| Theorem | In plain words |
|---|---|
| `accepted_stays_inside` | Every path Heaven accepts stays inside its bucket, and lands exactly on the folders it names. |
| `climbing_out_is_refused` | A path whose `..` would climb out of the bucket is always refused. |

**The CPU alert behaves** ([`HeavenProofs/CpuAlert.lean`](HeavenProofs/CpuAlert.lean)), for `nextCpuAlert` in
`control-panel/src/cpu.ts`:

| Theorem | In plain words |
|---|---|
| `alarm_needs_ten_busy_minutes` | The alarm never goes off early: the 10 minutes up to it were all at 90% or more. |
| `all_clear_needs_five_calm_minutes` | "Back to normal" never comes early: the 5 minutes up to it were all under 70%. |
| `all_clear_at_least_five_minutes_after_alarm` | No flicker: "back to normal" comes at least 5 minutes after the alarm… |
| `alarm_at_least_ten_minutes_after_all_clear` | …and a new alarm at least 10 minutes after "back to normal". |
| `ten_busy_minutes_raise_the_alarm` | Never silent: 10 busy minutes in a row always leave the alarm on. |
| `five_calm_minutes_end_the_alarm` | Never stuck: 5 calm minutes in a row always turn it off. |
| `step_none_keeps_alerting` | The alarm never switches on or off without saying so. |

## Proofs are about a model: how it stays honest

Lean proves things about a Lean copy of each rule, not about the TypeScript itself. To catch the two drifting
apart, `Cases.lean` prints thousands of cases with the answers the proven copy gives (awkward paths with `..`,
`.`, `//`, backslashes, control characters, emoji and length limits; made-up CPU histories around the 70% and
90% lines) into `control-panel/test/unit/proven-cases.json`. The unit test `proofs.test.ts` runs the real
TypeScript on every case and fails if it ever answers differently.

CI (the **Lean proofs** job) checks every proof, refuses `sorry`, `admit` and `native_decide`, and fails if
`proven-cases.json` is out of date. None of this runs on the server.

## Running it yourself

Install Lean with [elan](https://github.com/leanprover/elan) (or the **Lean 4** extension for VS Code, which
offers to install it). The version is pinned in `lean-toolchain` and is downloaded on the first build.

```sh
cd proofs
lake build                                                  # check the proofs
lake exe cases > ../control-panel/test/unit/proven-cases.json  # regenerate the cases
cd ../control-panel && npm run test:unit                    # run the TypeScript against them
```

If you change `resolvePath` or `nextCpuAlert`, change the model here to match, rebuild, and regenerate the
cases. If the TypeScript and the proven model disagree, the unit test says on which path or CPU history.

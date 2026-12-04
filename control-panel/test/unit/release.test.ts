import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { release, releaseLabel } from "../../src/release.js";

const notes = readFileSync(new URL("../../../docs/RELEASES.md", import.meta.url), "utf8");

test("release.json has a semantic version and a one-word nickname", () => {
  assert.match(release.version, /^\d+\.\d+\.\d+$/);
  assert.match(release.name, /^[A-Z][a-z]+$/);
  assert.equal(releaseLabel, `v${release.version} “${release.name}”`);
});

test("docs/RELEASES.md lists the current release at the top", () => {
  const first = notes.match(/^## v(\S+) · (\S+)/m);
  assert.ok(first, "RELEASES.md needs a '## v<version> · <Name>' heading");
  assert.deepEqual([first[1], first[2]], [release.version, release.name]);
});

test("every nickname in RELEASES.md is used once", () => {
  const names = [...notes.matchAll(/^## v\S+ · (\S+)/gm)].map((m) => m[1]);
  assert.equal(new Set(names).size, names.length, `repeated nickname in ${names.join(", ")}`);
});

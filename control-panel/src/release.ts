// The release this build is: a version number plus a nickname, from release.json.
// Every pull request bumps both (see docs/RELEASES.md), and the dashboard shows them in the sidebar.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Release {
  version: string;
  name: string;
}

function load(): Release {
  // src/release.ts (dev) and dist/release.js (built) both sit one level below release.json.
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "release.json");
  try {
    const r = JSON.parse(readFileSync(file, "utf8"));
    if (typeof r.version === "string" && typeof r.name === "string") return { version: r.version, name: r.name };
  } catch {
    // fall through
  }
  return { version: "0.0.0", name: "Unknown" };
}

export const release: Release = load();
export const releaseLabel = `v${release.version} “${release.name}”`;

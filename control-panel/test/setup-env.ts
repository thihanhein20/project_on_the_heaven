// Loaded before unit tests (see "test:unit" in package.json).
// src/config.ts reads these at import time, so they must exist first.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const defaults: Record<string, string> = {
  SECRET_KEY: "unit-test-secret-key-0123456789abcdef0123456789",
  ADMIN_PASSWORD: "unit-test-admin-password",
  POSTGRES_USER: "unit",
  POSTGRES_PASSWORD: "unit",
  MONGO_ROOT_USER: "unit",
  MONGO_ROOT_PASSWORD: "unit",
  REDIS_PASSWORD: "unit",
  MAX_UPLOAD_MB: "1",
  // No proxy to look up: tests say which address is the proxy (setTrustedProxies).
  TRUSTED_PROXY: "",
};
for (const [k, v] of Object.entries(defaults)) process.env[k] ??= v;
process.env.STORAGE_ROOT = mkdtempSync(join(tmpdir(), "heaven-unit-"));

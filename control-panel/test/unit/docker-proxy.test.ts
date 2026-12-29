import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
// Plain JavaScript: infra/docker-proxy runs on a stock Node image, without a build step.
import { cpuPct, createProxy, memory, summarize } from "../../../infra/docker-proxy/proxy.mjs";
import { cleanContainer } from "../../src/containers.js";

const PANEL = "a".repeat(64);
const CERTS = "b".repeat(64);

const list = [
  {
    Id: PANEL, Names: ["/heaven-panel-1"], Image: "heaven-panel", State: "running", Status: "Up 2 hours (healthy)", Created: 1767000000,
    Labels: { "com.docker.compose.project": "heaven", "com.docker.compose.service": "panel", "com.docker.compose.project.config_files": "/root/heaven/docker-compose.yml" },
    Command: "node dist/index.js --secret", Mounts: [{ Source: "/root/heaven/.env" }],
  },
  {
    Id: CERTS, Names: ["/heaven-certs-1"], Image: "mongo:8", State: "exited", Status: "Exited (0) 2 hours ago", Created: 1767000000,
    Labels: { "com.docker.compose.project": "heaven", "com.docker.compose.service": "certs" },
  },
];
const inspect = (id: string) => ({
  Id: id, RestartCount: id === PANEL ? 2 : 0,
  Config: { Env: ["ADMIN_PASSWORD=do-not-leak", "SECRET_KEY=do-not-leak"], Cmd: ["node"] },
  State: id === PANEL
    ? { Status: "running", StartedAt: "2026-12-29T08:00:00Z", FinishedAt: "0001-01-01T00:00:00Z", ExitCode: 0, Health: { Status: "healthy", Log: [{ Output: "do-not-leak" }] } }
    : { Status: "exited", StartedAt: "2026-12-29T07:59:00Z", FinishedAt: "2026-12-29T07:59:05Z", ExitCode: 0 },
});
const stats = {
  cpu_stats: { cpu_usage: { total_usage: 3_000_000 }, system_cpu_usage: 120_000_000, online_cpus: 2 },
  precpu_stats: { cpu_usage: { total_usage: 1_000_000 }, system_cpu_usage: 100_000_000 },
  memory_stats: { usage: 150 * 1024 * 1024, limit: 2048 * 1024 * 1024, stats: { inactive_file: 50 * 1024 * 1024 } },
  networks: { eth0: { rx_bytes: 1000, tx_bytes: 2000 }, eth1: { rx_bytes: 10, tx_bytes: 20 } },
  blkio_stats: { io_service_bytes_recursive: [{ op: "read", value: 4096 }, { op: "write", value: 8192 }] },
  pids_stats: { current: 11 },
};

describe("Docker proxy", () => {
  test("CPU is a share of the whole server between Docker's two samples", () => {
    assert.equal(cpuPct(stats), 10); // 2M of 20M
    assert.equal(cpuPct({ cpu_stats: stats.cpu_stats, precpu_stats: {} }), null); // no second sample
  });

  test("memory leaves out the file cache, like docker stats", () => {
    assert.deepEqual(memory(stats), { usedBytes: 100 * 1024 * 1024, limitBytes: 2048 * 1024 * 1024 });
    assert.deepEqual(memory({ memory_stats: { usage: 10, limit: 0, stats: { total_inactive_file: 4 } } }), { usedBytes: 6, limitBytes: null });
  });

  test("keeps only the listed fields: no environment, command, mounts or labels", () => {
    const s = summarize(list[0], inspect(PANEL), stats);
    assert.deepEqual(Object.keys(s).sort(), [
      "blockIo", "cpuPct", "createdAt", "exitCode", "finishedAt", "health", "id", "image", "memory", "name", "network", "pids",
      "project", "restarts", "service", "startedAt", "state", "status",
    ]);
    assert.equal(s.name, "heaven-panel-1");
    assert.equal(s.service, "panel");
    assert.equal(s.health, "healthy");
    assert.equal(s.restarts, 2);
    assert.equal(s.finishedAt, null);
    assert.deepEqual(s.network, { rxBytes: 1010, txBytes: 2020 });
    assert.deepEqual(s.blockIo, { readBytes: 4096, writeBytes: 8192 });
    const exited = summarize(list[1], inspect(CERTS), null);
    assert.equal(exited.exitCode, 0);
    assert.equal(exited.cpuPct, null);
    assert.equal(exited.memory, null);
  });

  describe("over HTTP, with a stand-in Docker", () => {
    let dir: string;
    let docker: http.Server;
    let proxy: http.Server;
    let base: string;
    const asked: string[] = [];

    before(async () => {
      dir = mkdtempSync(join(tmpdir(), "heaven-docker-"));
      const socketPath = join(dir, "docker.sock");
      docker = http.createServer((req, res) => {
        asked.push(`${req.method} ${req.url}`);
        const url = req.url ?? "";
        const json = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
        if (url === "/containers/json?all=1") return json(list);
        const m = /^\/containers\/([a-f0-9]{64})\/(json|stats\?stream=false)$/.exec(url);
        if (m && m[2] === "json") return json(inspect(m[1]));
        if (m) return json(stats);
        res.writeHead(404).end("{}");
      });
      await new Promise<void>((r) => docker.listen(socketPath, r));
      proxy = createProxy({ socketPath, cacheMs: 60_000 });
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    });
    after(() => {
      proxy.close();
      docker.close();
      rmSync(dir, { recursive: true, force: true });
    });

    test("GET /containers lists every container without secrets", async () => {
      const res = await fetch(`${base}/containers`);
      assert.equal(res.status, 200);
      const text = await res.text();
      for (const secret of ["do-not-leak", "Env", "ADMIN_PASSWORD", "/root/heaven", "--secret", "Mounts"]) {
        assert.ok(!text.includes(secret), `the answer contains ${secret}`);
      }
      const body = JSON.parse(text);
      assert.equal(body.containers.length, 2);
      assert.deepEqual(body.containers.map((c: { service: string }) => c.service), ["panel", "certs"]);
      // Stats are only asked for running containers.
      assert.ok(asked.includes(`GET /containers/${PANEL}/stats?stream=false`));
      assert.ok(!asked.includes(`GET /containers/${CERTS}/stats?stream=false`));
      // The panel keeps the same fields.
      assert.deepEqual(cleanContainer(body.containers[0]), body.containers[0]);
    });

    test("answers are reused for a few seconds instead of asking Docker again", async () => {
      const before = asked.length;
      await (await fetch(`${base}/containers`)).text();
      assert.equal(asked.length, before);
    });

    test("refuses anything else, and nothing reaches Docker", async () => {
      const before = asked.length;
      const tries: [string, string][] = [
        ["GET", "/containers/json"], ["GET", `/containers/${PANEL}/json`], ["GET", "/containers/../info"], ["GET", "/v1.47/containers/json"],
        ["POST", "/containers"], ["DELETE", "/containers"], ["GET", "/images/json"], ["GET", "/"], ["POST", `/containers/${PANEL}/exec`],
      ];
      for (const [method, path] of tries) {
        const res = await fetch(`${base}${path}`, { method });
        assert.equal(res.status, 403, `${method} ${path}`);
        await res.text();
      }
      assert.equal(asked.length, before);
      assert.equal((await fetch(`${base}/healthz`)).status, 200);
    });
  });
});

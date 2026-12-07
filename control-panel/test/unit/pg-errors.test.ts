import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { after, before, test } from "node:test";

/**
 * A stand-in Postgres server: it logs every connection in without a password and answers any
 * simple query with "SELECT 0". The tests cut its connections the way a Postgres restart does.
 */
const sockets = new Set<Socket>();
let connections = 0;
const server = createServer((socket) => {
  connections++;
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", () => {});
  let started = false;
  let buf = Buffer.alloc(0);
  const msg = (type: string, body: Buffer) => {
    const head = Buffer.alloc(5);
    head.write(type, 0);
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const int32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
  const ready = msg("Z", Buffer.from("I"));
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (!started) {
        if (buf.length < 8) return;
        const len = buf.readInt32BE(0);
        if (buf.length < len) return;
        const code = buf.readInt32BE(4);
        buf = buf.subarray(len);
        if (code === 80877103) { socket.write("N"); continue; } // SSLRequest: no TLS
        started = true;
        socket.write(Buffer.concat([msg("R", int32(0)), msg("K", Buffer.concat([int32(1), int32(2)])), ready]));
        continue;
      }
      if (buf.length < 5) return;
      const type = String.fromCharCode(buf[0]);
      const len = buf.readInt32BE(1);
      if (buf.length < len + 1) return;
      buf = buf.subarray(len + 1);
      if (type === "Q") socket.write(Buffer.concat([msg("C", Buffer.from("SELECT 0\0")), ready]));
      else if (type === "X") socket.end();
    }
  });
});

/** Cuts every open connection, as Postgres does when it restarts. */
async function dropConnections() {
  const closing = [...sockets].map((s) => once(s, "close"));
  for (const s of sockets) s.destroy();
  await Promise.all(closing);
  await new Promise((r) => setTimeout(r, 20)); // let pg see the closed sockets
}

let meta: typeof import("../../src/meta.js").meta;
const logged: string[] = [];

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.env.POSTGRES_HOST = "127.0.0.1";
  process.env.POSTGRES_PORT = String((server.address() as AddressInfo).port);
  // config.ts reads the address at import time, so import after the server is up.
  ({ meta } = await import("../../src/meta.js"));
  const { setPgLogger } = await import("../../src/pg-errors.js");
  setPgLogger({ warn: (_o: unknown, m: string) => logged.push(m), debug: () => {} } as never);
});

after(async () => {
  await meta.end();
  server.close();
});

test("the metadata pool survives a dropped idle connection and reconnects", async () => {
  await meta.query("SELECT 1");
  assert.equal(meta.idleCount, 1);
  const before = connections;

  await dropConnections(); // without a listener this is "Unhandled 'error' event" and the process exits

  assert.equal(meta.totalCount, 0, "the broken connection is discarded");
  assert.match(logged.at(-1) ?? "", /^metadata database: lost a Postgres connection \(Connection terminated unexpectedly\)/);
  await meta.query("SELECT 1");
  assert.equal(connections, before + 1, "the next query opens a new connection");
});

test("a checked-out client that loses its connection fails its query, not the process", async () => {
  const client = await meta.connect();
  await dropConnections();
  await assert.rejects(client.query("SELECT 1"));
  client.release();
  assert.equal(meta.totalCount, 0, "released broken client is not reused");
  await meta.query("SELECT 1");
});

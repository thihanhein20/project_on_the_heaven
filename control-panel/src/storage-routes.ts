import multipart from "@fastify/multipart";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { canBucket, grantToRole } from "./accounts.js";
import { record } from "./activity.js";
import { actorOf, blockedReason, forbidden, keyBlocked, need, optionalPrincipal, recordLoginFailure, requireAuth } from "./auth.js";
import { config } from "./config.js";
import { decrypt, encrypt, safeEqual } from "./crypto.js";
import { type BucketRecord, deleteBucketRecord, getBucket, insertBucket, listBuckets, updateBucket } from "./meta.js";
import {
  bucketDir,
  createBucketDir,
  deleteBucketDir,
  encodePath,
  list,
  makeFolder,
  move,
  remove,
  resolvePath,
  signPath,
  StorageError,
  statFile,
  usage,
  verifySignature,
  writeFile,
} from "./storage.js";
import { randomBytes } from "node:crypto";

const RESERVED = new Set(["api", "storage", "admin", "public", "static"]);
const bucketName = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{1,39}$/, "Use 2-40 characters: lowercase letters, digits, _ and -, starting with a letter")
  .refine((n) => !RESERVED.has(n), "That name is reserved");

const newKey = () => `hvn_${randomBytes(24).toString("base64url")}`;

/**
 * Files are served from the dashboard's own address, so a file that runs script in the browser would run as
 * the logged-in user. Only these types, which browsers never run as a page, open in the browser; everything
 * else (HTML, SVG, every XML format, scripts, unknown types) is a download, and gets a sandbox too.
 */
const INLINE_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon", "image/vnd.microsoft.icon",
  "image/apng", "image/heic", "image/heif", "image/tiff",
  "application/pdf", "text/plain", "text/csv", "text/markdown", "application/json",
]);
const showsInBrowser = (type: string) => INLINE_TYPES.has(type) || /^(video|audio|font)\/[\w.+-]+$/.test(type);

function baseUrl(req: FastifyRequest): string {
  return `${req.protocol}://${req.host}`;
}

function fileUrl(req: FastifyRequest, bucket: string, path: string): string {
  return `${baseUrl(req)}/storage/${bucket}/${encodePath(path)}`;
}

type Need = "read-file" | "list" | "sign" | "write";

/**
 * Who may do what:
 *  - the bucket's own API key: everything
 *  - dashboard accounts: what their role allows on this bucket (view = list/download/sign, write = change files)
 *  - anyone: download from a public bucket, or with a valid signed URL
 */
async function authorize(req: FastifyRequest, name: string, need: Need, path?: string): Promise<BucketRecord> {
  const bucket = await getBucket(name);
  if (!bucket) throw new StorageError(404, "Bucket not found");
  const header = req.headers.authorization;
  // Same brute-force limit as the login form for anyone guessing keys or the admin password.
  if (header?.startsWith("Bearer ") && keyBlocked(req.ip)) throw new StorageError(429, "Too many attempts, try again in 15 minutes");

  let p = await optionalPrincipal(req);
  if (p && (await blockedReason(p))) p = null; // must change password / set up 2FA first
  if (p && canBucket(p, need === "write" ? "buckets.write" : "buckets.view", bucket.id)) return bucket;

  if (header?.startsWith("Bearer ") && safeEqual(header.slice(7), decrypt(bucket.keyEnc))) return bucket;

  if (need === "read-file") {
    if (bucket.public) return bucket;
    const q = req.query as Record<string, string | undefined>;
    if (path !== undefined && q.expires && q.signature) {
      if (verifySignature(decrypt(bucket.keyEnc), name, path, q.expires, q.signature)) return bucket;
      throw new StorageError(403, "This link has expired or is invalid");
    }
  }
  if (p) {
    // Logged in, but this bucket is outside the account's role (or the role may only view it).
    if (!canBucket(p, "buckets.view", bucket.id)) throw new StorageError(404, "Bucket not found");
    throw new StorageError(403, "Your role doesn't allow this");
  }
  if (header?.startsWith("Bearer ")) await recordLoginFailure(req.ip, "storage");
  throw new StorageError(header ? 403 : 401, header ? "Invalid API key for this bucket" : "Missing API key (Authorization: Bearer <bucket key>)");
}

function wildcardPath(req: FastifyRequest): string {
  return (req.params as Record<string, string>)["*"] ?? "";
}

async function bucketView(b: BucketRecord, withKey = false) {
  return {
    name: b.name,
    public: b.public,
    createdAt: b.createdAt,
    usage: await usage(b.name),
    ...(withKey ? { apiKey: decrypt(b.keyEnc) } : {}),
  };
}

export async function registerStorageRoutes(app: FastifyInstance) {
  // ---------------- admin: manage buckets ----------------
  app.register(async (api) => {
    api.addHook("preHandler", requireAuth);

    /** The bucket in the URL if the caller may use it for `perm`; buckets outside their role are "not found". */
    const loadBucket = async (req: FastifyRequest, reply: FastifyReply, perm: "buckets.view" | "buckets.manage") => {
      const { name } = req.params as { name: string };
      const b = await getBucket(name);
      const p = req.principal!;
      if (!b || !canBucket(p, "buckets.view", b.id)) {
        await reply.code(404).send({ error: "Bucket not found" });
        return null;
      }
      if (!canBucket(p, perm, b.id)) {
        await forbidden(reply);
        return null;
      }
      return b;
    };
    /** The API key is only shown to roles that may manage the bucket. */
    const viewFor = (req: FastifyRequest, b: BucketRecord) => bucketView(b, canBucket(req.principal!, "buckets.manage", b.id));

    api.get("/api/buckets", { preHandler: need("buckets.view") }, async (req) => {
      const all = await listBuckets();
      return Promise.all(all.filter((b) => canBucket(req.principal!, "buckets.view", b.id)).map((b) => bucketView(b)));
    });

    api.post("/api/buckets", { preHandler: need("buckets.create") }, async (req, reply) => {
      const body = z.object({ name: bucketName, public: z.boolean().default(false) }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
      if (await getBucket(body.data.name)) return reply.code(409).send({ error: `Bucket "${body.data.name}" already exists` });
      await createBucketDir(body.data.name);
      const b = await insertBucket(body.data.name, encrypt(newKey()), body.data.public);
      // Someone whose role covers only some buckets can still use the one they just made.
      const p = req.principal!;
      if (!p.scopeAll && p.role.id) {
        await grantToRole(p.role.id, "bucket", b.id);
        p.buckets.add(b.id);
      }
      await record({ kind: "bucket.created", target: b.name, ip: req.ip, actor: actorOf(req), message: `Created ${b.public ? "public" : "private"} bucket ${b.name}` });
      return reply.code(201).send(await viewFor(req, b));
    });

    api.get("/api/buckets/:name", async (req, reply) => {
      const b = await loadBucket(req, reply, "buckets.view");
      if (!b) return;
      return { ...(await viewFor(req, b)), baseUrl: `${baseUrl(req)}/storage/${b.name}` };
    });

    api.patch("/api/buckets/:name", async (req, reply) => {
      const before = await loadBucket(req, reply, "buckets.manage");
      if (!before) return;
      const { public: isPublic } = z.object({ public: z.boolean() }).parse(req.body);
      const b = (await updateBucket(before.name, { public: isPublic }))!;
      if (before.public !== b.public) {
        await record({ kind: "bucket.visibility", level: b.public ? "warn" : "info", target: b.name, ip: req.ip, actor: actorOf(req),
          message: b.public ? `Bucket ${b.name} is now public: anyone with a file's URL can download it` : `Bucket ${b.name} is now private` });
      }
      return viewFor(req, b);
    });

    api.post("/api/buckets/:name/rotate-key", async (req, reply) => {
      const before = await loadBucket(req, reply, "buckets.manage");
      if (!before) return;
      const b = (await updateBucket(before.name, { keyEnc: encrypt(newKey()) }))!;
      await record({ kind: "bucket.key_rotated", level: "warn", target: b.name, ip: req.ip, actor: actorOf(req), message: `New API key for bucket ${b.name}: the old key stopped working` });
      return viewFor(req, b);
    });

    api.delete("/api/buckets/:name", async (req, reply) => {
      const b = await loadBucket(req, reply, "buckets.manage");
      if (!b) return;
      const name = b.name;
      const { confirm } = z.object({ confirm: z.string() }).parse(req.body ?? {});
      if (confirm !== name) return reply.code(400).send({ error: "Type the bucket name to confirm deletion" });
      await deleteBucketRecord(name);
      await deleteBucketDir(name);
      await record({ kind: "bucket.deleted", level: "warn", target: name, ip: req.ip, actor: actorOf(req), message: `Deleted bucket ${name} and all its files` });
      return { ok: true };
    });
  });

  // ---------------- file API (used by your apps and the dashboard) ----------------
  app.register(async (files) => {
    await files.register(multipart, {
      limits: { fileSize: config.storage.maxUploadBytes, files: 100, fields: 20 },
    });

    // List a folder:  GET /storage/:bucket?prefix=images/2026
    files.get("/storage/:bucket", async (req) => {
      const { bucket } = req.params as { bucket: string };
      await authorize(req, bucket, "list");
      const { prefix } = z.object({ prefix: z.string().default("") }).parse(req.query);
      const result = await list(bucket, prefix);
      return {
        bucket,
        ...result,
        files: result.files.map((f) => ({ ...f, url: fileUrl(req, bucket, f.path) })),
      };
    });

    // Download:  GET /storage/:bucket/path/to/file.png   (?download=1 to force "save as")
    files.get("/storage/:bucket/*", async (req, reply) => {
      const { bucket } = req.params as { bucket: string };
      const path = wildcardPath(req);
      const { rel } = resolvePath(bucket, path);
      const b = await authorize(req, bucket, "read-file", rel);
      const info = await statFile(bucket, rel);

      const q = req.query as Record<string, string | undefined>;
      const inline = showsInBrowser(info.contentType);
      const disposition = q.download || !inline ? "attachment" : "inline";
      reply.header("Content-Disposition", `${disposition}; filename*=UTF-8''${encodeURIComponent(info.name)}`);
      reply.header("Cache-Control", b.public ? "public, max-age=300" : "private, no-cache");
      reply.header("Access-Control-Allow-Origin", "*");
      reply.header("Cross-Origin-Resource-Policy", "cross-origin");
      // No scripts or plugins in anything served here. PDFs are left out: browsers can't show a sandboxed PDF.
      if (info.contentType !== "application/pdf") reply.header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      return reply.sendFile(rel, bucketDir(bucket), { dotfiles: "allow", cacheControl: false });
    });

    // Upload one or more files from a form / browser:
    //   POST /storage/:bucket/upload?folder=images   (multipart/form-data, field name "file")
    // Existing names are kept: "cat.png" becomes "cat (1).png" (pass overwrite=true to replace).
    files.post("/storage/:bucket/upload", async (req, reply) => {
      const { bucket } = req.params as { bucket: string };
      await authorize(req, bucket, "write");
      const q = z.object({ folder: z.string().default(""), overwrite: z.enum(["true", "false"]).default("false") }).parse(req.query);
      if (!req.isMultipart()) throw new StorageError(400, "Send multipart/form-data with a \"file\" field");
      const folder = resolvePath(bucket, q.folder, { allowRoot: true }).rel;

      const saved = [];
      for await (const part of req.files()) {
        const name = part.filename?.split(/[\\/]/).pop();
        if (!name) throw new StorageError(400, "Every file needs a file name");
        const target = folder ? `${folder}/${name}` : name;
        const info = await writeFile(bucket, target, part.file, { overwrite: q.overwrite === "true", autoRename: true });
        saved.push({ ...info, bucket, url: fileUrl(req, bucket, info.path) });
      }
      if (!saved.length) throw new StorageError(400, "No files in the request");
      return reply.code(201).send({ files: saved });
    });

    // Create a folder:  POST /storage/:bucket/folders  {"path": "images/2026"}
    files.post("/storage/:bucket/folders", async (req, reply) => {
      const { bucket } = req.params as { bucket: string };
      await authorize(req, bucket, "write");
      const { path } = z.object({ path: z.string() }).parse(req.body);
      return reply.code(201).send(await makeFolder(bucket, path));
    });

    // Rename / move:  POST /storage/:bucket/move  {"from": "a.png", "to": "images/a.png"}
    files.post("/storage/:bucket/move", async (req) => {
      const { bucket } = req.params as { bucket: string };
      await authorize(req, bucket, "write");
      const { from, to } = z.object({ from: z.string(), to: z.string() }).parse(req.body);
      return move(bucket, from, to);
    });

    // Temporary link to a private file:  POST /storage/:bucket/sign  {"path": "...", "expiresIn": 3600}
    files.post("/storage/:bucket/sign", async (req) => {
      const { bucket } = req.params as { bucket: string };
      const b = await authorize(req, bucket, "sign");
      const body = z.object({ path: z.string(), expiresIn: z.number().int().min(10).max(7 * 24 * 3600).default(3600) }).parse(req.body);
      const info = await statFile(bucket, body.path);
      const { expires, signature } = signPath(decrypt(b.keyEnc), bucket, info.path, body.expiresIn);
      return { url: `${fileUrl(req, bucket, info.path)}?expires=${expires}&signature=${signature}`, expiresAt: new Date(expires * 1000) };
    });

    // Delete a file or folder:  DELETE /storage/:bucket/path   (?recursive=true for non-empty folders)
    files.delete("/storage/:bucket/*", async (req) => {
      const { bucket } = req.params as { bucket: string };
      await authorize(req, bucket, "write");
      const { recursive } = z.object({ recursive: z.enum(["true", "false"]).default("false") }).parse(req.query);
      await remove(bucket, wildcardPath(req), recursive === "true");
      return { ok: true };
    });

    // Upload raw bytes to an exact path (easiest from server code):
    //   PUT /storage/:bucket/path/to/file.pdf   body = the file   (replaces an existing file)
    // Registered in its own context so no body parser touches the stream.
    files.register(async (raw) => {
      raw.removeAllContentTypeParsers();
      raw.addContentTypeParser("*", (_req, _payload, done) => done(null));
      raw.put("/storage/:bucket/*", async (req, reply: FastifyReply) => {
        const { bucket } = req.params as { bucket: string };
        await authorize(req, bucket, "write");
        const { overwrite } = z.object({ overwrite: z.enum(["true", "false"]).default("true") }).parse(req.query);
        const info = await writeFile(bucket, wildcardPath(req), req.raw, { overwrite: overwrite === "true" });
        return reply.code(201).send({ ...info, bucket, url: fileUrl(req, bucket, info.path) });
      });
    });
  });
}

/**
 * File storage on local disk: one folder per bucket under STORAGE_ROOT.
 * The filesystem is the source of truth for files and folders; only bucket
 * settings (API key, public flag) live in the metadata database.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import mime from "mime-types";
import { config } from "./config.js";

export class StorageError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

const root = resolve(config.storage.root);
const tmpDir = join(root, ".tmp"); // bucket names start with a letter, so no clash

export function bucketDir(bucket: string): string {
  return join(root, bucket);
}

/**
 * Validate a user-supplied path ("images/2026/cat.png") and return it normalized
 * plus its absolute location. Rejects anything that could escape the bucket.
 * Proven in proofs/HeavenProofs/StoragePath.lean (an accepted path never leaves its bucket): change both together.
 */
export function resolvePath(bucket: string, input: string, { allowRoot = false } = {}) {
  const raw = (input ?? "").replace(/^\/+|\/+$/g, "");
  if (!raw) {
    if (allowRoot) return { rel: "", abs: bucketDir(bucket) };
    throw new StorageError(400, "Path is required");
  }
  if (raw.length > 1024) throw new StorageError(400, "Path is too long");
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) throw new StorageError(400, "Path contains invalid characters");
  const segments = raw.split("/");
  for (const s of segments) {
    if (!s || s === "." || s === "..") throw new StorageError(400, "Path contains an invalid segment");
    if (s.length > 255) throw new StorageError(400, "A file or folder name is too long");
  }
  const rel = segments.join("/");
  const base = bucketDir(bucket);
  const abs = resolve(base, rel);
  if (abs !== base && !abs.startsWith(base + sep)) throw new StorageError(400, "Invalid path");
  return { rel, abs };
}

export function contentTypeOf(path: string): string {
  return mime.lookup(path) || "application/octet-stream";
}

export interface FileInfo {
  name: string;
  path: string;
  size: number;
  contentType: string;
  modifiedAt: Date;
}

export interface FolderInfo {
  name: string;
  path: string;
}

export async function createBucketDir(bucket: string) {
  await mkdir(bucketDir(bucket), { recursive: true });
}

export async function deleteBucketDir(bucket: string) {
  await rm(bucketDir(bucket), { recursive: true, force: true });
}

/** Write a stream to a file atomically (temp file, then rename). */
export async function writeFile(
  bucket: string,
  path: string,
  body: Readable,
  { overwrite = true, autoRename = false } = {},
): Promise<FileInfo> {
  let { rel, abs } = resolvePath(bucket, path);

  const existing = await stat(abs).catch(() => null);
  if (existing?.isDirectory()) throw new StorageError(409, `"${rel}" is a folder`);
  if (existing && !overwrite) {
    if (!autoRename) throw new StorageError(409, `"${rel}" already exists`);
    ({ rel, abs } = await freeName(bucket, rel));
  }

  await mkdir(dirname(abs), { recursive: true }).catch((err) => {
    if (err.code === "EEXIST" || err.code === "ENOTDIR") throw new StorageError(409, "A file is in the way of that folder path");
    throw err;
  });
  await mkdir(tmpDir, { recursive: true });
  const tmp = join(tmpDir, `${Date.now()}-${randomBytes(6).toString("hex")}`);

  let bytes = 0;
  const limit = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      if (bytes > config.storage.maxUploadBytes) {
        cb(new StorageError(413, `File is larger than the ${config.storage.maxUploadBytes / 1024 / 1024} MB limit`));
      } else cb(null, chunk);
    },
  });

  try {
    await pipeline(body, limit, createWriteStream(tmp, { mode: 0o640 }));
    if ((body as { truncated?: boolean }).truncated) {
      throw new StorageError(413, `File is larger than the ${config.storage.maxUploadBytes / 1024 / 1024} MB limit`);
    }
    await rename(tmp, abs);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }

  const st = await stat(abs);
  return { name: basename(rel), path: rel, size: st.size, contentType: contentTypeOf(rel), modifiedAt: st.mtime };
}

/** "photo.png" -> "photo (1).png", "photo (2).png", ... */
async function freeName(bucket: string, rel: string) {
  const ext = extname(rel);
  const stem = rel.slice(0, rel.length - ext.length);
  for (let i = 1; i < 10_000; i++) {
    const candidate = resolvePath(bucket, `${stem} (${i})${ext}`);
    if (!(await stat(candidate.abs).catch(() => null))) return candidate;
  }
  throw new StorageError(409, "Could not find a free file name");
}

export async function list(bucket: string, prefix: string) {
  const { rel, abs } = resolvePath(bucket, prefix, { allowRoot: true });
  const st = await stat(abs).catch(() => null);
  if (!st?.isDirectory()) throw new StorageError(404, "Folder not found");

  const entries = await readdir(abs, { withFileTypes: true });
  const folders: FolderInfo[] = [];
  const files: FileInfo[] = [];
  await Promise.all(
    entries.map(async (e) => {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) folders.push({ name: e.name, path });
      else if (e.isFile()) {
        const s = await stat(join(abs, e.name));
        files.push({ name: e.name, path, size: s.size, contentType: contentTypeOf(e.name), modifiedAt: s.mtime });
      }
    }),
  );
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true });
  return { prefix: rel, folders: folders.sort(byName), files: files.sort(byName) };
}

export async function statFile(bucket: string, path: string): Promise<FileInfo> {
  const { rel, abs } = resolvePath(bucket, path);
  const st = await stat(abs).catch(() => null);
  if (!st?.isFile()) throw new StorageError(404, "File not found");
  return { name: basename(rel), path: rel, size: st.size, contentType: contentTypeOf(rel), modifiedAt: st.mtime };
}

export async function makeFolder(bucket: string, path: string): Promise<FolderInfo> {
  const { rel, abs } = resolvePath(bucket, path);
  try {
    await mkdir(abs, { recursive: true });
  } catch (err: any) {
    if (err.code === "EEXIST" || err.code === "ENOTDIR") throw new StorageError(409, "A file with that name already exists");
    throw err;
  }
  return { name: basename(rel), path: rel };
}

export async function remove(bucket: string, path: string, recursive: boolean) {
  const { abs } = resolvePath(bucket, path);
  const st = await stat(abs).catch(() => null);
  if (!st) throw new StorageError(404, "Not found");
  if (st.isDirectory()) {
    if (recursive) await rm(abs, { recursive: true, force: true });
    else
      await rmdir(abs).catch((err) => {
        if (err.code === "ENOTEMPTY") throw new StorageError(409, "Folder is not empty (use recursive=true)");
        throw err;
      });
  } else await unlink(abs);
}

export async function move(bucket: string, from: string, to: string) {
  const src = resolvePath(bucket, from);
  const dst = resolvePath(bucket, to);
  if (!(await stat(src.abs).catch(() => null))) throw new StorageError(404, "Source not found");
  if (await stat(dst.abs).catch(() => null)) throw new StorageError(409, `"${dst.rel}" already exists`);
  if (dst.abs.startsWith(src.abs + sep)) throw new StorageError(400, "Cannot move a folder into itself");
  await mkdir(dirname(dst.abs), { recursive: true });
  await rename(src.abs, dst.abs);
  return { from: src.rel, to: dst.rel };
}

export async function usage(bucket: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const walk = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) {
        files++;
        bytes += (await stat(p)).size;
      }
    }
  };
  await walk(bucketDir(bucket));
  return { files, bytes };
}

// ---------- signed URLs (temporary links to private files) ----------

function signature(key: string, bucket: string, path: string, expires: number): string {
  return createHmac("sha256", key).update(`${bucket}\n${path}\n${expires}`).digest("base64url");
}

export function signPath(key: string, bucket: string, path: string, expiresInSeconds: number) {
  const expires = Math.floor(Date.now() / 1000) + expiresInSeconds;
  return { expires, signature: signature(key, bucket, path, expires) };
}

export function verifySignature(key: string, bucket: string, path: string, expires: string, sig: string): boolean {
  const exp = Number(expires);
  if (!Number.isInteger(exp) || exp < Date.now() / 1000) return false;
  const a = Buffer.from(signature(key, bucket, path, exp));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** URL-encode each path segment but keep the slashes. */
export function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

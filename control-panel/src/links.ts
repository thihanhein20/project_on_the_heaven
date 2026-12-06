/**
 * Link with phone: a browser views an app's encrypted data after the owner approves it on their phone.
 *
 *  1. The viewer page makes a one-time P-256 key pair and asks for a link (dashboard session).
 *  2. The phone scans the link's QR code (link id + the browser's public key) and approves it with the
 *     app user's own key. It sends the data key sealed to the browser's public key.
 *  3. The viewer gets the sealed key, opens it in the page, and reads that app user's documents
 *     through a read-only grant that ends after a few minutes.
 *
 * Heaven never sees a data key: it only passes the sealed blob along. Links and grants live in memory
 * only (Heaven runs one dashboard process), so a restart ends them all and nothing sealed is ever written
 * to disk. Never log a sealed key or put one in the Activity history.
 */
import { createHash, ECDH, randomBytes } from "node:crypto";

export const LINK_TTL_MS = 2 * 60_000;
export const GRANT_DEFAULT_SECONDS = 15 * 60;
export const GRANT_MIN_SECONDS = 60;
export const GRANT_MAX_SECONDS = 60 * 60;
/** Finished links are kept a little longer, so the viewer can still show what happened. */
const KEEP_FINISHED_MS = 10 * 60_000;
const MAX_LINKS = 2000;

export type LinkStatus = "waiting" | "approved" | "denied" | "expired" | "ended" | "revoked";
export const SCOPES = ["read"] as const;
export type Scope = (typeof SCOPES)[number];

export interface Grant {
  appUserId: string;
  appUserLabel: string | null;
  scope: Scope;
  /** Base64 of the phone's one-time P-256 public key (65 bytes, uncompressed). */
  ephemeralPublicKey: string;
  /** Base64 of nonce ‖ ciphertext ‖ tag: the data key, sealed for the browser. Emptied when the grant ends. */
  sealedKey: string;
  approvedAt: Date;
  expiresAt: Date;
  lastReadAt: Date | null;
}

export interface Link {
  id: string;
  appId: string;
  appName: string;
  /** SHA-256 of the dashboard session cookie that asked: only that session may use the link. */
  sessionHash: string;
  account: { id: string; email: string; name: string };
  /** Base64url of the browser's P-256 public key (65 bytes, uncompressed). */
  publicKey: string;
  createdAt: Date;
  expiresAt: Date;
  ip: string;
  userAgent: string;
  status: LinkStatus;
  endedAt: Date | null;
  grant: Grant | null;
}

const links = new Map<string, Link>();

// ---------- link ids: 10 characters of Crockford base32 (50 bits), shown as XXXXX-XXXXX ----------

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function newLinkId(): string {
  const bytes = randomBytes(10);
  return [...bytes].map((b) => ALPHABET[b & 31]).join("");
}

/** Accepts what a person types: any case, dashes and spaces, O for 0 and I or L for 1. */
export function normalizeLinkId(input: string): string | null {
  const s = input.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return /^[0-9A-HJKMNP-TV-Z]{10}$/.test(s) ? s : null;
}

export const displayLinkId = (id: string) => `${id.slice(0, 5)}-${id.slice(5)}`;

// ---------- keys ----------

/** Decodes base64 or base64url; null when it isn't. */
export function decodeBase64(s: string): Buffer | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return null;
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/** A P-256 public key: 65 bytes, uncompressed (0x04 ‖ X ‖ Y), and a point on the curve. */
export function validPublicKey(s: string): Buffer | null {
  const raw = decodeBase64(s);
  if (!raw || raw.length !== 65 || raw[0] !== 4) return null;
  try {
    ECDH.convertKey(raw, "prime256v1", undefined, undefined, "uncompressed");
    return raw;
  } catch {
    return null;
  }
}

/** Six digits both screens show, so a person can see that the phone has this browser's key. */
export function checkCode(publicKeyRaw: Uint8Array): string {
  const n = createHash("sha256").update(publicKeyRaw).digest().readUInt32BE(0) % 1_000_000;
  return String(n).padStart(6, "0");
}

/** What the QR code holds. */
export function linkUri(host: string, link: Link): string {
  const q = new URLSearchParams({ server: host, app: link.appName, link: link.id, scope: "read", key: link.publicKey });
  return `heaven-link:v1?${q}`;
}

// ---------- the store ----------

export class LinkLimitError extends Error {}

export function createLink(input: Omit<Link, "id" | "createdAt" | "expiresAt" | "status" | "endedAt" | "grant">): Link {
  sweepFinished();
  if (links.size >= MAX_LINKS) throw new LinkLimitError("Too many open links, try again in a few minutes");
  let id = newLinkId();
  while (links.has(id)) id = newLinkId();
  const now = new Date();
  const link: Link = { ...input, id, createdAt: now, expiresAt: new Date(now.getTime() + LINK_TTL_MS), status: "waiting", endedAt: null, grant: null };
  links.set(id, link);
  return link;
}

export const getLink = (id: string): Link | null => links.get(id) ?? null;

/** Applies expiry: a waiting link after 2 minutes, a grant at its end. Returns true when this call ended it. */
export function expireIfDue(link: Link, now = Date.now()): boolean {
  if (link.status === "waiting" && link.expiresAt.getTime() <= now) {
    finish(link, "expired");
    return true;
  }
  if (link.status === "approved" && link.grant && link.grant.expiresAt.getTime() <= now) {
    finish(link, "expired");
    return true;
  }
  return false;
}

/** Ends a link for good and forgets the sealed key. */
export function finish(link: Link, status: Exclude<LinkStatus, "waiting" | "approved">): void {
  link.status = status;
  link.endedAt = new Date();
  if (link.grant) {
    link.grant.sealedKey = "";
    link.grant.ephemeralPublicKey = "";
  }
}

export function approve(link: Link, grant: Omit<Grant, "approvedAt" | "expiresAt" | "lastReadAt">, seconds: number): Grant {
  const now = new Date();
  link.grant = { ...grant, approvedAt: now, expiresAt: new Date(now.getTime() + seconds * 1000), lastReadAt: null };
  link.status = "approved";
  return link.grant;
}

export const isActive = (link: Link) => link.status === "approved" && !!link.grant && link.grant.expiresAt.getTime() > Date.now();

/** Every link, for the sweeper and the lists. */
export const allLinks = (): Link[] => [...links.values()];

export function linksOfSession(sessionHash: string): Link[] {
  return allLinks().filter((l) => l.sessionHash === sessionHash);
}

function sweepFinished(now = Date.now()): void {
  for (const [id, l] of links) {
    if (l.endedAt && now - l.endedAt.getTime() > KEEP_FINISHED_MS) links.delete(id);
  }
}

/** Removes finished links; the caller records expiries. Returns the links this call expired. */
export function sweep(now = Date.now()): Link[] {
  const expired = allLinks().filter((l) => expireIfDue(l, now));
  sweepFinished(now);
  return expired;
}

/** For tests. */
export function clearLinks(): void {
  links.clear();
}

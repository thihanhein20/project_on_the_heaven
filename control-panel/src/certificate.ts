import { config } from "./config.js";

/**
 * Which TLS certificate PostgreSQL, MongoDB and Redis use, as written by infra/certs/generate.sh:
 *  - "public":      Caddy's certificate for the dashboard domain (Let's Encrypt). Apps verify it like a website.
 *  - "local":       Caddy's own local authority (localhost installs). Not trusted outside this server.
 *  - "self-signed": made by the server itself. Encrypts, but apps can't verify it.
 */
export type CertKind = "public" | "local" | "self-signed";

export interface DbCertificate {
  kind: CertKind;
  /** "Let's Encrypt", "ZeroSSL", "Caddy local" or "self-signed". */
  issuer: string;
  /** The name on the certificate. */
  host: string;
  /** ISO time. */
  expires: string;
  fingerprint: string;
}

const KINDS: CertKind[] = ["public", "local", "self-signed"];

/** Reads the key=value lines of the status file; null when it is incomplete. */
export function parseCertInfo(text: string): DbCertificate | null {
  const v: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) v[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  if (!KINDS.includes(v.kind as CertKind) || !v.host || !v.fingerprint) return null;
  return { kind: v.kind as CertKind, issuer: v.issuer ?? "", host: v.host, expires: v.expires ?? "", fingerprint: v.fingerprint };
}

let current: DbCertificate | null = null;

export const dbCertificate = (): DbCertificate | null => current;
export function setDbCertificate(c: DbCertificate | null): void {
  current = c;
}

/** Apps can verify the certificate, so the connection strings ask them to. */
export const verifiable = (c: DbCertificate | null = current): boolean => c?.kind === "public";

/** Where apps on the internet connect: the name on a verifiable certificate (it must match), else PUBLIC_HOST. */
export const externalHost = (c: DbCertificate | null = current): string => (c && verifiable(c) ? c.host : config.publicHost);

/** The TLS part of the "from the internet" connection strings. */
export function tlsParams(c: DbCertificate | null = current): { postgres: string; mongo: string } {
  return verifiable(c)
    ? { postgres: "sslmode=verify-full", mongo: "tls=true" }
    : { postgres: "sslmode=require", mongo: "tls=true&tlsAllowInvalidCertificates=true" };
}

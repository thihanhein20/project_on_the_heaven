/**
 * What an app on a phone does, with WebCrypto: encrypt records before saving them, and seal the data key
 * for a browser that asked for a link. Used by the unit, integration and browser tests.
 */
import { fromBase64, linkAad, linkKey, toBase64 } from "../public/viewer/viewer.js";

const enc = new TextEncoder();

/** AES-256-GCM with AAD = aadPrefix + documentId; returns the stored form {v, kid, enc}. */
export async function encryptRecord(rawKey: Uint8Array<ArrayBuffer>, aadPrefix: string, documentId: string, value: unknown, iv: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(12))) {
  const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aadPrefix + documentId) }, key, enc.encode(JSON.stringify(value))));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return { v: 1, kid: "00000000", enc: toBase64(out) };
}

/** Seals {"v":1,"key","aadPrefix"} for the browser's public key (from the QR code). */
export async function sealForBrowser(opts: { browserPublicKey: string; linkId: string; app: string; scope: string; rawKey: Uint8Array<ArrayBuffer>; aadPrefix: string }) {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const key = await linkKey(pair.privateKey, fromBase64(opts.browserPublicKey), opts.linkId, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = enc.encode(JSON.stringify({ v: 1, key: toBase64(opts.rawKey), aadPrefix: opts.aadPrefix }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: linkAad(opts.linkId, opts.app, opts.scope) }, key, payload));
  const out = new Uint8Array(12 + sealed.length);
  out.set(iv);
  out.set(sealed, 12);
  return {
    ephemeralPublicKey: toBase64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    sealedKey: toBase64(out),
  };
}

/** Reads the query of a heaven-link:v1?... QR code. */
export function parseLinkUri(uri: string): Record<string, string> {
  if (!uri.startsWith("heaven-link:v1?")) throw new Error(`not a link: ${uri}`);
  return Object.fromEntries(new URLSearchParams(uri.slice("heaven-link:v1?".length)));
}

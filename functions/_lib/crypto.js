// Shared Web Crypto helpers for msv-signal-validator Cloudflare Pages Functions.
// Runs on the Cloudflare Edge (Workers runtime). No secrets are ever logged.

export const ENC = new TextEncoder();
export const DEC = new TextDecoder();

function hex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// SHA-256 digest (hex) – used for token/session hashing.
export async function sha256Hex(input) {
  const buf = await crypto.subtle.digest("SHA-256", ENC.encode(input));
  return hex(buf);
}

// Secure random hex string (len bytes).
export function randomHex(len) {
  return hex(crypto.getRandomValues(new Uint8Array(len)));
}

// PBKDF2-SHA256 password hash (iterations default 100,000).
// Returns a hex-encoded 256-bit derived key.
export async function pbkdf2Hash(password, salt, iterations = 100000) {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    ENC.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  const derived = await crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"]
  );
  const raw = await crypto.subtle.exportKey("raw", derived);
  return hex(raw);
}

// Timing-safe comparison of two strings (equal length required is handled internally).
export async function constantTimeCompare(a, b) {
  if (a === undefined || b === undefined) return false;
  const sa = String(a);
  const sb = String(b);
  if (sa.length !== sb.length) return false;
  let result = 0;
  for (let i = 0; i < sa.length; i++) {
    result |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return result === 0;
}

// ISO-8601 UTC timestamp.
export function nowIso() {
  return new Date().toISOString();
}

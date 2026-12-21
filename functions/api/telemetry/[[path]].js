import { sha256Hex, nowIso } from "../../_lib/crypto.js";
import { dbFirst } from "../../_lib/db.js";

const DEFAULT_UPSTREAM = "https://coinbase-bot.fly.dev";
const COOKIE_OPTS = "HttpOnly; Secure; SameSite=Lax; Path=/";

// Upstream paths: role enforcement happens on the backend (signed Bearer token
// or forwarded verified identity). The BFF only decides *which* credentials to
// forward: a valid msv_session cookie (verified user identity) wins, otherwise
// a client-supplied Bearer token is passed through verbatim, and with neither
// the request is rejected with 401 (no server-side token fallback).

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      "Pragma": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function getSessionId(request) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)msv_session=([^;]+)/);
  return match ? match[1] : null;
}

function getBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (/^Bearer\s+/i.test(auth)) return auth.trim().slice(7);
  return null;
}

// Open-signal alert feeds and subscription/alert preference endpoints are
// Pro/Admin-only. Enforce this at the edge too (defense-in-depth alongside the
// upstream backend guard) so DevTools/API calls cannot bypass the UI lock.
const ALERT_PREF_SEGMENTS = new Set([
  "alerts",
  "notifications",
  "preferences",
  "prefs",
  "open-signals",
  "live-signals",
]);
function isAlertOrPrefPath(rawPath) {
  let raw = String(rawPath || "");
  // Decode repeatedly (bounded) so double-encoded separators cannot hide a
  // protected segment from the gate.
  for (let i = 0; i < 3; i++) {
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded === raw) break;
      raw = decoded;
    } catch (e) {
      break; // Keep the last decodable form and check it as-is.
    }
  }
  const p = raw
    .replace(/^\/+|\/+$/g, "")
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .toLowerCase();
  if (!p) return false;
  if (p === "signals/live" || p.startsWith("signals/live/")) return true;
  if (p === "signals/open" || p.startsWith("signals/open/")) return true;
  if (p === "signals/alerts" || p.startsWith("signals/alerts/")) return true;
  // Preferences/alerts/notifications endpoints (e.g. /api/preferences,
  // /api/alerts) are Pro/Admin-only even if not yet implemented upstream.
  if (p === "preferences" || p.startsWith("preferences/")) return true;
  if (p === "alerts" || p.startsWith("alerts/")) return true;
  return p.split("/").some((seg) => ALERT_PREF_SEGMENTS.has(seg));
}
function isPrivilegedRole(role) {
  const r = String(role || "").trim().toLowerCase();
  return r === "admin" || r === "pro";
}
// Unsigned payload claim used only to fast-reject clearly Free/Viewer tokens;
// positive authorization is always re-verified by the upstream backend.
function tokenClaimedRole(token) {
  const parts = String(token || "").split("|");
  if (parts.length !== 4) return "";
  return String(parts[2] || "").trim().toLowerCase();
}

// Validate session cookie against D1. Returns {email, role} or null.
async function validateSession(env, sessionId) {
  if (!sessionId) return null;
  const tokenHash = await sha256Hex(sessionId);
  const session = await dbFirst(
    env.DB,
    "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?",
    [tokenHash, nowIso()]
  );
  if (!session) return null;
  const user = await dbFirst(env.DB, "SELECT email, role, email_verified FROM users WHERE id = ?", [
    session.user_id,
  ]);
  if (!user || user.email_verified !== 1) return null;
  return { email: user.email, role: user.role };
}

// HMAC-SHA256 hex signature used to cryptographically bind the forwarded user identity.
async function hmacSignHex(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function onRequest(context) {
  const { request, env } = context;
  // Cloudflare catch-all routes pass the splat as an array; normalize to a path.
  const rawPath = context.params.path;
  const path = Array.isArray(rawPath) ? rawPath.join("/") : (rawPath || "");
  const url = new URL(request.url);

  // Streaming telemetry is retired: short-circuit at the edge so no client or
  // bot can hold a long-lived connection open through the BFF proxy.
  if (path === "stream") {
    return json({ error: "stream_disabled" }, 410);
  }

  const sessionId = getSessionId(request);
  const clientToken = getBearerToken(request);
  const session = await validateSession(env, sessionId);

  // Pro/Admin gate for alert feeds and preference endpoints.
  if (isAlertOrPrefPath(path)) {
    if (session) {
      if (!isPrivilegedRole(session.role)) {
        return json(
          { error: "forbidden", detail: "Pro or Admin subscription required." },
          403
        );
      }
    } else if (clientToken) {
      const claimed = tokenClaimedRole(clientToken);
      if (claimed && !isPrivilegedRole(claimed)) {
        return json(
          { error: "forbidden", detail: "Pro or Admin subscription required." },
          403
        );
      }
      // Unknown/malformed tokens are still verified by the upstream backend.
    }
  }

  const upstreamBase = String(env.TELEMETRY_UPSTREAM_URL || DEFAULT_UPSTREAM).replace(/\/+$/, "");
  const upstreamUrl = `${upstreamBase}/api/${path}${url.search}`;

  const headers = new Headers();

  // Forward the original client IP so the backend's per-IP rate limiting applies correctly.
  const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";
  if (clientIp) {
    headers.set("Fly-Client-IP", clientIp);
  }

  if (session) {
    // 1. Cloudflare BFF admin session (existing flow): sign forwarded identity
    // with the server secret; backend's X-Auth-* verification overrides the
    // role to admin. Authorization uses the legacy TELEMETRY_API_TOKEN.
    const token = env.TELEMETRY_API_TOKEN;
    if (!token) {
      return json({ error: "telemetry_not_configured", message: "Telemetry backend not configured." }, 503);
    }
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signaturePayload = `${session.email}|${session.role}|${timestamp}`;
    const signature = await hmacSignHex(token, signaturePayload);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("X-Auth-Verified", "true");
    headers.set("X-Auth-User-Email", session.email);
    headers.set("X-Auth-User-Role", session.role);
    headers.set("X-Auth-Timestamp", timestamp);
    headers.set("X-Auth-Signature", signature);
  } else if (clientToken) {
    // 2. Client-supplied signed session token (Pro): pass through verbatim so
    // the backend verifies the HMAC and enforces the token's role. Never trust
    // roles from the browser; the backend re-verifies everything.
    headers.set("Authorization", `Bearer ${clientToken}`);
  } else {
    // 3. No client identity (no msv_session cookie, no Bearer token): deny.
    // Do NOT fall back to the server-side TELEMETRY_API_TOKEN — that would
    // leak database data to anonymous visitors.
    return json({ error: "unauthenticated", message: "Authentication required." }, 401);
  }

  const upstreamReq = new Request(upstreamUrl, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? null : request.body,
    redirect: "manual",
  });

  let upstreamRes;
  try {
    upstreamRes = await fetch(upstreamReq);
  } catch (err) {
    return json({ error: "upstream_unreachable", message: err.message }, 502);
  }

  // Pass the REST response through unchanged (status/body) with hardening
  // headers. Same-origin Pages requests never need a wildcard CORS header.
  const responseHeaders = new Headers(upstreamRes.headers);
  responseHeaders.delete("Access-Control-Allow-Origin");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  responseHeaders.set("Cache-Control", "private, no-store");
  responseHeaders.set("Pragma", "no-cache");
  responseHeaders.set("Referrer-Policy", "strict-origin-when-cross-origin");

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: responseHeaders,
  });
}

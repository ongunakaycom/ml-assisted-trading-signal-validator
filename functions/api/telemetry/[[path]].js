import { sha256Hex, nowIso } from "../../_lib/crypto.js";
import { dbFirst } from "../../_lib/db.js";

const DEFAULT_UPSTREAM = "https://coinbase-bot.fly.dev";
const COOKIE_OPTS = "HttpOnly; Secure; SameSite=Lax; Path=/";

// Upstream paths that require the admin role (all telemetry serves admin dashboard data).
const ADMIN_PATHS = new Set([
  "overview",
  "signals/live",
  "trades",
  "funnel",
  "logs/recent",
]);

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function getSessionId(request) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)msv_session=([^;]+)/);
  return match ? match[1] : null;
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

  // 1. Enforce valid, non-expired session with email_verified === 1.
  const sessionId = getSessionId(request);
  const user = await validateSession(env, sessionId);
  if (!user) {
    return json({ error: "unauthenticated", message: "Valid session required." }, 401);
  }

  // 2. Role check: admin required for telemetry endpoints.
  if (ADMIN_PATHS.has(path) && user.role !== "admin") {
    return json({ error: "forbidden", message: "Admin role required." }, 403);
  }

  // 3. Upstream token must be configured on the Edge (never exposed to browser).
  const token = env.TELEMETRY_API_TOKEN;
  if (!token) {
    return json({ error: "telemetry_not_configured", message: "Telemetry backend not configured." }, 503);
  }

  // 4. Sign forwarded user identity (HMAC-SHA256 so backend can verify it).
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signaturePayload = `${user.email}|${user.role}|${timestamp}`;
  const signature = await hmacSignHex(token, signaturePayload);

  // 5. Build upstream URL: /api/telemetry/<path> → <upstream>/api/<path>
  const upstreamBase = String(env.TELEMETRY_UPSTREAM_URL || DEFAULT_UPSTREAM).replace(/\/+$/, "");
  const upstreamUrl = `${upstreamBase}/api/${path}${url.search}`;

  const headers = new Headers();
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("X-Auth-Verified", "true");
  headers.set("X-Auth-User-Email", user.email);
  headers.set("X-Auth-User-Role", user.role);
  headers.set("X-Auth-Timestamp", timestamp);
  headers.set("X-Auth-Signature", signature);

  // Forward the original client IP so the backend's per-IP rate limiting applies correctly.
  const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";
  if (clientIp) {
    headers.set("Fly-Client-IP", clientIp);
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

  // Pass the REST response through unchanged.
  const responseHeaders = new Headers(upstreamRes.headers);
  responseHeaders.set("Access-Control-Allow-Origin", "*"); // same-origin Pages; harmless
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  responseHeaders.set("Cache-Control", "no-store");

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: responseHeaders,
  });
}

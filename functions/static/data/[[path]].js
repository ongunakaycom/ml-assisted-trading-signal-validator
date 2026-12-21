import { sha256Hex, nowIso } from "../../_lib/crypto.js";
import { dbFirst } from "../../_lib/db.js";

const DEFAULT_UPSTREAM = "https://coinbase-bot.fly.dev";

// Static JSON snapshots that contain Pro-only data (live open signals, ML
// analysis, gate funnel, whitelist). Public closed-trade/summary snapshots are
// passed through untouched.
const PROTECTED_FILES = new Set([
  "open_trades.json",
  "active_signals.json",
  "ml_analysis.json",
  "funnel.json",
  "whitelist.json",
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      "Pragma": "no-cache",
      "X-Content-Type-Options": "nosniff",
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

// Validate the D1 session cookie. Only verified Admin/Pro sessions may read
// protected snapshots (viewer/free cookie sessions are rejected).
async function validateProSession(env, sessionId) {
  if (!sessionId || !env.DB) return null;
  const tokenHash = await sha256Hex(sessionId);
  const session = await dbFirst(
    env.DB,
    "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?",
    [tokenHash, nowIso()]
  );
  if (!session) return null;
  const user = await dbFirst(
    env.DB,
    "SELECT role, email_verified FROM users WHERE id = ?",
    [session.user_id]
  );
  if (!user || user.email_verified !== 1) return null;
  const role = String(user.role || "").toLowerCase();
  return role === "admin" || role === "pro" ? { role } : null;
}

// Verify a Telegram-issued signed Bearer token by asking the backend for the
// caller's subscription state. Only active Pro/Admin tokens are accepted.
async function verifyProToken(request, env) {
  const token = getBearerToken(request);
  if (!token) return false;
  const upstreamBase = String(env.TELEMETRY_UPSTREAM_URL || DEFAULT_UPSTREAM).replace(/\/+$/, "");
  try {
    const res = await fetch(`${upstreamBase}/api/auth/subscription`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!res.ok) return false;
    const data = await res.json();
    const role = String(data.role || "").toLowerCase();
    if (data.status !== "active") return false;
    return role === "pro" || role === "admin" || data.is_admin === true;
  } catch (err) {
    return false;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const rawPath = context.params.path;
  const parts = Array.isArray(rawPath) ? rawPath : String(rawPath || "").split("/");
  const name = parts[parts.length - 1] || "";

  if (!PROTECTED_FILES.has(name)) {
    return context.next();
  }

  const session = await validateProSession(env, getSessionId(request));
  let authorized = !!session;
  if (!authorized) authorized = await verifyProToken(request, env);

  if (!authorized) {
    const hasCreds = !!(getSessionId(request) || getBearerToken(request));
    return json(
      {
        error: hasCreds ? "forbidden" : "unauthenticated",
        message: hasCreds
          ? "Pro or Admin access is required for this resource."
          : "Authentication required.",
      },
      hasCreds ? 403 : 401
    );
  }

  const res = await context.next();
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("Vary", "Cookie, Authorization");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

import { sha256Hex, nowIso } from "../../_lib/crypto.js";
import { dbFirst, dbRun } from "../../_lib/db.js";

const COOKIE_OPTS = "HttpOnly; Secure; SameSite=Lax; Path=/";
const API_HEADERS = {
  "Cache-Control": "private, no-store",
  "Pragma": "no-cache",
  "X-Content-Type-Options": "nosniff",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...API_HEADERS, ...extraHeaders },
  });
}

function getSessionId(request) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)msv_session=([^;]+)/);
  return match ? match[1] : null;
}

// Validate session cookie against D1. Returns {user, session} or null.
async function validateSession(env, sessionId) {
  if (!sessionId) return null;
  const tokenHash = await sha256Hex(sessionId);
  const session = await dbFirst(
    env.DB,
    "SELECT id, user_id, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?",
    [tokenHash, nowIso()]
  );
  if (!session) return null;
  const user = await dbFirst(env.DB, "SELECT id, email, role, email_verified, display_name, avatar_url FROM users WHERE id = ?", [
    session.user_id,
  ]);
  if (!user || user.email_verified !== 1) return null;
  return { user, session };
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const sessionId = getSessionId(request);
  const authenticated = await validateSession(env, sessionId);

  if (!authenticated) {
    return json({ error: "unauthenticated", message: "No valid session." }, 401);
  }

  const { user } = authenticated;
  const role = String(user.role || "viewer").toLowerCase();
  const privileged = role === "admin" || role === "pro";
  return json({
    authenticated: true,
    user: {
      id: user.id,
      email: user.email,
      uid: user.id.slice(0, 8).toUpperCase(),
      role,
      subscription: privileged ? "pro" : "free",
      hasVipAccess: privileged,
      is_admin: role === "admin",
      email_verified: user.email_verified,
      display_name: user.display_name || user.email,
      avatar_url: user.avatar_url,
    },
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const sessionId = getSessionId(request);

  if (sessionId) {
    const tokenHash = await sha256Hex(sessionId);
    await dbRun(env.DB, "DELETE FROM sessions WHERE token_hash = ?", [tokenHash]);
    await dbRun(env.DB, "INSERT INTO audit_logs (user_id, email, action, ip, created_at) VALUES (?, ?, 'logout', ?, ?)", [
      null,
      null,
      context.request.headers.get("CF-Connecting-IP") || "unknown",
      nowIso(),
    ]);
  }

  return new Response(null, {
    status: 204,
    headers: {
      ...API_HEADERS,
      "Set-Cookie": `msv_session=; Max-Age=0; ${COOKIE_OPTS}`,
    },
  });
}

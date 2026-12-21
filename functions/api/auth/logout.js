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

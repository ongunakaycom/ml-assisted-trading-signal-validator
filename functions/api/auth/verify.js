import { sha256Hex, constantTimeCompare, nowIso } from "../../_lib/crypto.js";
import { dbGet, dbFirst, dbRun, dbTransaction } from "../../_lib/db.js";

const API_HEADERS = {
  "Cache-Control": "private, no-store",
  "Pragma": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const token = url.searchParams.get("token") || "";

  if (!token) {
    return new Response("Missing verification token.", { status: 400, headers: API_HEADERS });
  }

  try {
    const tokenHash = await sha256Hex(token);
    const row = await dbFirst(env.DB, "SELECT id, user_id, expires_at, used_at FROM email_verifications WHERE token_hash = ?", [tokenHash]);

    if (!row) {
      return new Response("Invalid or expired verification token.", { status: 400, headers: API_HEADERS });
    }
    if (row.used_at) {
      return new Response("Verification token already used.", { status: 400, headers: API_HEADERS });
    }
    if (new Date(row.expires_at) < new Date()) {
      return new Response("Verification token has expired.", { status: 410, headers: API_HEADERS });
    }

    const now = nowIso();
    await dbTransaction(env.DB, [
      { sql: "UPDATE email_verifications SET used_at = ? WHERE id = ?", params: [now, row.id] },
      { sql: "UPDATE users SET email_verified = 1 WHERE id = ?", params: [row.user_id] },
    ]);

    await dbRun(env.DB, "INSERT INTO audit_logs (user_id, email, action, ip, created_at) VALUES (?, ?, 'verify_email', ?, ?)", [
      row.user_id,
      null,
      context.request.headers.get("CF-Connecting-IP") || "unknown",
      now,
    ]);

    // Redirect to login with verified flag.
    const redirectUrl = `${env.PUBLIC_ORIGIN || ""}/login?verified=1`;
    return new Response(null, {
      status: 302,
      headers: { Location: redirectUrl, ...API_HEADERS },
    });
  } catch (err) {
    return new Response("Verification failed.", { status: 500, headers: API_HEADERS });
  }
}

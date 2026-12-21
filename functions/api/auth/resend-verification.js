import { sha256Hex, randomHex, nowIso } from "../../_lib/crypto.js";
import { dbFirst, dbRun, dbTransaction } from "../../_lib/db.js";
import { sendGmailMessage, verificationEmailBody } from "../../_lib/email.js";

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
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

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const body = await request.json().catch(() => null);
    const email = ((body && body.email) || "").trim().toLowerCase();

    // Always respond generically to avoid account enumeration.
    const genericOk = json({
      ok: true,
      message: "If an unverified account exists for that email, a new verification link has been sent.",
    });

    if (!email) return genericOk;

    const user = await dbFirst(env.DB, "SELECT id, email, email_verified FROM users WHERE email = ?", [email]);
    if (!user || user.email_verified === 1) return genericOk;

    // Invalidate any outstanding tokens, then issue a fresh one.
    const verifyToken = randomHex(32);
    const tokenHash = await sha256Hex(verifyToken);
    const expiresAt = new Date(Date.now() + VERIFY_TTL_MS).toISOString();

    await dbTransaction(env.DB, [
      { sql: "UPDATE email_verifications SET used_at = ? WHERE user_id = ? AND used_at IS NULL", params: [nowIso(), user.id] },
      {
        sql: "INSERT INTO email_verifications (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)",
        params: [randomHex(16), user.id, tokenHash, expiresAt],
      },
    ]);

    try {
      const baseOrigin = String(env.PUBLIC_ORIGIN || "").replace(/\/+$/, "");
      const verifyUrl = `${baseOrigin}/api/auth/verify?token=${verifyToken}`;
      const bodyText = verificationEmailBody(email, verifyUrl);
      await sendGmailMessage(env, email, "Verify your email address", bodyText);
    } catch (e) {
      // Email service may not be configured yet; still return generic OK.
    }

    await dbRun(env.DB, "INSERT INTO audit_logs (user_id, email, action, ip, created_at) VALUES (?, ?, 'resend_verification', ?, ?)", [
      user.id,
      email,
      context.request.headers.get("CF-Connecting-IP") || "unknown",
      nowIso(),
    ]);

    return genericOk;
  } catch (err) {
    return json({ error: "server_error", message: "Could not process request." }, 500);
  }
}

export async function onRequestGet() {
  return json({ error: "method_not_allowed", message: "Use POST to resend verification." }, 405);
}

import { sha256Hex, randomHex, pbkdf2Hash, constantTimeCompare, nowIso } from "../../_lib/crypto.js";
import { dbGet, dbFirst, dbRun, dbTransaction } from "../../_lib/db.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const REMEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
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

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const body = await request.json().catch(() => null);
    const email = (body.email || "").trim().toLowerCase();
    const password = body.password || "";
    const rememberMe = body.remember_me === true;

    if (!email || !password) {
      return json({ error: "missing_credentials", message: "Email and password are required." }, 400);
    }

    const user = await dbFirst(
      env.DB,
      "SELECT id, email, password_hash, password_salt, role, email_verified, display_name, avatar_url FROM users WHERE email = ?",
      [email]
    );
    if (!user) {
      return json({ error: "invalid_credentials", message: "Invalid email or password." }, 401);
    }

    if (!user.password_hash || !user.password_salt) {
      return json({ error: "no_password", message: "This account uses Google sign-in. Please use Google OAuth." }, 401);
    }

    const salt = new Uint8Array(user.password_salt.split(",").map(Number));
    const expectedHash = await pbkdf2Hash(password, salt);
    if (!(await constantTimeCompare(expectedHash, user.password_hash))) {
      return json({ error: "invalid_credentials", message: "Invalid email or password." }, 401);
    }

    // HARD GATE: email must be verified before issuing a dashboard session.
    if (user.email_verified !== 1) {
      return json(
        { error: "email_not_verified", message: "Please verify your email before logging in." },
        403
      );
    }

    // Create session.
    const sessionId = randomHex(32);
    const tokenHash = await sha256Hex(sessionId);
    const ttl = rememberMe ? REMEMBER_TTL_MS : SESSION_TTL_MS;
    const expiresAt = new Date(Date.now() + ttl).toISOString();
    const now = nowIso();

    await dbRun(
      env.DB,
      "INSERT INTO sessions (id, user_id, token_hash, expires_at, ip, user_agent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        sessionId,
        user.id,
        tokenHash,
        expiresAt,
        context.request.headers.get("CF-Connecting-IP") || "unknown",
        context.request.headers.get("User-Agent") || "unknown",
        now,
      ]
    );

    await dbRun(env.DB, "UPDATE users SET last_login_at = ? WHERE id = ?", [now, user.id]);
    await dbRun(env.DB, "INSERT INTO audit_logs (user_id, email, action, ip, created_at) VALUES (?, ?, 'login', ?, ?)", [
      user.id,
      user.email,
      context.request.headers.get("CF-Connecting-IP") || "unknown",
      now,
    ]);

    const cookieValue = sessionId; // session id itself; validated against D1 on /api/me
    const maxAge = rememberMe ? Math.floor(REMEMBER_TTL_MS / 1000) : Math.floor(SESSION_TTL_MS / 1000);
    const cookie = `msv_session=${cookieValue}; Max-Age=${maxAge}; ${COOKIE_OPTS}`;

    const role = String(user.role || "viewer").toLowerCase();
    const privileged = role === "admin" || role === "pro";
    return json(
      {
        ok: true,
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
      },
      200,
      { "Set-Cookie": cookie }
    );
  } catch (err) {
    return json({ error: "server_error", message: err.message }, 500);
  }
}

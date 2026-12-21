import { sha256Hex, randomHex, pbkdf2Hash, constantTimeCompare, nowIso } from "../../_lib/crypto.js";
import { dbGet, dbFirst, dbRun, dbTransaction } from "../../_lib/db.js";
import { sendGmailMessage, verificationEmailBody, getGmailAccessToken } from "../../_lib/email.js";

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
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

function parseBody(req) {
  return req.json().catch(() => null);
}

function isStrongPassword(pw) {
  return pw && pw.length >= 8 && /[A-Z]/.test(pw) && /[a-z]/.test(pw) && /\d/.test(pw);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || "");
}

function adminEmails(env) {
  const raw = env.ADMIN_EMAILS || "";
  return raw.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const body = (await parseBody(request)) || {};
    const email = (body.email || "").trim().toLowerCase();
    const password = body.password || "";

    if (!isValidEmail(email)) {
      return json({ error: "invalid_email", message: "Please enter a valid email address." }, 400);
    }
    if (!isStrongPassword(password)) {
      return json(
        { error: "weak_password", message: "Password must be at least 8 characters with uppercase, lowercase, and a number." },
        400
      );
    }

    const existing = await dbFirst(env.DB, "SELECT id FROM users WHERE email = ?", [email]);
    if (existing) {
      return json({ error: "email_exists", message: "An account with this email already exists." }, 409);
    }

    const userId = randomHex(16);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const passwordHash = await pbkdf2Hash(password, salt);
    const role = adminEmails(env).includes(email) ? "admin" : "viewer";
    const createdAt = nowIso();

    const verifyToken = randomHex(32);
    const tokenHash = await sha256Hex(verifyToken);
    const expiresAt = new Date(Date.now() + VERIFY_TTL_MS).toISOString();

    await dbTransaction(env.DB, [
      {
        sql: "INSERT INTO users (id, email, password_hash, password_salt, role, email_verified, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
        params: [userId, email, passwordHash, Array.from(salt).join(","), role, createdAt],
      },
      {
        sql: "INSERT INTO email_verifications (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)",
        params: [randomHex(16), userId, tokenHash, expiresAt],
      },
    ]);

    // Send verification email. Fail safely: account is created but email is unverified.
    let emailSent = false;
    let emailError = null;
    try {
      const verifyUrl = `${env.PUBLIC_ORIGIN || ""}/api/auth/verify?token=${verifyToken}`;
      const bodyText = verificationEmailBody(email, verifyUrl);
      await sendGmailMessage(env, email, "Verify your email address", bodyText);
      emailSent = true;
    } catch (e) {
      emailError = e.message;
    }

    await dbRun(env.DB, "INSERT INTO audit_logs (user_id, email, action, ip, created_at) VALUES (?, ?, 'register', ?, ?)", [
      userId,
      email,
      context.request.headers.get("CF-Connecting-IP") || "unknown",
      nowIso(),
    ]);

    return json(
      {
        ok: true,
        email,
        role,
        email_verified: 0,
        email_sent: emailSent,
        email_error: emailError,
        message:
          "Account created. Please verify your email before logging in." +
          (emailSent ? " A verification email was sent." : " (Email service not yet configured.)"),
      },
      201
    );
  } catch (err) {
    return json({ error: "server_error", message: err.message }, 500);
  }
}

export async function onRequestGet(context) {
  // GET on /api/auth/register is not supported (use POST).
  return json({ error: "method_not_allowed", message: "Use POST to register." }, 405);
}

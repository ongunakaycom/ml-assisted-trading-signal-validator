import { sha256Hex, randomHex, nowIso, constantTimeCompare } from "../../../_lib/crypto.js";
import { dbGet, dbFirst, dbRun } from "../../../_lib/db.js";

const COOKIE_OPTS = "HttpOnly; Secure; SameSite=Lax; Path=/";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // Google sessions last 30 days
const API_HEADERS = {
  "Cache-Control": "private, no-store",
  "Pragma": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...API_HEADERS, ...extraHeaders },
  });
}

function getCookie(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return match ? decodeURIComponent(match[1]) : null;
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Upstream request failed (${res.status}): ${text}`);
  }
  return res.json();
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (url.searchParams.get("error")) {
    return new Response("Google OAuth was cancelled or failed.", { status: 400, headers: API_HEADERS });
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  const expectedState = getCookie(request, "oauth_state");
  const codeVerifier = getCookie(request, "oauth_code_verifier");

  if (!code || !state || !codeVerifier || !(await constantTimeCompare(state, expectedState))) {
    return new Response("Invalid OAuth state. Please try signing in with Google again.", { status: 400, headers: API_HEADERS });
  }

  const missing = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "PUBLIC_ORIGIN"].filter((k) => !env[k]);
  if (missing.length) {
    return json({ error: "oauth_not_configured", message: `Google OAuth secrets not configured: ${missing.join(", ")}` }, 503);
  }

  try {
    // 1. Exchange authorization code for tokens.
    const tokenRes = await fetchJson("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        code,
        code_verifier: codeVerifier,
        grant_type: "authorization_code",
        redirect_uri: `${env.PUBLIC_ORIGIN}/api/auth/google/callback`,
      }),
    });

    const accessToken = tokenRes.access_token;
    if (!accessToken) {
      return new Response("Failed to obtain access token from Google.", { status: 500, headers: API_HEADERS });
    }

    // 2. Fetch user info.
    const userInfo = await fetchJson("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    const email = (userInfo.email || "").toLowerCase();
    const googleSub = userInfo.id;
    const displayName = userInfo.name || email;
    const avatarUrl = userInfo.picture || null;
    const googleEmailVerified = userInfo.verified_email === true;

    if (!email) {
      return new Response("Google account has no email address.", { status: 400, headers: API_HEADERS });
    }
    if (!googleEmailVerified) {
      return new Response("Google email is not verified. Please verify it with Google first.", { status: 403, headers: API_HEADERS });
    }

    // Resolve admin emails server-side from env only; never trust a browser cookie.
    const adminEmails = (env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
    const role = adminEmails.includes(email) ? "admin" : "viewer";
    const now = nowIso();

    // 3. Upsert user in D1.
    let user = await dbFirst(env.DB, "SELECT id, email_verified, role FROM users WHERE google_sub = ?", [googleSub]);
    if (!user) {
      user = await dbFirst(env.DB, "SELECT id, email_verified, role FROM users WHERE email = ?", [email]);
    }

    if (user) {
      await dbRun(
        env.DB,
        "UPDATE users SET google_sub = COALESCE(?, google_sub), email = ?, email_verified = 1, role = ?, display_name = COALESCE(?, display_name), avatar_url = COALESCE(?, avatar_url), last_login_at = ? WHERE id = ?",
        [googleSub, email, role, displayName, avatarUrl, now, user.id]
      );
    } else {
      const userId = randomHex(16);
      await dbRun(
        env.DB,
        "INSERT INTO users (id, email, google_sub, role, email_verified, display_name, avatar_url, created_at, last_login_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)",
        [userId, email, googleSub, role, displayName, avatarUrl, now, now]
      );
      user = { id: userId, email, role };
    }

    // 4. Create session.
    const sessionId = randomHex(32);
    const tokenHash = await sha256Hex(sessionId);
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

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

    await dbRun(env.DB, "INSERT INTO audit_logs (user_id, email, action, ip, created_at) VALUES (?, ?, 'login_google', ?, ?)", [
      user.id,
      email,
      context.request.headers.get("CF-Connecting-IP") || "unknown",
      now,
    ]);

    // 5. Set session cookie, clear transient OAuth cookies, redirect to dashboard.
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    const baseOrigin = String(env.PUBLIC_ORIGIN || "").replace(/\/+$/, "");

    const res = new Response(null, {
      status: 302,
      headers: { Location: `${baseOrigin}/dashboard.html`, ...API_HEADERS },
    });
    res.headers.append("Set-Cookie", `msv_session=${sessionId}; Max-Age=${maxAge}; ${COOKIE_OPTS}`);
    // Expire the transient OAuth cookies.
    for (const n of ["oauth_state", "oauth_code_verifier", "oauth_nonce", "oauth_admin_emails"]) {
      res.headers.append("Set-Cookie", `${n}=; Max-Age=0; ${COOKIE_OPTS}`);
    }
    return res;
  } catch (err) {
    return new Response("Google sign-in failed. Please try again.", { status: 500, headers: API_HEADERS });
  }
}

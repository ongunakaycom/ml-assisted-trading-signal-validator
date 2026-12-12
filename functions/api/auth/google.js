import { randomHex } from "../../_lib/crypto.js";
import { dbFirst, dbRun } from "../../_lib/db.js";

const SCOPES = "openid email profile";
const COOKIE_OPTS = "HttpOnly; Secure; SameSite=Lax; Path=/";

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function requiredSecrets(env) {
  const missing = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "PUBLIC_ORIGIN"].filter((k) => !env[k]);
  return missing;
}

export async function onRequestGet(context) {
  const { request, env } = context;

  const missing = requiredSecrets(env);
  if (missing.length) {
    return json({ error: "oauth_not_configured", message: `Google OAuth secrets not configured: ${missing.join(", ")}` }, 503);
  }

  const adminEmails = (env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);

  // CSRF state token, stored in a short-lived cookie.
  const state = randomHex(16);
  const codeVerifier = randomHex(32);
  const nonce = randomHex(16);

  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${env.PUBLIC_ORIGIN}/api/auth/google/callback`,
    response_type: "code",
    scope: SCOPES,
    state,
    code_challenge: await sha256Base64Url(codeVerifier),
    code_challenge_method: "S256",
    nonce,
    access_type: "offline",
    prompt: "consent",
  });

  const googleUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

  // Store state + code_verifier in HttpOnly cookies to validate on callback.
  const cookies = [
    `oauth_state=${state}; Max-Age=600; ${COOKIE_OPTS}`,
    `oauth_code_verifier=${codeVerifier}; Max-Age=600; ${COOKIE_OPTS}`,
    `oauth_nonce=${nonce}; Max-Age=600; ${COOKIE_OPTS}`,
    `oauth_admin_emails=${encodeURIComponent(JSON.stringify(adminEmails))}; Max-Age=600; ${COOKIE_OPTS}`,
  ];

  return Response.redirect(googleUrl, 302);
}

// SHA-256 then base64url for PKCE code_challenge.
async function sha256Base64Url(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

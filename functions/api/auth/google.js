import { randomHex } from "../../_lib/crypto.js";

const SCOPES = "openid email profile";
const COOKIE_OPTS = "HttpOnly; Secure; SameSite=Lax; Path=/";

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      "Pragma": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function requiredSecrets(env) {
  return ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "PUBLIC_ORIGIN"].filter((k) => !env[k]);
}

function origin(env) {
  return String(env.PUBLIC_ORIGIN || "").replace(/\/+$/, "");
}

export async function onRequestGet(context) {
  const { env } = context;

  const missing = requiredSecrets(env);
  if (missing.length) {
    return json({ error: "oauth_not_configured", message: `Google OAuth secrets not configured: ${missing.join(", ")}` }, 503);
  }

  // CSRF state token + PKCE verifier, stored in short-lived HttpOnly cookies.
  const state = randomHex(16);
  const codeVerifier = randomHex(32);
  const nonce = randomHex(16);

  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${origin(env)}/api/auth/google/callback`,
    response_type: "code",
    scope: SCOPES,
    state,
    code_challenge: await sha256Base64Url(codeVerifier),
    code_challenge_method: "S256",
    nonce,
    access_type: "offline",
    prompt: "select_account",
  });

  const googleUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

  const cookies = [
    `oauth_state=${state}; Max-Age=600; ${COOKIE_OPTS}`,
    `oauth_code_verifier=${codeVerifier}; Max-Age=600; ${COOKIE_OPTS}`,
    `oauth_nonce=${nonce}; Max-Age=600; ${COOKIE_OPTS}`,
    // Expire legacy cookie; admin role is resolved server-side from env.
    `oauth_admin_emails=; Max-Age=0; ${COOKIE_OPTS}`,
  ];

  // Build a mutable 302 so we can attach the Set-Cookie headers.
  const res = new Response(null, {
    status: 302,
    headers: {
      Location: googleUrl,
      "Cache-Control": "private, no-store",
      "Pragma": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
  for (const c of cookies) res.headers.append("Set-Cookie", c);
  return res;
}

// SHA-256 then base64url for PKCE code_challenge.
async function sha256Base64Url(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  let bin = "";
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

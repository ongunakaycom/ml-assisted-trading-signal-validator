// Shared Gmail API helper for sending verification emails.
// Uses OAuth2 refresh-token flow (all secrets live in Cloudflare Secrets / env, never in the browser).

export async function getGmailAccessToken(env) {
  const required = ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"];
  for (const k of required) {
    if (!env[k]) throw new Error(`Gmail secret not configured: ${k}`);
  }

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GMAIL_CLIENT_ID,
      client_secret: env.GMAIL_CLIENT_SECRET,
      refresh_token: env.GMAIL_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  });

  if (!tokenRes.ok) {
    const text = await tokenRes.text().catch(() => "");
    throw new Error(`Gmail token refresh failed (${tokenRes.status}): ${text}`);
  }

  const tokenJson = await tokenRes.json();
  if (!tokenJson.access_token) {
    throw new Error("Gmail token refresh returned no access_token");
  }
  return tokenJson.access_token;
}

function base64urlEncode(str) {
  return btoa(str)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// Send a verification email via Gmail API.
// `rawMessage` is a full RFC 2822 message string (headers + blank line + body).
export async function sendGmailMessage(env, to, subject, bodyText) {
  const accessToken = await getGmailAccessToken(env);
  const sender = env.GMAIL_SENDER_EMAIL || "no-reply@msv-signal-validator.pages.dev";

  const message = [
    `From: ${sender}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Content-Type: text/plain; charset=UTF-8`,
    `Content-Transfer-Encoding: 7bit`,
    "",
    bodyText,
  ].join("\r\n");

  const sendRes = await fetch(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ raw: base64urlEncode(message) }),
    }
  );

  if (!sendRes.ok) {
    const text = await sendRes.text().catch(() => "");
    throw new Error(`Gmail send failed (${sendRes.status}): ${text}`);
  }
  return await sendRes.json();
}

// Compose the verification email body text.
export function verificationEmailBody(displayName, verifyUrl, appName = "ML Signal Validator") {
  return [
    `Hi ${displayName || "there"},`,
    "",
    `Welcome to ${appName}. Please verify your email address to unlock the Admin Dashboard:`,
    "",
    verifyUrl,
    "",
    `This link expires in 24 hours. If you did not sign up, you can safely ignore this email.`,
    "",
    `— The ${appName} team`,
  ].join("\n");
}

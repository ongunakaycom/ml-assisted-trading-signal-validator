# Security Policy

**Repository:** `ongunakaycom/ml-assisted-trading-signal-validator`
**Owner / Sole Merger:** Ongun Akay (`@ongunakaycom`)
**Production URL:** `https://msv-signal-validator.pages.dev`
**Live Telemetry Origin:** `https://coinbase-bot.fly.dev`

---

## Supported Versions & Deployment Surfaces

Only the latest deployment from the `main` branch is actively supported with security updates.

| Surface | Supported | Notes |
|---------|-----------|-------|
| `main` (production on Cloudflare Pages) | Yes | Static frontend + Pages Functions BFF |
| Cloudflare Pages Functions BFF (`functions/`) | Yes | Cookie `HttpOnly` sessions, HMAC-verified telemetry proxy |
| D1 auth boundary (`wrangler.jsonc`, `migrations/`) | Yes | `HttpOnly` cookie session store, Pro/Admin feature gating |
| Flask local proxy (`app.py`) | Yes | Local dev only; proxies `/api/*` to live API |
| ML snapshot pipeline (`scripts/ml_analysis.py`, `static/data/ml_analysis.json`) | Yes | Offline, leakage-safe; no live data in snapshots |
| Older commits / snapshots | No | Not supported |

---

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Report them privately using **GitHub Private Vulnerability Reporting** under the repository's **Security** tab (`Security` → `Advisories` → `Report a vulnerability`):

🔗 **Private Vulnerability Reporting:** https://github.com/ongunakaycom/ml-assisted-trading-signal-validator/security/advisories/new

Please include:
- A clear description of the issue and potential impact
- Steps to reproduce or a minimal proof of concept
- Affected endpoints, scripts, or files (e.g., Cloudflare Pages Functions, `/api/telemetry` auth proxy, static build scripts, D1 queries)

You can expect an initial acknowledgment within 72 hours.

---

## Machine-Parseable Security Policy Summary

| Field | Value |
|-------|-------|
| `policy_version` | 1.0 |
| `repository` | https://github.com/ongunakaycom/ml-assisted-trading-signal-validator |
| `production_url` | https://msv-signal-validator.pages.dev |
| `live_telemetry_origin` | https://coinbase-bot.fly.dev |
| `scope_in` | Cloudflare Pages static frontend, Pages Functions BFF, D1 auth boundary, Flask local proxy, ML snapshot pipeline |
| `scope_out` | Third-party channels (Instagram, YouTube, TradingView, Telegram), user devices/networks |
| `auth_architecture` | Cookie-based `HttpOnly` sessions; HMAC-signed Cloudflare Edge BFF proxy to live telemetry origin; Pro/Admin role gating via D1 |
| `secret_boundaries` | No API keys, exchange credentials, private tokens, or HMAC secrets stored in the repository; `.env`, `*client_secret*.json`, `data/*.db`, `telegram/`, `logs/`, `_site/`, `.wrangler/` gitignored |
| `private_vulnerability_reporting` | https://github.com/ongunakaycom/ml-assisted-trading-signal-validator/security/advisories/new |
| `security_txt` | https://msv-signal-validator.pages.dev/.well-known/security.txt |
| `preferred_languages` | en |
| `expires` | 2027-12-23T00:00:00.000Z |

---

## AI Agent Security Rules

All AI coding agents working in this repo must obey the following rules (see also `AGENTS.md`):

1. **No secret logging.** Never log, print, or return raw exception tracebacks, tokens, HMAC secrets, cookies, or user PII in `app.py` or `functions/` API proxies. Return generic JSON errors only.
2. **No SSRF in telemetry proxy.** The Cloudflare Functions BFF proxy must only forward to the configured live telemetry origin (`https://coinbase-bot.fly.dev`). Never allow caller-supplied URLs to be fetched server-side.
3. **No SQL injection in D1/SQLite.** Use parameterized queries only; never interpolate user input into SQL strings.
4. **No role-escalation regressions.** Do not weaken OAuth/cookie auth, Pro/Admin feature gating (auto-refresh & sound alerts), or session validation.
5. **No data leakage in static snapshots.** `scripts/build_pages.py` must exclude `data/*.db`, `.env*`, `*.py`, `*.log`, `templates/`, `migrations/`, `functions/`, and `.git*` from `_site/`. Never ship raw DB contents or secrets in static data.
6. **No token exfiltration.** Never move auth tokens from `HttpOnly` cookies into `localStorage`/`sessionStorage`. Sessions stay cookie-only.
7. **Never downgrade security headers.** Keep `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, strict CSP, `Cache-Control: no-store` on `/api/*`, and the `_headers` `X-Robots-Tag` scoping (public indexable vs workspace/auth `noindex`).

---

## Security Hygiene

- No API keys, exchange credentials, or private tokens are stored in this repository.
- All telemetry proxy routes require authenticated admin sessions.
- `/api/stream` is permanently retired (`410 Gone`).
- All `/api/*` responses carry `Cache-Control: no-store`.
- Cloudflare Pages Functions enforce `HttpOnly` cookie sessions; the D1 database stores session state only.

# AGENTS.md — Canonical Instructions for AI Coding Agents

Repository: `ongunakaycom/ml-assisted-trading-signal-validator`
Owner / Sole Merger: Ongun Akay (`@ongunakaycom`)
Production URL: `https://msv-signal-validator.pages.dev`
Live Telemetry Origin: `https://coinbase-bot.fly.dev`

This file is the **single source of truth** for coding agents working in this repo. If `CLAUDE.md` exists, it only points here. Read this file fully before making any change.

---

## 1. System Topology

| Layer | Files | Purpose |
|-------|-------|---------|
| Static frontend | `*.html`, `static/js/app.js`, `static/css/style.css`, `static/data/*.json` | Public landing, terms, and authenticated workspace views; staged by `scripts/build_pages.py` into `_site/` and deployed to Cloudflare Pages. |
| Edge BFF & D1 auth | `functions/`, `migrations/`, `wrangler.jsonc` | Cloudflare Pages Functions: cookie-based `HttpOnly` sessions, HMAC-verified proxy to `https://coinbase-bot.fly.dev`, Pro/Admin feature gating (auto-refresh & sound alerts). All `/api/*` responses carry `Cache-Control: no-store`. |
| Local dev & data pipelines | `app.py`, `scripts/export_data.py`, `scripts/ml_analysis.py` | Flask dev server proxying `/api/*` to the live API; offline leakage-safe ML validation (symbol-grouped CV + sigmoid calibration -> `static/data/ml_analysis.json`). |
| Retired | `/api/stream` | Permanently retired; returns HTTP `410 Gone`. Do not restore. |

Route access tiers:
- **Public:** `/`, `/terms`, `/llms.txt`, `/llms-full.txt`, `/robots.txt`, `/sitemap.xml`, `/.well-known/`.
- **Authenticated workspace:** `/dashboard`, `/trades`, `/open-trades`, `/performance`, `/ml-analysis`, `/symbols`, `/settings`, `/code`, `/login`, `/register` — noindex, nofollow, session-gated.
- **BFF API:** `/api/*` — `noindex`, `Cache-Control: no-store`, admin-session gated on mutating/telemetry proxy routes.

---

## 2. Exact Build, Test & Verification Commands

Run these **locally, before every commit**:

```bash
# 1. Syntax-check all tracked Python
python -m compileall -q app.py scripts

# 2. Run the regression suite
pytest -q

# 3. Stage the static site and audit it
python scripts/build_pages.py
# Verify _site/ contains ZERO .db, .py, .env, .log, or templates/ files
```

CI (`.github/workflows/ci.yml`) runs `compileall`, `pytest` (when `tests/` exists), `scripts/build_pages.py`, and asserts `_site/` ships no `.db`/`.py`/`.log` artefacts plus `images/logo.jpg` and `terms.html`.

---

## 3. Hard Security Guardrails (Never Violate)

- **Never commit** `data/*.db`, `.env*`, credentials, raw Telegram dumps, HMAC secrets, OAuth client secrets, D1 binding/database IDs, or user PII. `.env`, `*client_secret*.json`, `*.log`, `telegram/`, `data/`, `_site/`, `.wrangler/` are gitignored — keep them that way.
- **Never expose raw exception tracebacks** in `app.py` or `functions/` API proxies; return generic JSON errors instead.
- **Never move auth tokens** from `HttpOnly` cookies into `localStorage`/`sessionStorage`. Sessions stay cookie-only.
- **Never downgrade**: `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` on `/api/*`, or the global CSP in `_headers`.
- **Never weaken `_headers`** `X-Robots-Tag` scoping: public pages `index, follow`; workspace/auth/API/static-data `noindex, nofollow, noarchive`.
- **Never stage or expose** `_site/` contents that include `data/*.db`, `.env*`, `*.py`, `.log`, or `templates/`.

---

## 4. Mandatory Git & PR Workflow

1. Always create a feature/fix branch from `origin/main`: `git switch -c <type>/<short-desc>` (`feat/`, `fix/`, `chore/`, `security/`, `docs/`).
2. Run the commands in **Section 2** locally before committing.
3. Commit with Conventional Commits, e.g. `feat(agent-ready): ...`.
4. Always open a Pull Request via `gh pr create --base main`. **Never push directly to `main`.**
5. Only `@ongunakaycom` (Ongun Akay) is authorized to merge PRs into `main`. Merge only after all CI checks turn green (`gh pr checks --watch`), using squash or rebase merge.

The `main` ruleset (`protect-main-integrity`) blocks direct pushes, force-pushes, and deletion; requires PRs with code-owner review and passing `validate` status checks; and has **no `bypass_actors`**.

---

## 5. Key Files

- `.github/CODEOWNERS` — `* @ongunakaycom` (sole owner across all paths).
- `.github/workflows/ci.yml` — CI (`validate` job) on pushes/PRs to `main`; deploys to Cloudflare Pages on main pushes.
- `.github/workflows/codeql.yml` — CodeQL scanning for `python` and `javascript-typescript`.
- `.github/dependabot.yml` — weekly Dependabot for `pip` and `github-actions`.
- `_headers` / `_redirects` — Cloudflare Pages edge headers/redirects.
- `SECURITY.md` — vulnerability policy + machine-parseable security summary (also served via GitHub Security Tab).
- `.well-known/security.txt` — RFC 9116 security contact.
- `llms.txt` / `llms-full.txt` — GEO/LLM discovery endpoints; `/.well-known/agent.json` — machine capability descriptor.
- `tests/test_agent_seo_security.py` — regression tests for governance/SEO/GEO files.

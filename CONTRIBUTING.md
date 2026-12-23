# CONTRIBUTING.md — Agent & Contributor Protocol

Repository: `ongunakaycom/ml-assisted-trading-signal-validator`
Owner / Sole Merger: Ongun Akay (`@ongunakaycom`)
Production URL: `https://msv-signal-validator.pages.dev`

This document defines the deterministic contribution rules for humans and AI coding agents alike.

---

## 1. Who Can Contribute

Anyone — human or AI agent — may open a Pull Request from a branch or fork.  
**Only `@ongunakaycom` (Ongun Akay) can merge into `main`.** No exceptions, no bypass actors, no direct pushes to `main`.

---

## 2. Branch Naming

Branch names must follow this convention, created from `origin/main`:

| Prefix | Use |
|--------|-----|
| `feat/` | New user-facing or agent-facing feature |
| `fix/` | Bug fix |
| `chore/` | Tooling, governance, docs, infra, maintenance |
| `security/` | Security hardening, dependency patch |
| `docs/` | Documentation-only change |

Example: `git switch -c chore/agent-ready-seo-geo`

---

## 3. Commit Style

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <short summary>

<body (optional)>
<footer (optional)>
```

Valid types: `feat`, `fix`, `chore`, `docs`, `security`, `refactor`, `test`, `build`, `ci`.

Examples:
- `feat(agents): add AGENTS.md canonical instructions`
- `fix(seo): scope X-Robots-Tag noindex to workspace/auth routes`
- `chore(security): add .well-known/security.txt (RFC 9116)`

---

## 4. PR-Only Workflow

1. Create a feature branch from `origin/main`.
2. Run the **Pre-PR Verification Checklist** (Section 5) locally.
3. Commit and push the branch (`git push -u origin <branch>`).
4. Open a Pull Request via `gh pr create --base main` targeting `main`.
5. Include the completed PR template (`.github/PULL_REQUEST_TEMPLATE.md`).
6. Wait for CI (`validate` job: compileall, pytest, build_pages, `_site/` audit) to turn green.
7. Only `@ongunakaycom` merges, after all checks pass.

**Never push directly to `main`.** The `main` ruleset (`protect-main-integrity`) blocks direct pushes, force-pushes, and deletion, and has no `bypass_actors`.

---

## 5. Pre-PR Verification Checklist

Complete every item before opening the PR:

- [ ] `python -m compileall -q app.py scripts` — no syntax errors
- [ ] `pytest -q` — full regression suite passes
- [ ] `python scripts/build_pages.py` — `_site/` builds cleanly
- [ ] `_site/` contains **zero** `.db`, `.py`, `.env`, `.log`, or `templates/` files
- [ ] `_site/` ships `images/logo.jpg` and `terms.html`
- [ ] Zero FOUC dark-mode check (theme attribute set from `localStorage` before paint; no layout shift)
- [ ] SEO/GEO asset sync: `robots.txt`, `sitemap.xml`, `llms.txt`, `llms-full.txt`, `.well-known/security.txt`, `.well-known/agent.json` all present in `_site/`
- [ ] `_headers` unchanged on security headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` on `/api/*`)
- [ ] No secrets committed: no `data/*.db`, `.env*`, `*client_secret*.json`, HMAC tokens, D1 binding/database IDs, or user PII

---

## 6. Governance & Safety Boundaries

- The repo owner is the sole code owner (see `.github/CODEOWNERS`).
- Code owners are required on PRs; only `@ongunakaycom` approves/merges.
- Private Vulnerability Reporting is enabled; report security issues through the GitHub Security tab, never via public issues.
- `/api/stream` is permanently retired (`410 Gone`) — do not restore.
- Auth sessions are `HttpOnly` cookies only — never expose tokens to `localStorage`/`sessionStorage`.

See also: `AGENTS.md` (agent canonical instructions), `SECURITY.md` (vulnerability policy), `README.md` (architecture & agent entrypoints).

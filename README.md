# ML Signal Validator

Real-time observability and signal-validation dashboard for the Coinbase pre-pump scanner, hosted on Cloudflare Pages. The dashboard connects to the live telemetry API on Fly.io for streaming KPIs, open/closed trades, Gate Funnel & near-miss inspection, AI validation reasoning, and live logs — with a transparent static fallback to exported JSON snapshots when the API is offline or unreachable.

> Dashboard, full trade history, open positions, method performance, symbols, blacklist. Live-first data from `https://coinbase-bot.fly.dev`; falls back to `./static/data/*.json` snapshots.

[![HTML5](https://img.shields.io/badge/HTML5-E34F26?logo=html5&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/HTML)
[![CSS3](https://img.shields.io/badge/CSS3-1572B6?logo=css3&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/CSS)
[![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Flask](https://img.shields.io/badge/Flask-000000?logo=flask&logoColor=white)](https://flask.palletsprojects.com/)
[![SQLite](https://img.shields.io/badge/SQLite-07405E?logo=sqlite&logoColor=white)](https://sqlite.org/)
[![Cloudflare Pages](https://img.shields.io/badge/Cloudflare%20Pages-F38020?logo=cloudflarepages&logoColor=white)](https://pages.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## For AI Coding & Research Agents

This repository is governed for agent-ready contributions. Before making any change:

- **`AGENTS.md`** — canonical instructions for AI coding agents (system topology, build/test commands, hard security guardrails, mandatory PR-only workflow).
- **`CONTRIBUTING.md`** — deterministic contribution rules, branch naming, Conventional Commits, PR-only workflow, pre-PR verification checklist.
- **`SECURITY.md`** — vulnerability policy, machine-parseable security policy summary, AI agent security rules, GitHub Private Vulnerability Reporting link.
- **`/llms.txt`** — concise LLM summary of the Crypto Signals Channel / ML Signal Validator.
- **`/llms-full.txt`** — deep technical whitepaper specification for LLM answer engines and research agents.
- **`/.well-known/agent.json`** — machine capability & discovery descriptor.
- **`/.well-known/security.txt`** — RFC 9116 security contact.

**Governance:** Only `@ongunakaycom` (Ongun Akay) can merge into `main`. Never push directly to `main`; always open a Pull Request via `gh pr create --base main`. The `main` ruleset blocks direct pushes, force-pushes, and deletion, and has no `bypass_actors`.

**Exact verification commands:**

```bash
python -m compileall -q app.py scripts
pytest -q
python scripts/build_pages.py
```

**Route access tiers:** Public (`/`, `/terms`, `/llms.txt`, `/llms-full.txt`, `/.well-known/`), authenticated workspace (`/dashboard`, `/trades`, `/open-trades`, `/performance`, `/ml-analysis`, `/symbols`, `/settings`, `/code`, `/login`, `/register`), and BFF API (`/api/*`, `Cache-Control: no-store`). Auth is `HttpOnly` cookie-based; tokens never leave cookies for `localStorage`/`sessionStorage`.

---

## Pages

| Page | Description |
|------|-------------|
| [Dashboard](index.html) | KPIs (win rate, total profit, avg profit), live status badge, recent trades, method performance |
| [Trades](trades.html) | All realized trades with symbol/method/outcome filters |
| [Open Trades](open-trades.html) | Currently open positions (unrealized PnL, holding age, `imbalance_pct`, `confidence`, `ai_reasoning`) |
| [Performance](performance.html) | Win rate & profit by method and by month |
| [ML Analysis](ml-analysis.html) | Leakage-safe model validation, calibration, feature importance, drift checks, segments and OOF predictions |
| [Symbols](symbols.html) | Performance aggregated by base symbol |

---

## Live Architecture

### Production (Cloudflare Pages)
The root `*.html` files are static and served at domain root (`/`) on Cloudflare Pages. All asset paths are relative (`./static/css/style.css?v=2`, `./static/js/app.js?v=2`, `./static/data/*.json`) so the site works cleanly at `/`.

- **`static/js/app.js`** — single IIFE exposing every helper on `window` (`fetchJson`, `fmtPct`, `fmtNum`, `fmtDate`, `renderTable`, `badgeForStatus`, `fetchLive`, `refreshLiveStatus`, …). Backward-compatible with existing inline scripts.
- **Data strategy: live-first + snapshot fallback.** `fetchJson(name)` first tries the live telemetry API (`https://coinbase-bot.fly.dev/api/…`); on CORS/network failure it transparently falls back to `./static/data/*.json`. All views use fast REST requests only — no long-lived streaming connections.
- **Live status badge** (`LIVE` / `OFFLINE`) derives from REST `/api/telemetry/overview` freshness, with lightweight polling only while the tab is visible.

### Local development (Flask)
`app.py` is a Flask dev server that proxies `/api/<path>` to the live API (`LIVE_API_BASE_URL`, default `https://coinbase-bot.fly.dev`) and serves the same pages from `data/trade_history.db` (SQLite) when run locally:

```powershell
# Local dev (reads live API by default)
python app.py

# Override API base
$env:LIVE_API_BASE_URL="http://localhost:8080"
python app.py
```

Streaming telemetry (`/api/stream`) is retired platform-wide; the proxy returns HTTP `410 Gone`.

### Static snapshot export
`scripts/export_data.py` reads `data/trade_history.db` (and `data/gate_funnel.db`) and writes JSON snapshots to `static/data/`:

- `overall.json`, `methods.json`, `monthly.json`, `symbols.json`, `counts.json`
- `trades.json`, `trades_realized.json`, `open_trades.json`, `active_signals.json`
- `whitelist.json`, `funnel.json`

ML analysis snapshot (static, lazily loaded only by `/ml-analysis`):

```powershell
python scripts/ml_analysis.py
```

This reads realized trades from `data/trade_history.db`, trains logistic regression / HistGradientBoosting / Random Forest / XGBoost with symbol-grouped cross-validation and sigmoid calibration, and writes `static/data/ml_analysis.json`. Cloudflare Workers AI is intentionally not used for tabular training; it is an LLM inference service, not a reproducible model-training environment.

Run before committing if you want to refresh the offline fallback:

```powershell
python scripts/export_data.py
```

---

## Deployment

Deployed to **Cloudflare Pages** using the cross-platform staging script and Wrangler CLI:

```powershell
python scripts/build_pages.py
npx wrangler pages deploy _site
```

- `scripts/build_pages.py` creates `_site/` with only the public HTML pages, `static/`, `_headers`, and `robots.txt` (excluding `data/*.db`, `.env`, `*.py`, `*.log`, and `templates/`).
- `_headers` enforces `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `X-Robots-Tag: noindex, nofollow, noarchive`.
- **CI** (`.github/workflows/ci.yml`) runs `compileall` and `pytest` on pushes and PRs to `main`.

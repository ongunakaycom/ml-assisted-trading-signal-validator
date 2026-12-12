# ML Signal Validator

Real-time observability and signal-validation dashboard for the Coinbase pre-pump scanner, hosted on GitHub Pages. The dashboard connects to the live telemetry API on Fly.io for streaming KPIs, open/closed trades, Gate Funnel & near-miss inspection, AI validation reasoning, and live logs — with a transparent static fallback to exported JSON snapshots when the API is offline or unreachable.

**[🌐 Live Site](https://ongunakaycom.github.io/ml-assisted-trading-signal-validator/)**

> Dashboard, full trade history, open positions, signals, method performance, symbols, blacklist, and shadow-mode evaluations. Live-first data from `https://coinbase-bot.fly.dev`; falls back to `./static/data/*.json` snapshots.

[![CI](https://img.shields.io/github/actions/workflow/status/ongunakaycom/ml-assisted-trading-signal-validator/ci.yml?label=CI)](https://github.com/ongunakaycom/ml-assisted-trading-signal-validator/actions/workflows/ci.yml)
[![GitHub Pages](https://img.shields.io/github/actions/workflow/status/ongunakaycom/ml-assisted-trading-signal-validator/pages.yml?label=Pages)](https://github.com/ongunakaycom/ml-assisted-trading-signal-validator/actions/workflows/pages.yml)
[![HTML5](https://img.shields.io/badge/HTML5-E34F26?logo=html5&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/HTML)
[![CSS3](https://img.shields.io/badge/CSS3-1572B6?logo=css3&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/CSS)
[![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Flask](https://img.shields.io/badge/Flask-000000?logo=flask&logoColor=white)](https://flask.palletsprojects.com/)
[![SQLite](https://img.shields.io/badge/SQLite-07405E?logo=sqlite&logoColor=white)](https://sqlite.org/)
[![GitHub Pages](https://img.shields.io/badge/GitHub%20Pages-222222?logo=GitHub&logoColor=white)](https://pages.github.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/ongunakaycom/ml-assisted-trading-signal-validator?sort=semver)](https://github.com/ongunakaycom/ongunakaycom/ml-assisted-trading-signal-validator/releases)

---

## Pages

| Page | Description |
|------|-------------|
| [Dashboard](index.html) | KPIs (win rate, total profit, avg profit), live status badge, recent trades, method performance |
| [Trades](trades.html) | All realized trades with symbol/method/outcome filters |
| [Open Trades](open-trades.html) | Currently open positions (unrealized PnL, holding age, `imbalance_pct`, `confidence`, `ai_reasoning`) |
| [Signals](signals.html) | Active scanner signals with AI validation reasoning/confidence |
| [Performance](performance.html) | Win rate & profit by method and by month |
| [Symbols](symbols.html) | Performance aggregated by base symbol |
| [Blacklist](blacklist.html) | Blocked trading symbols |
| [Shadow Trades](shadow.html) | Shadow-mode pipeline evaluations |

---

## Live Architecture

### Production (GitHub Pages)
The root `*.html` files are static and served by GitHub Pages under the subpath `https://ongunakaycom.github.io/ml-assisted-trading-signal-validator/`. All asset paths are relative (`./static/css/style.css?v=2`, `./static/js/app.js?v=2`, `./static/data/*.json`) so the site works both at the root and under the Pages subpath.

- **`static/js/app.js`** — single IIFE exposing every helper on `window` (`fetchJson`, `fmtPct`, `fmtNum`, `fmtDate`, `renderTable`, `badgeForStatus`, `connectSSE`, `fetchLive`, `initLiveStatus`, …). Backward-compatible with existing inline scripts.
- **Data strategy: live-first + snapshot fallback.** `fetchJson(name)` first tries the live telemetry API (`https://coinbase-bot.fly.dev/api/…`); on CORS/network failure it transparently falls back to `./static/data/*.json`. SSE (`/api/stream`) is connected via `EventSource`; if the stream is blocked (e.g. CORS from a non-allowlisted origin) the console/log feed degrades gracefully to the snapshot.
- **Live status badge** (`LIVE` / `SNAPSHOT` / `CONNECTING`) plus health polling keeps the data source visible at all times.

### Local development (Flask)
`app.py` is a Flask dev server that proxies `/api/<path>` to the live API (`LIVE_API_BASE_URL`, default `https://coinbase-bot.fly.dev`) and serves the same pages from `data/trade_history.db` (SQLite) when run locally:

```powershell
# Local dev (reads live API by default)
python app.py
# Override API base
$env:LIVE_API_BASE_URL="http://localhost:8080"; python app.py
```

The Flask app also exposes an SSE proxy for `/api/stream`.

### Static snapshot export
`scripts/export_data.py` reads `data/trade_history.db` (and `data/gate_funnel.db`) and writes JSON snapshots to `static/data/`:

- `overall.json`, `methods.json`, `monthly.json`, `symbols.json`, `counts.json`
- `trades.json`, `trades_realized.json`, `open_trades.json`, `active_signals.json`
- `blacklist.json`, `whitelist.json`, `shadow_trades.json`, `funnel.json`

Run before committing if you want to refresh the offline fallback:

```powershell
python scripts/export_data.py
```

---

## Deployment

GitHub Pages (static hosting), deployed exclusively from `main` via **GitHub Actions Pages** (`.github/workflows/pages.yml`). Pushes to `main` trigger the workflow, which stages the root HTML files, `static/`, and `README.md` into `_site` and deploys with `actions/upload-pages-artifact` + `actions/deploy-pages`.

- **Pages source:** GitHub Actions workflow (not a `gh-pages` branch). There is a single `main` branch.
- **Custom domain / subpath:** the site serves under `ml-assisted-trading-signal-validator/`; all relative asset/data paths are Pages-subpath safe.
- **CI** (`.github/workflows/ci.yml`) runs `compileall` and `pytest` on pushes and PRs to `main`.

---

**👤 Author:** [Ongun Akay](https://ongunakay.com)

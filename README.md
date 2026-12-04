# ML Signal Validator

Static frontend for the ML-assisted trading signal validator. All data is exported from `trade_history.db` (SQLite) to JSON and served via GitHub Pages — no Python/Flask/SQLite server required.

**[🌐 Live Site](https://ongunakaycom.github.io/ml-assisted-trading-signal-validator/)**

> Dashboard, full trade history, open positions, signals, method performance, symbols, blacklist, and shadow-mode evaluations — all client-side, no server.

[![CI](https://img.shields.io/github/actions/workflow/status/ongunakaycom/ml-assisted-trading-signal-validator/ci.yml?label=CI)](https://github.com/ongunakaycom/ml-assisted-trading-signal-validator/actions/workflows/ci.yml)
[![GitHub Pages](https://img.shields.io/github/actions/workflow/status/ongunakaycom/ml-assisted-trading-signal-validator/pages.yml?label=Pages)](https://github.com/ongunakaycom/ml-assisted-trading-signal-validator/actions/workflows/pages.yml)
[![HTML5](https://img.shields.io/badge/HTML5-E34F26?logo=html5&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/HTML)
[![CSS3](https://img.shields.io/badge/CSS3-1572B6?logo=css3&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/CSS)
[![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![SQLite](https://img.shields.io/badge/SQLite-07405E?logo=sqlite&logoColor=white)](https://sqlite.org/)
[![GitHub Pages](https://img.shields.io/badge/GitHub%20Pages-222222?logo=GitHub&logoColor=white)](https://pages.github.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/ongunakaycom/ml-assisted-trading-signal-validator?sort=semver)](https://github.com/ongunakaycom/ml-assisted-trading-signal-validator/releases)

## Pages

| Page | Description |
|------|-------------|
| [Dashboard](index.html) | KPIs (win rate, total profit, avg profit), recent trades, method performance |
| [Trades](trades.html) | All realized trades with symbol/method/outcome filters |
| [Open Trades](open-trades.html) | Currently open positions |
| [Signals](signals.html) | Active scanner signals |
| [Performance](performance.html) | Win rate & profit by method and by month |
| [Symbols](symbols.html) | Performance aggregated by base symbol |
| [Blacklist](blacklist.html) | Blocked trading symbols |
| [Shadow Trades](shadow.html) | Shadow-mode pipeline evaluations |

## Data Source

`data/trade_history.db` — SQLite database exported from the Coinbase bot on Fly.io. Data is refreshed manually via `scripts/export_data.py`, which generates static JSON files in `static/data/`.

## Deployment

GitHub Pages (static hosting). Pushes to `main` trigger the Pages deploy workflow which builds and deploys the static site.

**👤 Author:** [Ongun Akay](https://ongunakay.com)

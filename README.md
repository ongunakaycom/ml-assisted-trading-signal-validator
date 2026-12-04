# ML Signal Validator

Static frontend for the ML-assisted trading signal validator. All data is exported from `trade_history.db` (SQLite) to JSON and served via GitHub Pages — no Python/Flask/SQLite server required.

## Live Site

https://ongunakaycom.github.io/ml-assisted-trading-signal-validator/

## Tech Stack

[![HTML5](https://img.shields.io/badge/HTML5-E34F26?style=for-the-badge&logo=html5&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/HTML)
[![CSS3](https://img.shields.io/badge/CSS3-1572B6?style=for-the-badge&logo=css3&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/CSS)
[![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Python](https://img.shields.io/badge/Python-3776AB?style=for-the-badge&logo=python&logoColor=white)](https://www.python.org/)
[![SQLite](https://img.shields.io/badge/SQLite-07405E?style=for-the-badge&logo=sqlite&logoColor=white)](https://www.sqlite.org/)
[![GitHub Pages](https://img.shields.io/badge/GitHub%20Pages-222222?style=for-the-badge&logo=GitHub&logoColor=white)](https://pages.github.com/)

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

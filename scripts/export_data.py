import sqlite3
import os
import json
from datetime import datetime, timezone

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'data', 'trade_history.db')
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'static', 'data')

os.makedirs(OUT_DIR, exist_ok=True)

conn = sqlite3.connect(DB_PATH)
conn.row_factory = sqlite3.Row


def export(table, file_name, order_by=None, where=None, params=()):
    cur = conn.cursor()
    # Defense in depth: delisted markets never reach any static snapshot,
    # even if a stale row somehow reappears in the SQLite database.
    cur.execute(f'PRAGMA table_info({table})')
    cols = {r[1] for r in cur.fetchall()}
    exclusion = []
    for col in ('symbol', 'base_symbol'):
        if col in cols:
            exclusion.append(f"COALESCE({col}, '') NOT LIKE '%币安人生%'")
    sql = f'SELECT * FROM {table}'
    clauses = []
    if where:
        clauses.append(f'({where})')
    clauses.extend(exclusion)
    if clauses:
        sql += ' WHERE ' + ' AND '.join(clauses)
    if order_by:
        sql += f' ORDER BY {order_by}'
    cur.execute(sql, params)
    rows = [dict(r) for r in cur.fetchall()]
    with open(os.path.join(OUT_DIR, file_name), 'w', encoding='utf-8') as f:
        json.dump(rows, f, ensure_ascii=False, separators=(',', ':'))
    print(f'Exported {table} -> {file_name} ({len(rows)} rows)')


# Trades (all, including ignored outcomes) — used for trades page
export('trades', 'trades.json', order_by='date DESC')

# Realized only (win/loss) — used for dashboard, performance, symbols
export('trades', 'trades_realized.json', order_by='date DESC',
       where="outcome IN ('win', 'loss')")

# Open trades
export('open_trades', 'open_trades.json', order_by='date DESC')

# Active signals
export('active_signals', 'active_signals.json', order_by='added_at DESC')

# Whitelist
export('whitelist', 'whitelist.json', order_by='symbol')

# Aggregates computed in Python
cur = conn.cursor()
NO_DELISTED = " AND COALESCE(symbol, '') NOT LIKE '%币安人生%' AND COALESCE(base_symbol, '') NOT LIKE '%币安人生%'"

# Overall stats (realized)
cur.execute('''
    SELECT COUNT(*) as total,
           SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) as wins,
           SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END) as losses,
           ROUND(AVG(profit_pct), 2) as avg_profit,
           ROUND(SUM(profit_pct), 2) as total_profit
    FROM trades WHERE outcome IN ('win', 'loss')
''' + NO_DELISTED)
row = cur.fetchone()
overall = dict(row)
total = overall['total'] or 0
wins = overall['wins'] or 0
overall['win_rate'] = round(wins / total * 100, 1) if total else 0
with open(os.path.join(OUT_DIR, 'overall.json'), 'w', encoding='utf-8') as f:
    json.dump(overall, f, ensure_ascii=False, separators=(',', ':'))
print('Exported overall.json')

# Method stats (realized)
cur.execute('''
    SELECT method,
           COUNT(*) as count,
           ROUND(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 1) as win_rate,
           ROUND(AVG(profit_pct), 2) as avg_profit,
           ROUND(SUM(profit_pct), 2) as total_profit,
           ROUND(AVG(duration_hours), 2) as avg_duration_hours
    FROM trades WHERE outcome IN ('win', 'loss')
''' + NO_DELISTED + '''
    GROUP BY method ORDER BY count DESC
''')
methods = [dict(r) for r in cur.fetchall()]
with open(os.path.join(OUT_DIR, 'methods.json'), 'w', encoding='utf-8') as f:
    json.dump(methods, f, ensure_ascii=False, separators=(',', ':'))
print(f'Exported methods.json ({len(methods)} methods)')

# Monthly stats (realized)
cur.execute('''
    SELECT substr(date, 1, 7) as month,
           COUNT(*) as count,
           ROUND(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 1) as win_rate,
           ROUND(SUM(profit_pct), 2) as total_profit
    FROM trades WHERE outcome IN ('win', 'loss')
''' + NO_DELISTED + '''
    GROUP BY month ORDER BY month DESC
''')
monthly = [dict(r) for r in cur.fetchall()]
with open(os.path.join(OUT_DIR, 'monthly.json'), 'w', encoding='utf-8') as f:
    json.dump(monthly, f, ensure_ascii=False, separators=(',', ':'))
print(f'Exported monthly.json ({len(monthly)} months)')

# Symbol stats (realized)
cur.execute('''
    SELECT base_symbol as symbol, COUNT(*) as total,
           SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) as wins,
           SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END) as losses,
           ROUND(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 1) as win_rate,
           ROUND(AVG(profit_pct), 2) as avg_profit,
           ROUND(SUM(profit_pct), 2) as total_profit,
           MAX(date) as last_trade
    FROM trades WHERE outcome IN ('win', 'loss')
''' + NO_DELISTED + '''
    GROUP BY base_symbol ORDER BY total DESC
''')
symbols = [dict(r) for r in cur.fetchall()]
for r in symbols:
    r['losses'] = r['losses'] or 0
with open(os.path.join(OUT_DIR, 'symbols.json'), 'w', encoding='utf-8') as f:
    json.dump(symbols, f, ensure_ascii=False, separators=(',', ':'))
print(f'Exported symbols.json ({len(symbols)} symbols)')

# Counts for dashboard KPI cards
counts = {}
for t in ['open_trades', 'active_signals', 'blacklist']:
    cur.execute(f'SELECT COUNT(*) as n FROM {t}')
    counts[t] = cur.fetchone()['n']
with open(os.path.join(OUT_DIR, 'counts.json'), 'w', encoding='utf-8') as f:
    json.dump(counts, f, ensure_ascii=False, separators=(',', ':'))
print(f'Exported counts.json: {counts}')

# Check if columns exist in trades table for FIX 88E export enhancement
cur.execute("PRAGMA table_info(trades)")
trade_cols = [col[1] for col in cur.fetchall()]
extra_cols = [c for c in ['confidence', 'imbalance_pct', 'method', 'ai_reasoning'] if c in trade_cols]
if extra_cols:
    print(f"Trades export includes FIX 88E columns: {extra_cols}")

# Funnel summary export (static/data/funnel.json) read from gate_funnel.db if available
FUNNEL_DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'data', 'gate_funnel.db')
funnel_data = {"cycles": [], "near_misses": [], "totals": {"cycles": 0, "signals": 0, "gate_rejections": 0}}
if os.path.exists(FUNNEL_DB_PATH):
    try:
        fconn = sqlite3.connect(FUNNEL_DB_PATH)
        fconn.row_factory = sqlite3.Row
        fcur = fconn.cursor()
        fcur.execute("SELECT name FROM sqlite_master WHERE type='table'")
        tables = [t['name'] for t in fcur.fetchall()]
        if 'funnel_cycles' in tables:
            fcur.execute("SELECT * FROM funnel_cycles ORDER BY started_at DESC LIMIT 50")
            funnel_data["cycles"] = [dict(r) for r in fcur.fetchall()]
        if 'near_misses' in tables:
            fcur.execute("SELECT * FROM near_misses ORDER BY created_at DESC LIMIT 50")
            funnel_data["near_misses"] = [dict(r) for r in fcur.fetchall()]
        fconn.close()
        print("Exported funnel data from gate_funnel.db")
    except Exception as e:
        print(f"Could not read gate_funnel.db: {e}")

with open(os.path.join(OUT_DIR, 'funnel.json'), 'w', encoding='utf-8') as f:
    json.dump(funnel_data, f, ensure_ascii=False, separators=(',', ':'))

# Economic View snapshot (Faz 0.5 + 1). The quarantine rule lives in
# scripts/quarantine.py (single source of truth); this export enriches the
# CSV-side report with realized stats straight from SQLite (overall/monthly
# aggregates above). Quarantined ops rows are excluded from all economic
# numbers; kept cancels count as real bag-hold outcomes.
try:
    import quarantine as _quar

    qrep = _quar.build_report()
    realized_monthly = {r['month']: r for r in monthly}
    lp = qrep['label_preview']
    lp['positives_realized'] = overall['wins'] or 0
    lp['negatives_stop_loss'] = overall['losses'] or 0
    lp['negative_pool_total'] = (overall['losses'] or 0) + lp['negatives_real_cancel']
    lp['economic_dataset_rows'] = (overall['total'] or 0) + qrep['kept']['rows']

    ev_monthly = []
    for m in sorted(set(realized_monthly) | {x['month'] for x in qrep['monthly']}):
        rm = realized_monthly.get(m, {})
        cm = next((x for x in qrep['monthly'] if x['month'] == m), {})
        kept_pnl_m = round(cm.get('kept_pnl', 0.0), 2)
        ev_monthly.append({
            'month': m,
            'realized_count': rm.get('count', 0),
            'realized_profit': rm.get('total_profit', 0.0),
            'kept_cancel_pnl': kept_pnl_m,
            'quarantined_pnl': round(cm.get('quarantined_pnl', 0.0), 2),
            'combined': round(rm.get('total_profit', 0.0) + kept_pnl_m, 2),
        })

    realized_profit = overall['total_profit'] or 0.0
    kept_pnl = qrep['kept']['sum_pnl']
    economic_view = {
        'rule_version': qrep['rule_version'],
        'params': qrep['params'],
        'generated': datetime.now(timezone.utc).isoformat(timespec='seconds'),
        'realized': {
            'total': overall['total'] or 0,
            'wins': overall['wins'] or 0,
            'losses': overall['losses'] or 0,
            'win_rate': overall['win_rate'] or 0.0,
            'total_profit': realized_profit,
        },
        'cancels': {
            'filled': qrep['pool']['filled_cancels'],
            'quarantined': qrep['quarantine'],
            'kept': qrep['kept'],
        },
        'economic_totals': {
            'rows': (overall['total'] or 0) + qrep['kept']['rows'],
            'total_pnl': round(realized_profit + kept_pnl, 2),
        },
        'label_preview': lp,
        'ops_events': qrep['ops_events'],
        'review_events': qrep['review_events'],
        'top_real_events': qrep['top_real_events'],
        'monthly': ev_monthly,
    }
    with open(os.path.join(OUT_DIR, 'economic_view.json'), 'w', encoding='utf-8') as f:
        json.dump(economic_view, f, ensure_ascii=False, separators=(',', ':'))
    print(f"Exported economic_view.json (rule {qrep['rule_version']}: "
          f"{qrep['quarantine']['rows']} quarantined / {qrep['kept']['rows']} kept cancels)")
except Exception as e:
    print(f'Could not build economic_view.json: {e}')

conn.close()
print('Done.')

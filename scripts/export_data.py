import sqlite3
import os
import json

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'data', 'trade_history.db')
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'static', 'data')

os.makedirs(OUT_DIR, exist_ok=True)


def normalize_risk(value):
    if value is None:
        return 'MODERATE'
    v = str(value).strip().upper()
    return {
        'LOW': 'LOW', 'MODERATE': 'MODERATE', 'HIGH': 'HIGH',
        'MEDIUM': 'MODERATE', 'UNKNOWN': 'MODERATE', '': 'MODERATE',
    }.get(v, 'MODERATE')


def first_exchange(value):
    if not value:
        return ''
    return str(value).split(',')[0].strip()


def fmt_usdc(v):
    """Format a price as USDC with dynamic precision (no dollar sign)."""
    if v is None:
        return ''
    n = float(v)
    if n == 0:
        return '0.00 USDC'
    a = abs(n)
    if a >= 100:
        return f"{n:,.2f} USDC"
    if a >= 1:
        s = f"{n:,.4f}"
        if '.' in s:
            ip, dp = s.split('.')
            dp = dp.rstrip('0')
            if len(dp) < 2:
                dp = dp.ljust(2, '0')
            s = ip + '.' + dp
        return s + ' USDC'
    if a >= 0.01:
        s = f"{n:.6f}"
        if '.' in s:
            ip, dp = s.split('.')
            dp = dp.rstrip('0')
            if len(dp) < 4:
                dp = dp.ljust(4, '0')
            s = ip + '.' + dp
        return s + ' USDC'
    s = f"{n:.10f}".rstrip('0').rstrip('.')
    return s + ' USDC'


def fmt_usdc_vol(v):
    """Format a volume as USDC with M/K/B suffix (no dollar sign)."""
    if v is None:
        return ''
    n = float(v)
    if n == 0:
        return '0.00 USDC'
    a = abs(n)
    if a >= 1e9:
        return f"{n/1e9:,.2f}B USDC"
    if a >= 1e6:
        return f"{n/1e6:,.2f}M USDC"
    if a >= 1e3:
        return f"{n/1e3:,.2f}K USDC"
    return fmt_usdc(n)


def fmt_pct(v, signed=True):
    if v is None:
        return ''
    sign = '+' if (signed and float(v) > 0) else ''
    return f"{sign}{float(v):.2f}%"


def generate_ai_reasoning(row):
    """Build a deterministic English signal note from stored fields only."""
    direction = (row.get('direction') or 'Long').strip()
    symbol = row.get('symbol') or row.get('base_symbol') or ''
    exchange = first_exchange(row.get('exchange'))
    entry_price = row.get('entry_price')
    tp1_price = row.get('tp1_price')
    target_pct = row.get('target_pct')
    session = row.get('session')
    risk_level = normalize_risk(row.get('risk_level'))
    whale_passed = row.get('whale_methods_passed')
    whale_total = row.get('whale_methods_total') or 13
    imbalance_pct = row.get('imbalance_pct')
    volume_24h = row.get('volume_24h')
    change_24h = row.get('change_24h_pct')
    confidence = row.get('confidence')

    head_parts = [f"{direction} spot setup on {symbol} ({exchange})"]
    if entry_price is not None:
        head_parts.append(f"at entry {fmt_usdc(entry_price)}")
    if target_pct is not None and tp1_price not in (None, 0):
        head_parts.append(f"targeting {fmt_pct(target_pct)} ({fmt_usdc(tp1_price)})")
    head = " ".join(head_parts) + "."

    tail_parts = []
    if session:
        tail_parts.append(f"Signal generated during {session} session")
    tail_parts.append(f"Under {risk_level} risk profile")

    extra = []
    if whale_passed is not None:
        extra.append(f"Whale Methods: {int(whale_passed)}/{int(whale_total)}")
    if imbalance_pct is not None:
        extra.append(f"Imbalance: {fmt_pct(imbalance_pct)}")
    if volume_24h is not None:
        extra.append(f"24h Vol: {fmt_usdc_vol(volume_24h)}")
    if change_24h is not None:
        extra.append(f"24h Change: {fmt_pct(change_24h)}")
    if confidence is not None:
        extra.append(f"AI Confidence: {int(confidence)}%")
    if extra:
        tail_parts.append("(" + ", ".join(extra) + ")")

    tail = ". ".join(tail_parts) + "."
    return head + " " + tail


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

    # Future-proofing: no exported trade should ever render an empty
    # AI Reasoning / Signal Note. Fill any missing value with a
    # deterministic English note built from stored fields only.
    if table == 'trades':
        filled = 0
        for row in rows:
            if not row.get('ai_reasoning') or str(row.get('ai_reasoning')).strip() == '':
                row['ai_reasoning'] = generate_ai_reasoning(row)
                filled += 1
        if filled:
            print(f'  backfilled ai_reasoning for {filled} rows in {file_name}')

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

conn.close()
print('Done.')

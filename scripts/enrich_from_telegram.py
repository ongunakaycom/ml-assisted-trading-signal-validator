# -*- coding: utf-8 -*-
"""Enrich trade_history.db from telegram/result.json (idempotent, re-runnable).

Parses every Telegram message into two structured tables and back-fills flat
ML feature columns on `trades`:

  signal_intel   - one row per parsed SIGNAL message (old + new bot formats)
  trade_outcomes - one row per parsed OUTCOME message (targets achieved/cancelled)
  trades.*       - session, gate evaluation, whale/flow features, volume,
                   AI risk, signal linkage, duration_hours backfill

Re-run after exporting a fresh Telegram JSON (e.g. to cover the missing
November 2026 range); everything is keyed by message id so re-runs upsert.

Usage:  python scripts/enrich_from_telegram.py [--reset] [path/to/result.json]

  --reset  clear signal_intel + trade_outcomes before re-importing
"""
import json, re, sqlite3, sys, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DB = ROOT / 'data' / 'trade_history.db'
_ARGS = [a for a in sys.argv[1:]]
RESET = '--reset' in _ARGS
_POS = [a for a in _ARGS if not a.startswith('--')]
JSON_PATH = Path(_POS[0]) if _POS else ROOT / 'telegram' / 'result.json'

# ---------------------------------------------------------------- parsing
NUM = r'[\d.,]+'

def fnum(v):
    if v is None:
        return None
    v = v.replace(',', '').strip()
    try:
        return float(v)
    except ValueError:
        return None

def text_of(m):
    t = m.get('text')
    if isinstance(t, list):
        return ''.join((x.get('text', '') if isinstance(x, dict) else str(x)) for x in t)
    return str(t or '')

def period_minutes(p):
    days = float((re.search(r'(\d+)\s*day', p) or [None, 0])[1] or 0)
    hrs = float((re.search(r'(\d+)\s*hr', p) or [None, 0])[1] or 0)
    mins = float((re.search(r'(\d+)\s*min', p) or [None, 0])[1] or 0)
    return round(days * 1440 + hrs * 60 + mins, 1) or None

# Outcome header shared by the signal guard and the outcome parser
OUTCOME_RE = re.compile(
    r'#([A-Z0-9]{1,12})/(USDC|USDT|USDT_M)\s*[^\nA-Za-z]*'
    r'(All targets achieved|All entries achieved|Cancelled)', re.I)

def parse_signal(mid, posted, t):
    """Parse one signal message (new format with Gate:, or legacy format)."""
    if OUTCOME_RE.search(t):
        return None  # outcome message, not a signal
    if not re.search(r'(Market Entry|Entry Price|Take[- ]Profit)', t):
        return None  # not a signal post (random channel chatter)
    sym = re.search(r'#([A-Z0-9]{1,12})/(USDC|USDT|USDT_M)', t)
    if not sym:
        return None
    base, quote = sym.group(1), sym.group(2).replace('_M', '')
    is_new = 'Gate:' in t
    dtm = re.search(r'Date\s*&\s*Time:\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})', t)
    sig = {
        'message_id': mid, 'posted_at': posted, 'symbol': f'{base}/{quote}',
        'base': base, 'quote': quote, 'format': 'new' if is_new else 'old',
        'bot': (re.search(r'Bot:\s*(\S[^\n]*?)\s*(?:Exchange|$)', t) or [None, None])[1],
        'exchange': (re.search(r'Exchange:\s*([^\n]+)', t) or [None, None])[1],
        'signal_utc': f'{dtm.group(1)} {dtm.group(2)}' if dtm else None,
        'session': (re.search(r'Session:\s*([A-Z]+)', t) or [None, None])[1],
        'entry_price': None, 'tp_price': None, 'target_pct': None,
        'amount_pct': None, 'rr_ratio': None, 'confidence': None,
        'gate': None, 'gate_score': None, 'gate_score_max': None,
        'pre_pump': None, 'breakout': None,
        'whale_methods_passed': None, 'whale_methods_total': None,
        'imbalance_pct': None, 'order_flow_imbalance_score': None,
        'volume_24h': None, 'change_24h_pct': None,
        'stage': None, 'expected_resolution': None, 'action': None,
        'ai_status': None, 'risk_level': None, 'ai_text': None,
    }
    if is_new:
        sig['entry_price'] = fnum((re.search(r'Market Entry:\s*(' + NUM + ')', t) or [None, None])[1])
        sig['tp_price'] = fnum((re.search(r'Take Profit:\s*\n?\s*(' + NUM + ')', t) or [None, None])[1])
        sig['amount_pct'] = fnum((re.search(r'Amount:\s*(' + NUM + ')%', t) or [None, None])[1])
        g = re.search(r'Gate:\s*(GATE_[A-Z0-9_]+)', t)
        sig['gate'] = g.group(1) if g else None
        sc = re.search(r'Score:\s*(\d+)\s*/\s*(\d+)', t)
        if sc:
            sig['gate_score'], sig['gate_score_max'] = int(sc.group(1)), int(sc.group(2))
        wm = re.search(r'Whale Methods:\s*(\d+)\s*/\s*(\d+)', t)
        if wm:
            sig['whale_methods_passed'], sig['whale_methods_total'] = int(wm.group(1)), int(wm.group(2))
        ai = re.search(r'AI:\s*(APPROVED|REJECTED)\s*\((\d+)%,\s*Risk:\s*(\w+)\)', t)
        if ai:
            sig['ai_status'], sig['confidence'], sig['risk_level'] = ai.group(1), fnum(ai.group(2)), ai.group(3)
        if 'AI Analysis:' in t:
            sig['ai_text'] = t.split('AI Analysis:', 1)[1].strip()
            ofs = re.search(r'imbalance score (?:reaches|of|is|at)\s+([\d.]+)', sig['ai_text'], re.I)
            if ofs:
                sig['order_flow_imbalance_score'] = fnum(ofs.group(1))
    else:
        entries = [fnum(x) for x in re.findall(r'Entry Price:\s*\$?(' + NUM + ')', t)]
        entries = [x for x in entries if x is not None]
        if entries:
            sig['entry_price'] = round(sum(entries) / len(entries), 10)
        tp = re.search(r'Take-Profit:\s*\$?(' + NUM + r')\s*(?:USDC|USDT)?\s*\(\+([\d.]+)%\)', t)
        if tp:
            sig['tp_price'], sig['target_pct'] = fnum(tp.group(1)), fnum(tp.group(2))
        rr = re.search(r'Risk-Reward:\s*1\s*:\s*([\d.]+)', t)
        sig['rr_ratio'] = fnum(rr.group(1)) if rr else None
        cf = re.search(r'Confidence:\s*(\d+)%', t)
        sig['confidence'] = fnum(cf.group(1)) if cf else None
        st = re.search(r'(?:📈|📌)\s*Stage:\s*([^\n]+)', t)
        sig['stage'] = st.group(1).strip() if st else None
        er = re.search(r'Expected resolution:\s*([^\n]+)', t)
        sig['expected_resolution'] = er.group(1).strip() if er else None
        ac = re.search(r'Action:\s*([^\n]+)', t)
        sig['action'] = ac.group(1).strip() if ac else None
    # Fields shared by both formats (legacy posts often carry these too).
    if sig['pre_pump'] is None:
        pp = re.search(r'Pre-Pump(?:\s+Detected)?:\s*[^\nA-Za-z]*(YES|NO)\b', t, re.I)
        if pp:
            sig['pre_pump'] = 1 if pp.group(1).upper() == 'YES' else 0
    if sig['breakout'] is None:
        bo = re.search(r'Breakout(?:\s+Confirmed)?:\s*[^\nA-Za-z]*(YES|NO)\b', t, re.I)
        if bo:
            sig['breakout'] = 1 if bo.group(1).upper() == 'YES' else 0
    if sig['whale_methods_passed'] is None:
        wm = re.search(r'(?:Whale Activity|Pre-Pump Signals):\s*(\d+)\s*/\s*(\d+)', t)
        if wm:
            sig['whale_methods_passed'], sig['whale_methods_total'] = int(wm.group(1)), int(wm.group(2))
    if sig['whale_methods_passed'] is None:
        wm = re.search(r'Whale Detection Methods:\s*(\d+)\s*/\s*(\d+)', t)
        if wm:
            sig['whale_methods_passed'], sig['whale_methods_total'] = int(wm.group(1)), int(wm.group(2))
    if sig['imbalance_pct'] is None:
        sig['imbalance_pct'] = fnum((re.search(r'Imbalance:\s*([+-]?[\d.]+)%', t) or [None, None])[1])
    if sig['amount_pct'] is None:
        am = re.search(r'(?:Final\s+)?Amount:\s*([\d.]+)%', t)
        if am:
            sig['amount_pct'] = fnum(am.group(1))
    if sig['risk_level'] is None:
        rk = re.search(r'Risk Level:\s*(LOW|MEDIUM|MODERATE|HIGH|EXTREME)', t, re.I)
        if rk:
            sig['risk_level'] = rk.group(1).upper()
    if sig['risk_level'] is None:
        sig['risk_level'] = 'MODERATE'
    # Canonical risk set is LOW / MODERATE / HIGH: normalize legacy MEDIUM to MODERATE.
    if sig['risk_level'] == 'MEDIUM':
        sig['risk_level'] = 'MODERATE'
    sig['volume_24h'] = fnum((re.search(r'Volume 24h:\s*\$?(' + NUM + ')', t) or [None, None])[1])
    sig['change_24h_pct'] = fnum((re.search(r'24h Change:\s*([+-]?[\d.]+)%', t) or [None, None])[1])
    if sig['tp_price'] and not sig['target_pct'] and sig['entry_price']:
        sig['target_pct'] = round((sig['tp_price'] - sig['entry_price']) / sig['entry_price'] * 100, 2)
    return sig

def parse_outcome(mid, posted, t):
    """Parse one outcome message (All targets/entries achieved, Cancelled)."""
    head = OUTCOME_RE.search(t)
    if not head:
        return None
    base, quote, status_raw = head.group(1), head.group(2).replace('_M', ''), head.group(3).lower()
    status = {'all targets achieved': 'ALL_TARGETS_ACHIEVED',
              'all entries achieved': 'ALL_ENTRIES_ACHIEVED',
              'cancelled': 'CANCELLED'}[status_raw]
    o = {'message_id': mid, 'posted_at': posted, 'symbol': f'{base}/{quote}', 'base': base,
         'quote': quote, 'status': status, 'profit_pct': None, 'profit_abs_usdc': None,
         'avg_entry_price': None, 'period': None, 'period_minutes': None, 'signal_message_id': None}
    pr = re.search(r'Profit:\s*([+-]?[\d.]+)\s*USDC\s*\(([+-]?[\d.]+)%\)', t)
    pp = re.search(r'Profit:\s*([+-]?[\d.]+)%', t)
    if pr:
        o['profit_abs_usdc'], o['profit_pct'] = fnum(pr.group(1)), fnum(pp.group(2) if pp else pr.group(2))
    elif pp:
        o['profit_pct'] = fnum(pp.group(1))
    av = re.search(r'Average Entry Price:\s*\$?(' + NUM + ')', t)
    o['avg_entry_price'] = fnum(av.group(1)) if av else None
    pd = re.search(r'Period:\s*([^\n⏰]+)', t)
    if pd:
        o['period'] = pd.group(1).strip()
        o['period_minutes'] = period_minutes(o['period'])
    return o

def parse_duration_hours(d):
    days = float((re.search(r'(\d+)\s*day', d) or [None, 0])[1] or 0)
    hrs = float((re.search(r'(\d+)\s*hr', d) or [None, 0])[1] or 0)
    mins = float((re.search(r'(\d+)\s*min', d) or [None, 0])[1] or 0)
    return round(days * 24 + hrs + mins / 60.0, 4) or None

# ---------------------------------------------------------------- schema
def add_col(cur, table, col, decl):
    cols = [r[1] for r in cur.execute(f'PRAGMA table_info({table})')]
    if col not in cols:
        cur.execute(f'ALTER TABLE {table} ADD COLUMN {col} {decl}')
        print(f'  + {table}.{col} {decl}')

cur.executescript if False else None  # (placeholder, not used)

TRADE_COLS = [
    ('signal_message_id', 'INTEGER'), ('signal_utc', 'TEXT'), ('session', 'TEXT'),
    ('gate_score', 'INTEGER'), ('gate_score_max', 'INTEGER'),
    ('pre_pump', 'INTEGER'), ('breakout', 'INTEGER'),
    ('whale_methods_passed', 'INTEGER'), ('whale_methods_total', 'INTEGER'),
    ('order_flow_imbalance_score', 'REAL'), ('volume_24h', 'REAL'),
    ('change_24h_pct', 'REAL'), ('risk_level', 'TEXT'), ('amount_pct', 'REAL'),
    ('rr_ratio', 'REAL'), ('target_pct', 'REAL'), ('stage', 'TEXT'), ('ai_status', 'TEXT'),
]

def ensure_schema(conn):
    cur = conn.cursor()
    cur.execute('''CREATE TABLE IF NOT EXISTS signal_intel (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER UNIQUE, posted_at TEXT, signal_utc TEXT,
        symbol TEXT, base TEXT, quote TEXT, exchange TEXT, bot TEXT, format TEXT,
        session TEXT, entry_price REAL, tp_price REAL, target_pct REAL,
        amount_pct REAL, rr_ratio REAL, confidence REAL,
        gate TEXT, gate_score INTEGER, gate_score_max INTEGER,
        pre_pump INTEGER, breakout INTEGER,
        whale_methods_passed INTEGER, whale_methods_total INTEGER,
        imbalance_pct REAL, order_flow_imbalance_score REAL,
        volume_24h REAL, change_24h_pct REAL,
        stage TEXT, expected_resolution TEXT, action TEXT,
        ai_status TEXT, risk_level TEXT, ai_text TEXT,
        outcome_message_id INTEGER, outcome_status TEXT,
        outcome_profit_pct REAL, outcome_period TEXT, outcome_period_minutes REAL,
        trade_id INTEGER, updated_at TEXT)''')
    cur.execute('''CREATE TABLE IF NOT EXISTS trade_outcomes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER UNIQUE, posted_at TEXT, symbol TEXT, base TEXT, quote TEXT,
        status TEXT, profit_pct REAL, profit_abs_usdc REAL, avg_entry_price REAL,
        period TEXT, period_minutes REAL, signal_message_id INTEGER)''')
    cur.execute('CREATE INDEX IF NOT EXISTS idx_sigintel_base ON signal_intel(base, signal_utc)')
    cur.execute('CREATE INDEX IF NOT EXISTS idx_sigout_base ON trade_outcomes(base, posted_at)')
    for col, decl in TRADE_COLS:
        add_col(cur, 'trades', col, decl)
    conn.commit()
    return cur

# ---------------------------------------------------------------- main
def main():
    d = json.loads(JSON_PATH.read_text(encoding='utf-8'))
    msgs = [m for m in d['messages'] if m.get('type') == 'message']

    signals, outcomes = [], []
    for m in msgs:
        t = text_of(m)
        s = parse_signal(m['id'], m['date'], t)
        if s:
            signals.append(s)
            continue
        o = parse_outcome(m['id'], m['date'], t)
        if o:
            outcomes.append(o)

    print(f'parsed: {len(signals)} signals ({sum(1 for s in signals if s["format"] == "new")} new / '
          f'{sum(1 for s in signals if s["format"] == "old")} old), {len(outcomes)} outcomes')

    # pair outcomes -> preceding signal of same symbol whose telegram-posted time
    # is closest to (outcome_posted - period); same export timezone on both sides.
    by_base = {}
    for s in signals:
        if s['posted_at'] and s['base']:
            by_base.setdefault(s['base'], []).append(s)
    for b in by_base:
        by_base[b].sort(key=lambda x: x['posted_at'])
    paired = 0
    for o in outcomes:
        cands = by_base.get(o['base'], [])
        if not cands:
            continue
        anchor = o['period_minutes']
        best, best_diff = None, None
        # nearest preceding signal, scored by period-consistency when available
        for s in cands:
            if s['posted_at'] > o['posted_at']:
                break
            gap_min = (datetime.datetime.fromisoformat(o['posted_at']) -
                       datetime.datetime.fromisoformat(s['posted_at'])).total_seconds() / 60
            if gap_min < -60 or gap_min > 45 * 24 * 60:
                continue
            score = abs(gap_min - anchor) if anchor else gap_min
            if best_diff is None or score < best_diff:
                best, best_diff = s, score
        # only link when the nearest signal is consistent with the reported period
        if best and anchor and best_diff > max(60.0, 0.5 * anchor):
            best = None
        if best:
            o['signal_message_id'] = best['message_id']
            best['outcome_message_id'] = o['message_id']
            best['outcome_status'] = o['status']
            best['outcome_profit_pct'] = o['profit_pct']
            best['outcome_period'] = o['period']
            best['outcome_period_minutes'] = o['period_minutes']
            paired += 1
    print(f'outcome->signal pairs: {paired}/{len(outcomes)}')

    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    cur = ensure_schema(conn)
    if RESET:
        cur.execute('DELETE FROM signal_intel')
        cur.execute('DELETE FROM trade_outcomes')
        print('reset: signal_intel + trade_outcomes cleared')
    now = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')

    # upsert signal_intel
    SIG_COLS = ['message_id', 'posted_at', 'signal_utc', 'symbol', 'base', 'quote', 'exchange',
                'bot', 'format', 'session', 'entry_price', 'tp_price', 'target_pct', 'amount_pct',
                'rr_ratio', 'confidence', 'gate', 'gate_score', 'gate_score_max', 'pre_pump',
                'breakout', 'whale_methods_passed', 'whale_methods_total', 'imbalance_pct',
                'order_flow_imbalance_score', 'volume_24h', 'change_24h_pct', 'stage',
                'expected_resolution', 'action', 'ai_status', 'risk_level', 'ai_text',
                'outcome_message_id', 'outcome_status', 'outcome_profit_pct', 'outcome_period',
                'outcome_period_minutes']
    for s in signals:
        s['updated_at'] = now
        row = [s.get(c) for c in SIG_COLS]
        cur.execute(f'''INSERT INTO signal_intel ({', '.join(SIG_COLS)}, updated_at)
                        VALUES ({', '.join('?' * len(SIG_COLS))}, ?)
                        ON CONFLICT(message_id) DO UPDATE SET
                        {', '.join(f'{c}=excluded.{c}' for c in SIG_COLS)}, updated_at=excluded.updated_at''',
                    row + [now])
    OUT_COLS = ['message_id', 'posted_at', 'symbol', 'base', 'quote', 'status', 'profit_pct',
                'profit_abs_usdc', 'avg_entry_price', 'period', 'period_minutes', 'signal_message_id']
    for o in outcomes:
        cur.execute(f'''INSERT INTO trade_outcomes ({', '.join(OUT_COLS)})
                        VALUES ({', '.join('?' * len(OUT_COLS))})
                        ON CONFLICT(message_id) DO UPDATE SET
                        {', '.join(f'{c}=excluded.{c}' for c in OUT_COLS)}''',
                    [o.get(c) for c in OUT_COLS])
    conn.commit()
    print(f'signal_intel rows: {cur.execute("SELECT COUNT(*) FROM signal_intel").fetchone()[0]}')
    print(f'trade_outcomes rows: {cur.execute("SELECT COUNT(*) FROM trade_outcomes").fetchone()[0]}')

    # ---- enrich trades: match each trade to a signal by symbol + entry time
    sig_idx = {}
    for s in signals:
        if s['signal_utc']:
            sig_idx.setdefault(s['base'], []).append(s)
    for b in sig_idx:
        sig_idx[b].sort(key=lambda x: x['signal_utc'])

    def base_of(trade):
        b = trade['base_symbol'] or trade['clean_symbol'] or ''
        b = re.sub(r'(USDC|USDT|USD)$', '', b)
        return b

    updated, matched_new, matched_old = 0, 0, 0
    for tr in cur.execute('SELECT * FROM trades').fetchall():
        base = base_of(tr)
        quote = 'USDT' if (tr['symbol'] or '').endswith('USDT') else 'USDC'
        # open time = trade.date (Cornix Date = signal/entry time).
        # Tight 20-min window as before; allow up to 90 min only when both
        # entry and TP prices agree (some Cornix rows are timestamp-shifted
        # or use the averaged multi-entry price).
        def close_rel(a, b):
            if a is None or b is None:
                return True
            try:
                a, b = float(a), float(b)
            except (TypeError, ValueError):
                return True
            return abs(a - b) <= 0.005 * max(abs(a), abs(b), 1e-12)
        cands = []
        for s in sig_idx.get(base, []):
            if s['quote'] != quote:
                continue
            diff = abs((datetime.datetime.strptime(tr['date'], '%Y-%m-%d %H:%M:%S') -
                        datetime.datetime.strptime(s['signal_utc'], '%Y-%m-%d %H:%M:%S')).total_seconds())
            if diff <= 90 * 60 and (
                    diff <= 20 * 60 or (
                        close_rel(tr['entry_price'], s['entry_price']) and
                        close_rel(tr['tp1_price'], s['tp_price']))):
                ex_bonus = 1 if (s['exchange'] and tr['exchange'] and s['exchange'] == tr['exchange']) else 0
                cands.append((diff, -ex_bonus, s))
        if not cands:
            continue
        cands.sort(key=lambda x: (x[0], x[1], x[2]['signal_utc']))
        s = cands[0][2]
        vals = {
            'signal_message_id': s['message_id'], 'signal_utc': s['signal_utc'],
            'session': s['session'], 'gate_score': s['gate_score'], 'gate_score_max': s['gate_score_max'],
            'pre_pump': s['pre_pump'], 'breakout': s['breakout'],
            'whale_methods_passed': s['whale_methods_passed'], 'whale_methods_total': s['whale_methods_total'],
            'order_flow_imbalance_score': s['order_flow_imbalance_score'], 'volume_24h': s['volume_24h'],
            'change_24h_pct': s['change_24h_pct'], 'risk_level': s['risk_level'],
            'amount_pct': s['amount_pct'], 'rr_ratio': s['rr_ratio'], 'target_pct': s['target_pct'],
            'stage': s['stage'], 'ai_status': s['ai_status'],
        }
        # method/gate: gate from a matched signal is authoritative for ML gate
        # attribution; legacy heuristic labels (Whale/Breakout/Standard/Unknown)
        # are replaced by the bot's own GATE_x naming.
        if s['gate'] and tr['method'] != s['gate']:
            vals['method'] = s['gate']
        elif tr['method'] in (None, '', 'Unknown') and s['gate']:
            vals['method'] = s['gate']
        if tr['confidence'] is None and s['confidence']:  # legacy format posts 0% — don't pollute AI confidence
            vals['confidence'] = s['confidence']
        if tr['imbalance_pct'] is None and s['imbalance_pct'] is not None:
            vals['imbalance_pct'] = s['imbalance_pct']
        if tr['ai_reasoning'] is None and s['ai_text']:
            vals['ai_reasoning'] = s['ai_text'][:1000]
        sets = ', '.join(f'{k}=?' for k in vals)
        cur.execute(f'UPDATE trades SET {sets} WHERE id=?', list(vals.values()) + [tr['id']])
        # link signal_intel back to the trade
        cur.execute('UPDATE signal_intel SET trade_id=? WHERE message_id=? AND trade_id IS NULL',
                    (tr['id'], s['message_id']))
        updated += 1
        if s['format'] == 'new':
            matched_new += 1
        else:
            matched_old += 1

    # backfill duration_hours from duration text (live rows had it NULL)
    dh = 0
    for tr in cur.execute("SELECT id, duration FROM trades WHERE duration_hours IS NULL AND duration IS NOT NULL").fetchall():
        h = parse_duration_hours(tr['duration'])
        if h is not None:
            cur.execute('UPDATE trades SET duration_hours=? WHERE id=?', (h, tr['id']))
            dh += 1

    # backfill duration_hours (time-to-target) from the paired outcome message's Period
    dp = 0
    for tr in cur.execute('''SELECT t.id AS id, si.outcome_period_minutes AS pm FROM trades t
                             JOIN signal_intel si ON si.message_id = t.signal_message_id
                             WHERE t.duration_hours IS NULL AND si.outcome_period_minutes IS NOT NULL''').fetchall():
        cur.execute('UPDATE trades SET duration_hours=? WHERE id=?', (round(tr['pm'] / 60.0, 4), tr['id']))
        dp += 1

    # legacy signals report "Confidence: 0%" — never let that masquerade as AI confidence
    cur.execute('UPDATE trades SET confidence=NULL WHERE confidence=0 AND signal_message_id IS NOT NULL')

    # link trade_id on signal_intel via trade's signal_message_id
    cur.execute('''UPDATE signal_intel SET trade_id=(SELECT id FROM trades t WHERE t.signal_message_id=signal_intel.message_id)
                   WHERE trade_id IS NULL''')
    conn.commit()

    print(f'trades enriched: {updated} (new-format {matched_new}, old-format {matched_old})')
    print(f'duration_hours backfilled: {dh} (duration text) + {dp} (outcome Period)')
    print('\n== gate coverage on trades ==')
    for r in cur.execute("SELECT COALESCE(method,'(null)') m, COUNT(*) n FROM trades GROUP BY method ORDER BY n DESC"):
        print(f'  {r["m"]}: {r["n"]}')
    print('\n== realized trades by gate ==')
    for r in cur.execute("SELECT COALESCE(method,'(null)') m, COUNT(*) n, ROUND(AVG(profit_pct),2) avg_p, ROUND(AVG(duration_hours),2) avg_h FROM trades WHERE outcome IN ('win','loss') GROUP BY method ORDER BY n DESC"):
        print(f'  {r["m"]}: n={r["n"]} avg_pnl={r["avg_p"]}% avg_period={r["avg_h"]}h')
    print('\n== sample enriched rows (recent realized) ==')
    for r in cur.execute("SELECT date, symbol, method, session, gate_score, pre_pump, breakout, whale_methods_passed, whale_methods_total, imbalance_pct, volume_24h, change_24h_pct, risk_level, confidence, duration_hours FROM trades WHERE outcome IN ('win','loss') AND signal_message_id IS NOT NULL ORDER BY date DESC LIMIT 5"):
        print(' ', dict(r))
    conn.close()
    print('\nDONE')

if __name__ == '__main__':
    main()

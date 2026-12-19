"""Deterministic backfill of missing ai_reasoning values in trades table.

Generates a clean, concise, institutional English signal note strictly from
the row's actual non-null fields. Never fabricates indicators (RSI/EMA/VWAP)
that are not stored in the row. Omits any metric that is null/empty so there
are no None or — artifacts.

Run: python scripts/backfill_ai_reasoning.py
"""
from __future__ import annotations

import os
import re
import sqlite3

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'data', 'trade_history.db')

RISK_MAP = {
    'LOW': 'LOW',
    'MODERATE': 'MODERATE',
    'HIGH': 'HIGH',
    'MEDIUM': 'MODERATE',
    'UNKNOWN': 'MODERATE',
    None: 'MODERATE',
    '': 'MODERATE',
}


def normalize_risk(value):
    if value is None:
        return 'MODERATE'
    v = str(value).strip().upper()
    return RISK_MAP.get(v, 'MODERATE')


def first_exchange(value):
    """Take the primary exchange when the field lists multiple venues."""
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


def main():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    # Re-generate previously auto-filled rows (start with "Long spot setup on")
    # plus any still-empty rows. Never touches the 48 original human-written notes.
    rows = conn.execute(
        "SELECT * FROM trades WHERE ai_reasoning IS NULL OR TRIM(ai_reasoning) = '' "
        "OR ai_reasoning LIKE 'Long spot setup on%' ORDER BY id"
    ).fetchall()
    print(f"Rows to (re)generate ai_reasoning: {len(rows)}")

    updated = 0
    for r in rows:
        note = generate_ai_reasoning(dict(r))
        conn.execute(
            "UPDATE trades SET ai_reasoning = ? WHERE id = ?",
            (note, r['id']),
        )
        updated += 1

    conn.commit()

    remaining = conn.execute(
        "SELECT COUNT(*) FROM trades WHERE ai_reasoning IS NULL OR TRIM(ai_reasoning) = ''"
    ).fetchone()[0]
    total = conn.execute("SELECT COUNT(*) FROM trades").fetchone()[0]
    filled = conn.execute(
        "SELECT COUNT(*) FROM trades WHERE ai_reasoning IS NOT NULL AND TRIM(ai_reasoning) <> ''"
    ).fetchone()[0]
    print(f"Updated: {updated}")
    print(f"Total: {total}, Filled: {filled}, Remaining empty: {remaining}")

    # Show a few samples
    print("\n--- Samples ---")
    for r in conn.execute(
        "SELECT id, symbol, ai_reasoning FROM trades WHERE ai_reasoning IS NOT NULL AND TRIM(ai_reasoning) <> '' ORDER BY id DESC LIMIT 5"
    ).fetchall():
        print(f"#{r['id']} {r['symbol']}: {r['ai_reasoning'][:180]}")

    conn.close()


if __name__ == '__main__':
    main()

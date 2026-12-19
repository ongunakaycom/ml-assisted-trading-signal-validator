# -*- coding: utf-8 -*-
"""Include every SPOT signal outcome from Cornix CSV exports in trade_history.db.

Policy (user decision 2026-12-19):
  * Only Spot signals are evaluated: Coinbase Advanced Spot and Binance
    (the Telegram feed labels every Binance post as "Binance Spot"; the CSV
    export shortens that to "Binance").  Binance rows are no longer parked
    under IGNORED_FUTURES.
  * Cancelled signals are ignored: kept for audit as MANUAL_CANCEL /
    ignored_test and excluded from every metric.
  * All Targets Achieved -> TP_HIT / win
  * Stopped Out         -> SL_HIT / loss  (stop-loss losses ARE included)

Inputs:
  telegram/results.csv            (primary, authoritative Cornix export)
  telegram/closed-signals.csv     (optional supplemental export; only rows
                                   missing from results.csv are used)

The script is idempotent: rows already in the DB are matched by
(symbol, date) and refreshed from the CSV, missing rows are inserted.

Usage:
  python scripts/include_spot_outcomes.py [--extra-csv PATH] [--db PATH]
"""
import argparse
import csv
import re
import sqlite3
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "trade_history.db"
PRIMARY_CSV = ROOT / "telegram" / "results.csv"
EXTRA_CSV = ROOT / "telegram" / "closed-signals.csv"

REALIZED_MAP = {
    "all targets achieved": ("TP_HIT", "win"),
    "stopped out": ("SL_HIT", "loss"),
}
CANCELLED = {"cancelled", "canceled", "cancel"}

# Bot test signals that hit the temporary test stop-loss. The live Coinbase
# bot runs WITHOUT a stop-loss, so these are not real outcomes and must never
# be imported as realized losses (all four are Coinbase Advanced Spot).
EXCLUDED_TEST = {
    ("VVV/USDC", "2026-11-24 06:12:56"),
    ("NEAR/USDC", "2026-11-23 18:02:31"),
    ("PENGU/USDC", "2026-10-05 21:03:01"),
    ("AURORA/USDC", "2026-10-05 20:52:27"),
}

# Delisted / invalid markets that must never appear in the DB or exports.
EXCLUDED_SYMBOLS = {"币安人生/USDC", "币安人生USDC", "币安人生"}


def fnum(v):
    if v is None:
        return None
    s = str(v).replace(",", "").strip()
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def parse_duration_hours(d):
    d = str(d or "")
    days = float((re.search(r"(\d+)\s*day", d) or [None, 0])[1] or 0)
    hrs = float((re.search(r"(\d+)\s*hr", d) or [None, 0])[1] or 0)
    mins = float((re.search(r"(\d+)\s*min", d) or [None, 0])[1] or 0)
    if not (days or hrs or mins):
        return None
    return round(days * 24 + hrs + mins / 60.0, 4)


def is_spot_exchange(ex):
    ex = str(ex or "").strip()
    if not ex:
        return False
    return ex == "Binance" or "Spot" in ex


def base_symbol(sym):
    s = str(sym or "").upper().strip()
    return s.split("/")[0].strip() if "/" in s else s


def clean_symbol(sym):
    return str(sym or "").replace("/", "").replace("-", "").upper()


def load_rows(primary, extra):
    with open(primary, encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))
    seen = {(r["Date"], r["Symbol"], r["Exchanges"]) for r in rows}
    added = 0
    if extra and extra.exists():
        with open(extra, encoding="utf-8-sig", newline="") as f:
            for r in csv.DictReader(f):
                key = (r["Date"], r["Symbol"], r["Exchanges"])
                if key not in seen:
                    seen.add(key)
                    rows.append(r)
                    added += 1
    return rows, added


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--extra-csv", default=str(EXTRA_CSV))
    args = ap.parse_args()

    db_path = Path(args.db)
    extra = Path(args.extra_csv) if args.extra_csv else None
    rows, extra_added = load_rows(PRIMARY_CSV, extra)
    print("CSV rows: %d (%d supplemental from %s)" %
          (len(rows), extra_added, extra.name if extra else "-"))

    con = sqlite3.connect(db_path, timeout=30)
    con.row_factory = sqlite3.Row
    cur = con.cursor()
    cur.execute("PRAGMA busy_timeout=30000")

    def find_row(symbol, date, exchange):
        cands = cur.execute(
            "SELECT id, exchange, status, outcome FROM trades WHERE symbol=? AND date=?",
            (symbol, date)).fetchall()
        if not cands:
            return None
        for c in cands:
            if c["exchange"] == exchange:
                return c
        return cands[0] if len(cands) == 1 else None

    stats = {"updated_realized": 0, "inserted_realized": 0,
             "updated_cancelled": 0, "skipped_ambig": 0, "skipped_non_spot": 0,
             "skipped_delisted": 0}
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    new_ids = []

    for r in rows:
        ex = (r.get("Exchanges") or "").strip()
        if not is_spot_exchange(ex):
            stats["skipped_non_spot"] += 1
            continue
        date = (r.get("Date") or "").strip()
        symbol = (r.get("Symbol") or "").strip().upper()
        raw = (r.get("Status") or "").strip()
        key = raw.lower()
        existing = find_row(symbol, date, ex)

        if symbol in EXCLUDED_SYMBOLS or base_symbol(symbol) in EXCLUDED_SYMBOLS:
            # Delisted market: purge it if a previous run imported it and never
            # insert it again, regardless of the CSV row's status.
            if existing:
                cur.execute("DELETE FROM trades WHERE id=?", (existing["id"],))
                cur.execute("DELETE FROM signal_intel WHERE trade_id=?", (existing["id"],))
            stats["skipped_delisted"] += 1
            continue

        if key in CANCELLED:
            if existing and existing["status"] != "MANUAL_CANCEL":
                cur.execute(
                    "UPDATE trades SET status='MANUAL_CANCEL', outcome='ignored_test', "
                    "raw_status='MANUAL_CANCEL' WHERE id=?", (existing["id"],))
                stats["updated_cancelled"] += 1
            continue

        if key not in REALIZED_MAP:
            continue
        if (symbol, date) in EXCLUDED_TEST:
            # Test stop-loss trade: remove it if a previous run imported it.
            if existing:
                cur.execute("DELETE FROM trades WHERE id=?", (existing["id"],))
                cur.execute("DELETE FROM signal_intel WHERE trade_id=?",
                            (existing["id"],))
            continue
        status, outcome = REALIZED_MAP[key]

        entry = fnum(r.get("Average Entry Price")) or fnum(r.get("Filled Average Entry Price"))
        tp1 = fnum(r.get("TP1 Price"))
        sl = fnum(r.get("Stop Loss Price"))
        profit = fnum(r.get("Signal Gained Profit %"))
        duration = (r.get("Duration") or "").strip()
        dur_h = parse_duration_hours(duration)
        filled = fnum(r.get("Entry Targets % Filled"))
        direction = (r.get("Direction") or "Long").strip() or "Long"

        if existing:
            cur.execute(
                """UPDATE trades SET status=?, outcome=?, raw_status=?,
                       entry_price=COALESCE(?, entry_price),
                       tp1_price=COALESCE(?, tp1_price),
                       stop_loss_price=COALESCE(?, stop_loss_price),
                       profit_pct=COALESCE(?, profit_pct),
                       duration=COALESCE(NULLIF(?, ''), duration),
                       duration_hours=COALESCE(?, duration_hours),
                       filled_pct=COALESCE(?, filled_pct),
                       direction=?
                   WHERE id=?""",
                (status, outcome, status, entry, tp1, sl, profit, duration,
                 dur_h, filled, direction, existing["id"]))
            stats["updated_realized"] += 1
        else:
            cur.execute(
                """INSERT INTO trades
                   (date, symbol, clean_symbol, base_symbol, exchange, method,
                    status, direction, entry_price, tp1_price, stop_loss_price,
                    profit_pct, duration, duration_hours, filled_pct, outcome,
                    raw_status, created_at)
                   VALUES (?,?,?,?,?,'Whale',?,?,?,?,?,?,?,?,?,?,?,?)""",
                (date, symbol, clean_symbol(symbol), base_symbol(symbol), ex,
                 status, direction, entry, tp1 if tp1 is not None else 0.0,
                 sl if sl is not None else 0.0, profit if profit is not None else 0.0,
                 duration, dur_h, filled if filled is not None else 0.0,
                 outcome, status, now))
            stats["inserted_realized"] += 1
            new_ids.append(cur.lastrowid)

    con.commit()

    print("changes:", stats)
    print("inserted ids:", new_ids)
    print("\n== status/outcome distribution ==")
    for r in cur.execute(
            "SELECT status, outcome, COUNT(*) n, SUM(CASE WHEN status='TP_HIT' THEN 1 ELSE 0 END) wins "
            "FROM trades GROUP BY status, outcome ORDER BY n DESC"):
        print(" ", dict(r))
    row = cur.execute(
        "SELECT COUNT(*) total, SUM(status='TP_HIT') wins, SUM(status='SL_HIT') losses, "
        "ROUND(AVG(CASE WHEN status IN ('TP_HIT','SL_HIT') THEN profit_pct END),2) avg_p, "
        "ROUND(SUM(CASE WHEN status IN ('TP_HIT','SL_HIT') THEN profit_pct END),2) tot_p "
        "FROM trades").fetchone()
    total = row["wins"] + row["losses"]
    print("\nrealized: %d (wins %d / losses %d) win_rate %.1f%% avg %.2f%% total %.2f%%" %
          (total, row["wins"], row["losses"],
           (row["wins"] / total * 100) if total else 0, row["avg_p"] or 0, row["tot_p"] or 0))
    print("\n== realized by exchange ==")
    for r in cur.execute(
            "SELECT exchange, COUNT(*) n, SUM(status='TP_HIT') wins, SUM(status='SL_HIT') losses, "
            "ROUND(SUM(profit_pct),2) tot FROM trades WHERE status IN ('TP_HIT','SL_HIT') "
            "GROUP BY exchange"):
        print(" ", dict(r))
    con.close()


if __name__ == "__main__":
    main()

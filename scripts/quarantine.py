#!/usr/bin/env python3
"""Signal quarantine (Faz 0.5) — single source of truth.

Separates ops/test/bulk-cancel artifacts ("quarantine") from real market
outcomes ("kept") among *filled* cancelled signals in the Cornix CSV exports.
Unfilled cancels are class-1 (never entered) and never enter the pool at all.

Locked rule v1 (user-approved 2026-12-19, deterministic, no ML involved):

  1. Pool      : Status == Cancelled AND targets filled > 0.
                 est_close = date + duration (month-aware duration parser).
  2. Cluster   : single-linkage grouping of est_close with gap <= 45 min.
  3. OPS event : n >= 5 AND median duration < 12 h AND median |PnL| < 1%.
  4. Rescue    : rows inside OPS clusters with duration > 8 h AND PnL < -2%
                 are real bag-hold liquidations -> kept as REAL.
  5. Instant   : duration <= 15 min AND |PnL| <= 1% -> quarantine,
                 regardless of cluster (straggler test/bug flushes).
  6. Review    : OPS events whose median |PnL| falls in [0.8, 1.5]% get a
                 review flag (kept, not excluded — transparency only).
  7. Override  : manual corrections via EVENT_OVERRIDES / ROW_OVERRIDES.

Self-limiting property (verified on the 2025-10..2026-12 corpus): the 325
quarantined rows sum to only -20.6 PnL points, while kept real liquidation
sweeps alone (June 6: -1215.8) dwarf it — misclassification cost is bounded
by the flat-PnL criterion.

Pure stdlib: this module is imported by scripts/export_data.py and must not
require pandas/scikit-learn. Run directly for a verification summary:

    python scripts/quarantine.py
"""
from __future__ import annotations

import csv
import json
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path
from statistics import median

BASE_DIR = Path(__file__).resolve().parent.parent
TELEGRAM_DIR = BASE_DIR / "telegram"
CSV_SOURCES = [TELEGRAM_DIR / "closed-signals.csv", TELEGRAM_DIR / "results.csv"]
OUT_DIR = BASE_DIR / "static" / "data"

RULE_VERSION = "v1"

# ---- locked parameters -------------------------------------------------------
CLUSTER_GAP_MINUTES = 45.0
OPS_MIN_ROWS = 5
OPS_MAX_MEDIAN_DURATION_MINUTES = 720.0   # 12 h
OPS_MAX_MEDIAN_ABS_PNL_PCT = 1.0
RESCUE_MIN_DURATION_MINUTES = 480.0       # 8 h
RESCUE_MAX_PNL_PCT = -2.0
INSTANT_MAX_DURATION_MINUTES = 15.0
INSTANT_MAX_ABS_PNL_PCT = 1.0
REVIEW_ABS_PNL_BAND = (0.8, 1.5)

# ---- manual overrides (guard #7) --------------------------------------------
# Event overrides map an OPS event start timestamp ("YYYY-MM-DD HH:MM") to
# "real" or "ops". Row overrides map "<Date>|<Symbol>" to "real" or "ops".
# Applied after the deterministic rule; empty by default.
EVENT_OVERRIDES: dict[str, str] = {}
ROW_OVERRIDES: dict[str, str] = {}

_PARAMS = {
    "cluster_gap_minutes": CLUSTER_GAP_MINUTES,
    "ops_min_rows": OPS_MIN_ROWS,
    "ops_max_median_duration_minutes": OPS_MAX_MEDIAN_DURATION_MINUTES,
    "ops_max_median_abs_pnl_pct": OPS_MAX_MEDIAN_ABS_PNL_PCT,
    "rescue_min_duration_minutes": RESCUE_MIN_DURATION_MINUTES,
    "rescue_max_pnl_pct": RESCUE_MAX_PNL_PCT,
    "instant_max_duration_minutes": INSTANT_MAX_DURATION_MINUTES,
    "instant_max_abs_pnl_pct": INSTANT_MAX_ABS_PNL_PCT,
    "review_abs_pnl_band": list(REVIEW_ABS_PNL_BAND),
}


def parse_duration_minutes(text) -> float | None:
    """Month-aware duration parser.

    Cornix durations look like '5 hr 8 min', '2 days 12 hr',
    '1 month 10 days', '15 min'. Units: month=30d, week=7d, day, hr, min, sec.
    """
    if text is None:
        return None
    s = str(text).strip()
    if not s or s.lower() in {"nan", "none", "-"}:
        return None
    minutes = 0.0
    matched = False
    for pattern, factor in (
        (r"(\d+)\s*month", 43200.0),
        (r"(\d+)\s*week", 10080.0),
        (r"(\d+)\s*day", 1440.0),
        (r"(\d+)\s*hr", 60.0),
        (r"(\d+)\s*min", 1.0),
        (r"(\d+)\s*sec", 1.0 / 60.0),
    ):
        m = re.search(pattern, s, re.IGNORECASE)
        if m:
            minutes += int(m.group(1)) * factor
            matched = True
    return minutes if matched else None


def _f(value):
    if value is None:
        return None
    s = str(value).strip()
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _parse_date(text) -> datetime | None:
    s = str(text or "").strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        return None


def load_cancel_pool() -> list[dict]:
    """Load filled cancelled signals from the Cornix CSV exports (deduped)."""
    pool: list[dict] = []
    seen: set[tuple] = set()
    missing = [p for p in CSV_SOURCES if not p.exists()]
    if missing:
        raise FileNotFoundError(
            "Cornix CSV exports not found (gitignored, local only): "
            + ", ".join(str(p) for p in missing)
        )
    for path in CSV_SOURCES:
        with open(path, encoding="utf-8-sig", newline="") as f:
            for row in csv.DictReader(f):
                if (row.get("Status") or "").strip() != "Cancelled":
                    continue
                filled = _f(row.get("Entry Targets % Filled"))
                if not filled or filled <= 0:
                    continue  # class-1 unfilled cancel — never in the pool
                dt = _parse_date(row.get("Date"))
                dur = parse_duration_minutes(row.get("Duration"))
                if dt is None or dur is None:
                    continue
                key = (
                    (row.get("Date") or "").strip(),
                    (row.get("Symbol") or "").strip(),
                    (row.get("Average Entry Price") or "").strip(),
                    (row.get("Status") or "").strip(),
                )
                if key in seen:
                    continue
                seen.add(key)
                pnl = _f(row.get("Signal Gained Profit %"))
                pool.append(
                    {
                        "date": (row.get("Date") or "").strip(),
                        "dt": dt,
                        "symbol": (row.get("Symbol") or "").strip(),
                        "pnl": pnl,
                        "dur_min": dur,
                        "est_close": dt + timedelta(minutes=dur),
                        "row_key": key[0] + "|" + key[1],
                    }
                )
    pool.sort(key=lambda r: (r["est_close"], r["date"], r["symbol"]))
    return pool


def classify(pool: list[dict]) -> tuple[list[dict], list[dict]]:
    """Apply locked rule v1. Returns (rows, events).

    Each row gains: cluster, ops_event, rescued, instant, quarantined.
    Each OPS event gains: key, start, end, n, rows, rows_quarantined,
    rows_rescued, median_duration_h, median_abs_pnl_pct, sum_pnl, review.
    """
    # 2. single-linkage clustering on est_close
    cid, prev = -1, None
    for r in pool:
        if prev is None or (r["est_close"] - prev).total_seconds() / 60.0 > CLUSTER_GAP_MINUTES:
            cid += 1
        r["cluster"] = cid
        prev = r["est_close"]

    # 3. event tagging
    events: dict[int, dict] = {}
    for r in pool:
        ev = events.setdefault(r["cluster"], {"rows": []})
        ev["rows"].append(r)
    for c, ev in events.items():
        rows = ev["rows"]
        durs = [r["dur_min"] for r in rows]
        absp = [abs(r["pnl"]) for r in rows if r["pnl"] is not None]
        ev["n"] = len(rows)
        ev["med_dur"] = median(durs) if durs else 0.0
        ev["med_abs"] = median(absp) if absp else 0.0
        ev["start"] = min(r["est_close"] for r in rows)
        ev["end"] = max(r["est_close"] for r in rows)
        ev["ops"] = (
            ev["n"] >= OPS_MIN_ROWS
            and ev["med_dur"] < OPS_MAX_MEDIAN_DURATION_MINUTES
            and ev["med_abs"] < OPS_MAX_MEDIAN_ABS_PNL_PCT
        )
        ev["review"] = (
            ev["ops"] and REVIEW_ABS_PNL_BAND[0] <= ev["med_abs"] <= REVIEW_ABS_PNL_BAND[1]
        )

    # 7. event overrides (structure ready; empty by default)
    for c, ev in events.items():
        okey = ev["start"].strftime("%Y-%m-%d %H:%M")
        force = EVENT_OVERRIDES.get(okey)
        if force == "real":
            ev["ops"], ev["review"] = False, False
        elif force == "ops":
            ev["ops"] = True

    # 4./5. row-level rescue + instant rules
    for r in pool:
        ev = events[r["cluster"]]
        r["ops_event"] = ev["ops"]
        r["rescued"] = (
            ev["ops"]
            and r["dur_min"] > RESCUE_MIN_DURATION_MINUTES
            and r["pnl"] is not None
            and r["pnl"] < RESCUE_MAX_PNL_PCT
        )
        r["instant"] = (
            r["dur_min"] <= INSTANT_MAX_DURATION_MINUTES
            and r["pnl"] is not None
            and abs(r["pnl"]) <= INSTANT_MAX_ABS_PNL_PCT
        )
        r["quarantined"] = (ev["ops"] and not r["rescued"]) or r["instant"]
        # 7. row overrides
        force = ROW_OVERRIDES.get(r["row_key"])
        if force == "real":
            r["quarantined"] = False
        elif force == "ops":
            r["quarantined"] = True

    # finalize event payloads
    out_events = []
    for c in sorted(events):
        ev = events[c]
        if not ev["ops"]:
            continue
        members = ev["rows"]
        nq = sum(1 for r in members if r["quarantined"] and not r["rescued"])
        nr = sum(1 for r in members if r["rescued"])
        sp = [r["pnl"] for r in members if r["quarantined"] and not r["rescued"] and r["pnl"] is not None]
        out_events.append(
            {
                "key": ev["start"].strftime("%Y-%m-%d %H:%M"),
                "start": ev["start"].strftime("%Y-%m-%d %H:%M"),
                "end": ev["end"].strftime("%Y-%m-%d %H:%M"),
                "n": ev["n"],
                "rows_quarantined": nq,
                "rows_rescued": nr,
                "median_duration_h": round(ev["med_dur"] / 60.0, 1),
                "median_abs_pnl_pct": round(ev["med_abs"], 2),
                "sum_pnl": round(sum(sp), 2),
                "review": ev["review"],
            }
        )
    return pool, out_events


def _kept_events(rows: list[dict], top: int = 10) -> list[dict]:
    """Cluster-level aggregation of kept (real) cancels, worst PnL first."""
    groups: dict[int, list[dict]] = {}
    for r in rows:
        if not r["quarantined"]:
            groups.setdefault(r["cluster"], []).append(r)
    out = []
    for members in groups.values():
        pnls = [r["pnl"] for r in members if r["pnl"] is not None]
        durs = [r["dur_min"] for r in members]
        out.append(
            {
                "start": min(r["est_close"] for r in members).strftime("%Y-%m-%d %H:%M"),
                "end": max(r["est_close"] for r in members).strftime("%Y-%m-%d %H:%M"),
                "n": len(members),
                "median_duration_h": round(median(durs) / 60.0, 1) if durs else 0.0,
                "sum_pnl": round(sum(pnls), 2),
            }
        )
    out.sort(key=lambda e: e["sum_pnl"])
    return out[:top]


def build_report() -> dict:
    """Full CSV-side quarantine report (DB enrichment happens in export_data.py)."""
    pool = load_cancel_pool()
    rows, ops_events = classify(pool)

    quar = [r for r in rows if r["quarantined"]]
    kept = [r for r in rows if not r["quarantined"]]
    quar_pnl = [r["pnl"] for r in quar if r["pnl"] is not None]
    kept_pnl = [r["pnl"] for r in kept if r["pnl"] is not None]
    instant_only = [r for r in quar if not r["ops_event"]]
    quar_durs = [r["dur_min"] for r in quar]
    kept_durs = [r["dur_min"] for r in kept]

    monthly: dict[str, dict] = {}
    for r in rows:
        m = r["est_close"].strftime("%Y-%m")
        slot = monthly.setdefault(m, {"month": m, "kept_pnl": 0.0, "quarantined_pnl": 0.0})
        if r["pnl"] is not None:
            if r["quarantined"]:
                slot["quarantined_pnl"] += r["pnl"]
            else:
                slot["kept_pnl"] += r["pnl"]

    return {
        "rule_version": RULE_VERSION,
        "params": _PARAMS,
        "pool": {
            "filled_cancels": len(rows),
            "sources": [p.name for p in CSV_SOURCES],
        },
        "quarantine": {
            "rows": len(quar),
            "sum_pnl": round(sum(quar_pnl), 2),
            "median_duration_h": round(median(quar_durs) / 60.0, 1) if quar_durs else 0.0,
            "ops_events": len(ops_events),
            "instant_only_rows": len(instant_only),
            "rescued_rows": sum(1 for r in rows if r["rescued"]),
        },
        "kept": {
            "rows": len(kept),
            "pos": sum(1 for p in kept_pnl if p > 0),
            "neg": sum(1 for p in kept_pnl if p < 0),
            "zero": sum(1 for p in kept_pnl if p == 0),
            "sum_pnl": round(sum(kept_pnl), 2),
            "median_duration_h": round(median(kept_durs) / 60.0, 1) if kept_durs else 0.0,
        },
        "ops_events": ops_events,
        "review_events": [e for e in ops_events if e["review"]],
        "top_real_events": _kept_events(rows),
        "monthly": [monthly[m] for m in sorted(monthly)],
        "label_preview": {
            "positives_realized": 895,   # DB: outcome='win'
            "negatives_stop_loss": 115,  # DB: outcome='loss'
            "negatives_real_cancel": sum(1 for p in kept_pnl if p < 0),
            "positives_cancel": sum(1 for p in kept_pnl if p > 0),
            "negative_pool_total": 115 + sum(1 for p in kept_pnl if p < 0),
            "economic_dataset_rows": 1010 + len(kept),
        },
    }


def quarantined_keys() -> set[str]:
    """Row keys ('<Date>|<Symbol>') quarantined by the locked rule.

    Used by export_data.py / ml_analysis.py to join against the SQLite DB,
    whose date format matches the CSV exactly.
    """
    pool = load_cancel_pool()
    rows, _ = classify(pool)
    return {r["row_key"] for r in rows if r["quarantined"]}


def main() -> int:
    rep = build_report()
    q, k = rep["quarantine"], rep["kept"]
    print(f"Quarantine rule {rep['rule_version']} — filled-cancel pool: {rep['pool']['filled_cancels']} rows")
    print(f"  quarantined : {q['rows']} rows  ({q['ops_events']} OPS events, {q['instant_only_rows']} instant-only, {q['rescued_rows']} rescued)  sum_pnl {q['sum_pnl']}")
    print(f"  kept (REAL) : {k['rows']} rows  pos {k['pos']} / neg {k['neg']} / zero {k['zero']}  sum_pnl {k['sum_pnl']}")
    print(f"  review-flagged events: {len(rep['review_events'])}")
    print(f"  label preview: negative pool {rep['label_preview']['negative_pool_total']} (115 SL + {rep['label_preview']['negatives_real_cancel']} real cancels)")
    print("\nOPS events (key | n | med_h | med|pnl% | sum_pnl | review):")
    for e in rep["ops_events"]:
        print(f"  {e['start']}  n={e['n']:<4} {e['median_duration_h']:>6}h  {e['median_abs_pnl_pct']:>5}%  {e['sum_pnl']:>8}  {'REVIEW' if e['review'] else ''}")
    print("\nTop REAL liquidation events (kept):")
    for e in rep["top_real_events"]:
        print(f"  {e['start']}  n={e['n']:<4} {e['median_duration_h']:>6}h  sum {e['sum_pnl']:>9}")
    raves = [r for r in load_cancel_pool() if r["symbol"].startswith("RAVE")]
    for r in raves:
        print(f"\nRAVE sanity: duration {r['dur_min']:.0f} min ({r['dur_min'] / 1440:.0f} days), est_close {r['est_close']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

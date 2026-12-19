"""Leakage-safe ML analysis of realized trading signals.

Reads data/trade_history.db (the same local DB that feeds the static snapshots)
and writes static/data/ml_analysis.json, which powers the /ml-analysis page.

Design notes
------------
* Target: outcome == 'win' (TP_HIT / All Targets Achieved) vs 'loss' (SL_HIT).
  Cancelled / ignored rows are excluded before any analysis.
* No outcome-derived columns (status, profit_pct, duration_hours, ...) are used
  as features. Rolling symbol history is strictly backward-looking (shift(1)).
* Primary validation is StratifiedGroupKFold by base symbol (no symbol leaks
  across folds; both classes are represented in every fold). A chronological
  Binance-only holdout is reported separately because the latest Coinbase rows
  contain zero losses (regime/collection drift).
* Models: Logistic Regression (baseline), HistGradientBoosting, RandomForest,
  XGBoost. Probabilities are sigmoid-calibrated inside each fold.
"""

from __future__ import annotations

import json
import math
import os
import sqlite3
import warnings
from datetime import datetime, timezone

import numpy as np
import pandas as pd

warnings.filterwarnings("ignore")

from sklearn.calibration import CalibratedClassifierCV
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import HistGradientBoostingClassifier, RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.inspection import permutation_importance
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    accuracy_score,
    average_precision_score,
    brier_score_loss,
    confusion_matrix,
    log_loss,
    roc_auc_score,
)
from sklearn.model_selection import (
    StratifiedGroupKFold,
    StratifiedKFold,
    train_test_split,
)
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(ROOT, "data", "trade_history.db")
OUT_PATH = os.path.join(ROOT, "static", "data", "ml_analysis.json")

RANDOM_STATE = 42
N_FOLDS = 5

NUMERIC_FEATURES = [
    "hour",
    "day_of_week",
    "is_weekend",
    "target_pct",
    "confidence",
    "imbalance_pct",
    "gate_score",
    "pre_pump",
    "breakout",
    "whale_methods_passed",
    "whale_methods_total",
    "order_flow_imbalance_score",
    "volume_24h",
    "change_24h_pct",
    "amount_pct",
    "rr_ratio",
    "prior_count",
    "prior_win_rate",
    "prior_win_rate_smoothed",
    "hours_since_prev_same_symbol",
    "signals_last_24h",
    "same_symbol_last_24h",
    "reasoning_length",
    "confidence_missing",
    "imbalance_missing",
    "gate_score_missing",
    "volume_missing",
]
CATEGORICAL_FEATURES = [
    "exchange_group",
    "method_norm",
    "session_fill",
    "risk_norm",
    "stage_norm",
    "ai_status_norm",
    "symbol",
]

FEATURE_LABELS = {
    "hour": "Signal hour (UTC)",
    "day_of_week": "Day of week",
    "is_weekend": "Weekend signal",
    "target_pct": "Target %",
    "confidence": "AI confidence",
    "imbalance_pct": "Order-book imbalance %",
    "gate_score": "Gate score",
    "pre_pump": "Pre-pump flag",
    "breakout": "Breakout flag",
    "whale_methods_passed": "Whale methods passed",
    "whale_methods_total": "Whale methods total",
    "order_flow_imbalance_score": "Order-flow score",
    "volume_24h": "24h volume (USD)",
    "change_24h_pct": "24h price change %",
    "amount_pct": "Signal amount %",
    "rr_ratio": "Risk/reward ratio",
    "prior_count": "Symbol prior signal count",
    "prior_win_rate": "Symbol prior win rate",
    "prior_win_rate_smoothed": "Symbol prior win rate (smoothed)",
    "hours_since_prev_same_symbol": "Hours since symbol's last signal",
    "signals_last_24h": "Market signals in last 24h",
    "same_symbol_last_24h": "Same-symbol signals in last 24h",
    "reasoning_length": "AI reasoning length",
    "confidence_missing": "AI confidence missing",
    "imbalance_missing": "Imbalance missing",
    "gate_score_missing": "Gate score missing",
    "volume_missing": "24h volume missing",
    "exchange_group": "Exchange",
    "method_norm": "Gate / method",
    "session_fill": "Session",
    "risk_norm": "Risk level",
    "stage_norm": "Market stage",
    "ai_status_norm": "AI status",
    "symbol": "Base symbol",
}

RAW_COVERAGE = [
    ("exchange", "Exchange"),
    ("method", "Gate / method"),
    ("session", "Session"),
    ("confidence", "AI confidence"),
    ("imbalance_pct", "Imbalance %"),
    ("gate_score", "Gate score"),
    ("pre_pump", "Pre-pump flag"),
    ("breakout", "Breakout flag"),
    ("whale_methods_passed", "Whale methods passed"),
    ("order_flow_imbalance_score", "Order-flow score"),
    ("volume_24h", "24h volume"),
    ("change_24h_pct", "24h change %"),
    ("risk_level", "Risk level"),
    ("amount_pct", "Amount %"),
    ("rr_ratio", "RR ratio"),
    ("target_pct", "Target %"),
    ("stage", "Stage"),
    ("ai_status", "AI status"),
    ("ai_reasoning", "AI reasoning"),
]


def _session_from_hour(h: int) -> str:
    if 0 <= h < 7:
        return "ASIAN"
    if 7 <= h < 13:
        return "EUROPEAN"
    if 13 <= h < 21:
        return "US"
    return "PACIFIC"


def _clean_cat(v) -> str:
    if v is None:
        return "Unknown"
    try:
        if isinstance(v, float) and math.isnan(v):
            return "Unknown"
    except Exception:
        pass
    s = str(v).strip()
    return s if s and s.lower() not in ("none", "nan", "null") else "Unknown"


def load_data() -> tuple[pd.DataFrame, dict]:
    conn = sqlite3.connect(DB_PATH)
    try:
        df = pd.read_sql_query(
            "SELECT * FROM trades WHERE outcome IN ('win', 'loss') ORDER BY date, id",
            conn,
        )
        excluded = conn.execute(
            "SELECT COUNT(*) FROM trades WHERE outcome NOT IN ('win', 'loss')"
        ).fetchone()[0]
        total_all = conn.execute("SELECT COUNT(*) FROM trades").fetchone()[0]
    finally:
        conn.close()

    df["date_dt"] = pd.to_datetime(df["date"], errors="coerce", utc=True)
    df = df.sort_values(["date_dt", "id"]).reset_index(drop=True)
    df["target"] = (df["outcome"] == "win").astype(int)
    df["profit_pct"] = pd.to_numeric(df["profit_pct"], errors="coerce")

    dt = df["date_dt"]
    df["hour"] = dt.dt.hour
    df["day_of_week"] = dt.dt.dayofweek
    df["is_weekend"] = (df["day_of_week"] >= 5).astype(int)

    ex = df["exchange"].fillna("").astype(str).str.lower()
    df["exchange_group"] = np.where(ex.str.contains("binance"), "Binance",
                            np.where(ex.str.contains("coinbase"), "Coinbase", "Other"))
    df["method_norm"] = df["method"].map(_clean_cat)
    df["risk_norm"] = df["risk_level"].map(_clean_cat).str.upper()
    df["stage_norm"] = df["stage"].map(_clean_cat)
    df["ai_status_norm"] = df["ai_status"].map(_clean_cat).str.upper()
    df["symbol"] = df["base_symbol"].fillna("").astype(str).str.upper()
    hash_session = df["hour"].map(_session_from_hour)
    df["session_fill"] = df["session"].map(_clean_cat)
    df.loc[df["session_fill"] == "Unknown", "session_fill"] = hash_session[df["session_fill"] == "Unknown"]

    for col in ("confidence", "imbalance_pct", "gate_score", "pre_pump", "breakout",
                "whale_methods_passed", "whale_methods_total", "order_flow_imbalance_score",
                "volume_24h", "change_24h_pct", "amount_pct", "rr_ratio", "target_pct"):
        df[col] = pd.to_numeric(df[col], errors="coerce")

    # Missingness indicators (missingness itself carries signal here).
    df["confidence_missing"] = df["confidence"].isna().astype(int)
    df["imbalance_missing"] = df["imbalance_pct"].isna().astype(int)
    df["gate_score_missing"] = df["gate_score"].isna().astype(int)
    df["volume_missing"] = df["volume_24h"].isna().astype(int)
    df["reasoning_length"] = df["ai_reasoning"].fillna("").astype(str).str.len().astype(float)

    # Strictly backward-looking history features (shift(1) = current row never
    # contributes to its own feature; expanding stats only look at the past).
    grp = df.groupby("symbol", sort=False)
    prev_win = grp["target"].shift(1)
    df["prior_count"] = grp.cumcount().astype(float)
    df["prior_win_rate"] = prev_win.groupby(df["symbol"]).expanding().mean().reset_index(level=0, drop=True)
    wins_prior = prev_win.groupby(df["symbol"]).cumsum()
    prior_n = df["prior_count"].clip(lower=0)
    df["prior_win_rate_smoothed"] = (wins_prior.fillna(0) + 2.0) / (prior_n + 3.0)
    df["prior_win_rate"] = df["prior_win_rate"].fillna(0.5)
    prev_time = grp["date_dt"].shift(1)
    df["hours_since_prev_same_symbol"] = ((df["date_dt"] - prev_time).dt.total_seconds() / 3600.0)
    df["hours_since_prev_same_symbol"] = df["hours_since_prev_same_symbol"].clip(lower=0).fillna(24 * 365)

    t = df["date_dt"].astype("int64") / 1e9  # seconds
    # Rolling 24h windows ending just before current row (exclude current).
    idx = df.index
    s24 = pd.Series(0.0, index=idx)
    same_last = pd.Series(0.0, index=idx)
    times = t.to_numpy()
    symbols = df["symbol"].to_numpy()
    # Efficient two-pointer window over sorted timestamps.
    start = 0
    for i in range(len(df)):
        while times[i] - times[start] > 86400:
            start += 1
        s24.iat[i] = float(i - start)
        if i > 0:
            same_last.iat[i] = float(sum(1 for j in range(start, i) if symbols[j] == symbols[i]))
    df["signals_last_24h"] = s24
    df["same_symbol_last_24h"] = same_last

    meta = {"total_rows": int(total_all), "realized_rows": int(len(df)), "excluded_rows": int(excluded)}
    return df, meta


def build_preprocessor() -> ColumnTransformer:
    numeric = Pipeline([
        ("impute", SimpleImputer(strategy="median")),
        ("scale", StandardScaler()),
    ])
    categorical = Pipeline([
        ("impute", SimpleImputer(strategy="constant", fill_value="Unknown")),
        ("onehot", OneHotEncoder(handle_unknown="ignore", min_frequency=8, sparse_output=False)),
    ])
    return ColumnTransformer([
        ("num", numeric, NUMERIC_FEATURES),
        ("cat", categorical, CATEGORICAL_FEATURES),
    ])


def model_specs() -> dict:
    return {
        "logistic": {
            "label": "Logistic Regression",
            "note": "Baseline linear model, balanced class weights.",
            "factory": lambda: LogisticRegression(
                C=1.0, max_iter=3000, class_weight="balanced", random_state=RANDOM_STATE
            ),
        },
        "hist_gb": {
            "label": "HistGradientBoosting",
            "note": "Gradient-boosted trees, shallow leaves + L2 for small data.",
            "factory": lambda: HistGradientBoostingClassifier(
                max_iter=250, learning_rate=0.05, max_leaf_nodes=15,
                min_samples_leaf=20, l2_regularization=1.0, random_state=RANDOM_STATE,
            ),
        },
        "random_forest": {
            "label": "Random Forest",
            "note": "Bagged trees, leaf-regularized, balanced class weights.",
            "factory": lambda: RandomForestClassifier(
                n_estimators=300, min_samples_leaf=5, max_features="sqrt",
                class_weight="balanced_subsample", random_state=RANDOM_STATE, n_jobs=-1,
            ),
        },
        "xgboost": {
            "label": "XGBoost",
            "note": "Regularized gradient boosting (depth 3).",
            "factory": lambda: _make_xgb(),
        },
    }


def _make_xgb():
    from xgboost import XGBClassifier

    return XGBClassifier(
        n_estimators=250, max_depth=3, learning_rate=0.05, subsample=0.8,
        colsample_bytree=0.8, reg_lambda=1.0, min_child_weight=3,
        random_state=RANDOM_STATE, eval_metric="logloss", n_jobs=2,
        tree_method="hist",
    )


def make_pipeline(factory) -> Pipeline:
    base = Pipeline([
        ("pre", build_preprocessor()),
        ("clf", factory()),
    ])
    # Sigmoid calibration turns raw margins into usable probabilities.
    return CalibratedClassifierCV(base, method="sigmoid", cv=3)


def take_positive_proba(clf, X) -> np.ndarray:
    proba = clf.predict_proba(X)
    classes = list(clf.classes_)
    if 1 in classes:
        return proba[:, classes.index(1)]
    return np.zeros(len(X))


def binary_metrics(y: np.ndarray, p: np.ndarray) -> dict:
    y = np.asarray(y).astype(int)
    p = np.clip(np.asarray(p, dtype=float), 1e-6, 1 - 1e-6)
    base = float(y.mean()) if len(y) else 0.0
    out = {
        "n": int(len(y)),
        "wins": int(y.sum()),
        "losses": int((1 - y).sum()),
        "base_win_rate": round(base * 100, 2),
        "pr_auc_win": round(float(average_precision_score(y, p)), 4) if len(set(y)) > 1 else None,
        "pr_auc_loss": round(float(average_precision_score(1 - y, 1 - p)), 4) if len(set(y)) > 1 else None,
        "roc_auc": round(float(roc_auc_score(y, p)), 4) if len(set(y)) > 1 else None,
        "brier": round(float(brier_score_loss(y, p)), 4),
        "log_loss": round(float(log_loss(y, p, labels=[0, 1])), 4),
        "accuracy_05": round(float(accuracy_score(y, (p >= 0.5).astype(int))) * 100, 2),
        "avg_pred_win_rate": round(float(p.mean()) * 100, 2),
    }
    return out


def selection_table(y: np.ndarray, p: np.ndarray, profit: np.ndarray, shares=(0.05, 0.1, 0.2, 0.3, 0.5, 1.0)) -> list[dict]:
    y = np.asarray(y).astype(int)
    p = np.asarray(p, dtype=float)
    profit = np.nan_to_num(np.asarray(profit, dtype=float))
    order = np.argsort(-p, kind="mergesort")
    n = len(y)
    base = float(y.mean()) if n else 0.0
    rows = []
    for sh in shares:
        k = max(1, int(round(n * sh)))
        k = min(k, n)
        idx = order[:k]
        wins = int(y[idx].sum())
        wr = wins / k if k else 0.0
        rows.append({
            "share_pct": round(sh * 100, 0),
            "selected": int(k),
            "wins": wins,
            "losses": int(k - wins),
            "win_rate": round(wr * 100, 2),
            "lift": round(wr / base, 3) if base else None,
            "min_prob": round(float(p[idx].min()), 4),
            "avg_profit_pct": round(float(profit[idx].mean()), 2),
            "total_profit_pct": round(float(profit[idx].sum()), 2),
        })
    return rows


def threshold_table(y: np.ndarray, p: np.ndarray, profit: np.ndarray, thresholds=(0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95)) -> list[dict]:
    y = np.asarray(y).astype(int)
    p = np.asarray(p, dtype=float)
    profit = np.nan_to_num(np.asarray(profit, dtype=float))
    base = float(y.mean()) if len(y) else 0.0
    rows = []
    for th in thresholds:
        sel = p >= th
        k = int(sel.sum())
        if k == 0:
            rows.append({"threshold": th, "selected": 0, "wins": 0, "losses": 0,
                         "win_rate": None, "lift": None, "coverage_pct": 0.0,
                         "recall_wins_pct": 0.0, "avg_profit_pct": None, "total_profit_pct": 0.0})
            continue
        wins = int(y[sel].sum())
        wr = wins / k
        rows.append({
            "threshold": th,
            "selected": k,
            "wins": wins,
            "losses": int(k - wins),
            "win_rate": round(wr * 100, 2),
            "lift": round(wr / base, 3) if base else None,
            "coverage_pct": round(k / len(y) * 100, 1),
            "recall_wins_pct": round(wins / max(1, int(y.sum())) * 100, 1),
            "avg_profit_pct": round(float(profit[sel].mean()), 2),
            "total_profit_pct": round(float(profit[sel].sum()), 2),
        })
    return rows


def calibration_bins(y: np.ndarray, p: np.ndarray, bins: int = 10) -> list[dict]:
    y = np.asarray(y).astype(int)
    p = np.asarray(p, dtype=float)
    order = np.argsort(p, kind="mergesort")
    out = []
    chunks = np.array_split(order, bins)
    # For charting we also want score deciles (descending probability).
    for chunk in chunks:
        if len(chunk) == 0:
            continue
        out.append({
            "count": int(len(chunk)),
            "predicted": round(float(p[chunk].mean()) * 100, 2),
            "actual": round(float(y[chunk].mean()) * 100, 2),
            "min_pred": round(float(p[chunk].min()) * 100, 2),
            "max_pred": round(float(p[chunk].max()) * 100, 2),
        })
    return out


def decile_table(y: np.ndarray, p: np.ndarray, profit: np.ndarray) -> list[dict]:
    y = np.asarray(y).astype(int)
    p = np.asarray(p, dtype=float)
    profit = np.nan_to_num(np.asarray(profit, dtype=float))
    order = np.argsort(-p, kind="mergesort")
    n = len(y)
    base = float(y.mean()) if n else 0.0
    out = []
    for d in range(10):
        lo = int(n * d / 10)
        hi = int(n * (d + 1) / 10)
        idx = order[lo:hi]
        if len(idx) == 0:
            continue
        wins = int(y[idx].sum())
        wr = wins / len(idx)
        out.append({
            "decile": 10 - d,
            "count": int(len(idx)),
            "prob_min": round(float(p[idx].min()) * 100, 2),
            "prob_max": round(float(p[idx].max()) * 100, 2),
            "prob_avg": round(float(p[idx].mean()) * 100, 2),
            "wins": wins,
            "losses": int(len(idx) - wins),
            "win_rate": round(wr * 100, 2),
            "lift": round(wr / base, 3) if base else None,
            "avg_profit_pct": round(float(profit[idx].mean()), 2),
            "total_profit_pct": round(float(profit[idx].sum()), 2),
        })
    return out


def confusion_at(y, p, threshold=0.5) -> dict:
    y = np.asarray(y).astype(int)
    pred = (np.asarray(p) >= threshold).astype(int)
    tn, fp, fn, tp = confusion_matrix(y, pred, labels=[0, 1]).ravel()
    return {"threshold": threshold, "tp": int(tp), "tn": int(tn), "fp": int(fp), "fn": int(fn)}


def run_group_cv(df: pd.DataFrame, specs: dict) -> tuple[dict, dict, dict]:
    X = df[NUMERIC_FEATURES + CATEGORICAL_FEATURES].copy()
    y = df["target"].to_numpy()
    groups = df["symbol"].to_numpy()
    n_splits = min(N_FOLDS, int(pd.Series(groups).nunique()))
    splitter = StratifiedGroupKFold(n_splits=n_splits, shuffle=True, random_state=RANDOM_STATE)
    folds = list(splitter.split(X, y, groups))

    oof: dict[str, np.ndarray] = {}
    for key in specs:
        oof[key] = np.zeros(len(df), dtype=float)

    per_fold = []
    fitted_fold_models: dict[str, list] = {key: [] for key in specs}
    for fi, (tr_idx, va_idx) in enumerate(folds):
        X_tr, X_va = X.iloc[tr_idx], X.iloc[va_idx]
        y_tr, y_va = y[tr_idx], y[va_idx]
        fold_info = {
            "fold": fi + 1,
            "train": int(len(tr_idx)),
            "valid": int(len(va_idx)),
            "valid_wins": int(y_va.sum()),
            "valid_losses": int((1 - y_va).sum()),
            "valid_symbols": int(pd.Series(groups[va_idx]).nunique()),
        }
        per_fold.append(fold_info)
        for key, spec in specs.items():
            clf = make_pipeline(spec["factory"])
            clf.fit(X_tr, y_tr)
            pred = take_positive_proba(clf, X_va)
            oof[key][va_idx] = pred
            fitted_fold_models[key].append((clf, X_va, y_va))
        print(f"fold {fi + 1}/{len(folds)} done")

    comparison = []
    for key, spec in specs.items():
        m = binary_metrics(y, oof[key])
        m.update({"key": key, "label": spec["label"], "note": spec["note"]})
        comparison.append(m)
    comparison.sort(key=lambda m: (-(m["pr_auc_loss"] or 0), -(m["roc_auc"] or 0)))

    return {"oof": oof, "comparison": comparison, "folds": per_fold, "models": fitted_fold_models}


def permutation_importance_for_best(df, best_key, specs, fitted_models) -> list[dict]:
    """Average permutation importance (drop in loss PR-AUC) across OOF folds."""
    X = df[NUMERIC_FEATURES + CATEGORICAL_FEATURES].copy()
    raw_features = NUMERIC_FEATURES + CATEGORICAL_FEATURES
    rng = np.random.RandomState(RANDOM_STATE)
    scores = {f: [] for f in raw_features}
    for clf, X_va, y_va in fitted_models[best_key]:
        if len(set(y_va)) < 2:
            continue
        base_p = take_positive_proba(clf, X_va)
        base_ap = average_precision_score(1 - y_va, 1 - base_p)
        for f in raw_features:
            Xp = X_va.copy()
            vals = Xp[f].to_numpy(copy=True)
            rng.shuffle(vals)
            Xp[f] = vals
            p = take_positive_proba(clf, Xp)
            ap = average_precision_score(1 - y_va, 1 - p)
            scores[f].append(base_ap - ap)
    rows = []
    for f in raw_features:
        arr = scores[f]
        if not arr:
            continue
        mean = float(np.mean(arr))
        std = float(np.std(arr))
        rows.append({
            "feature": f,
            "label": FEATURE_LABELS.get(f, f),
            "importance": round(mean, 4),
            "std": round(std, 4),
        })
    rows.sort(key=lambda r: r["importance"], reverse=True)
    return rows


def subset_group_cv(df: pd.DataFrame, factory, n_folds: int = N_FOLDS) -> dict:
    """StratifiedGroupKFold OOF metrics for a feature-subset evaluation."""
    X = df[NUMERIC_FEATURES + CATEGORICAL_FEATURES].copy()
    y = df["target"].to_numpy()
    groups = df["symbol"].to_numpy()
    n_splits = min(n_folds, int(pd.Series(groups).nunique()), int(min(np.bincount(y))))
    n_splits = max(2, n_splits)
    splitter = StratifiedGroupKFold(n_splits=n_splits, shuffle=True, random_state=RANDOM_STATE)
    oof = np.zeros(len(df), dtype=float)
    for tr_idx, va_idx in splitter.split(X, y, groups):
        clf = make_pipeline(factory)
        clf.fit(X.iloc[tr_idx], y[tr_idx])
        oof[va_idx] = take_positive_proba(clf, X.iloc[va_idx])
    return binary_metrics(y, oof)


def temporal_binance_backtest(df: pd.DataFrame, spec) -> dict:
    # Natural regime boundary: Binance losses cluster on 2026-06-01..03, then a
    # high-volume June/July win streak with zero losses. Train on everything
    # before June 2026 and test on June+ so the holdout contains both classes
    # (a naive last-20% split is win-only and cannot measure loss ranking).
    sub = df[df["exchange_group"] == "Binance"].reset_index(drop=True)
    cutoff = pd.Timestamp("2026-06-01", tz="UTC")
    train = sub[sub["date_dt"] < cutoff].reset_index(drop=True)
    test = sub[sub["date_dt"] >= cutoff].reset_index(drop=True)
    X_tr = train[NUMERIC_FEATURES + CATEGORICAL_FEATURES]
    X_te = test[NUMERIC_FEATURES + CATEGORICAL_FEATURES]
    y_tr, y_te = train["target"].to_numpy(), test["target"].to_numpy()
    clf = make_pipeline(spec["factory"])
    clf.fit(X_tr, y_tr)
    p = take_positive_proba(clf, X_te)
    m = binary_metrics(y_te, p)
    m["selection"] = selection_table(y_te, p, test["profit_pct"].to_numpy())
    m["thresholds"] = threshold_table(y_te, p, test["profit_pct"].to_numpy())
    return {
        "exchange": "Binance",
        "train_rows": int(len(train)),
        "test_rows": int(len(test)),
        "train_from": str(train["date"].iloc[0]),
        "train_to": str(train["date"].iloc[-1]),
        "test_from": str(test["date"].iloc[0]),
        "test_to": str(test["date"].iloc[-1]),
        "metrics": m,
    }


def coverage_table(df: pd.DataFrame) -> list[dict]:
    rows = []
    y = df["target"]
    for col, label in RAW_COVERAGE:
        present = df[col].notna()
        # Treat empty strings as missing.
        if df[col].dtype == object:
            present = present & (df[col].astype(str).str.strip() != "")
        n = int(present.sum())
        wr_present = float(y[present].mean()) if n else None
        miss = ~present
        wr_missing = float(y[miss].mean()) if int(miss.sum()) else None
        rows.append({
            "field": col,
            "label": label,
            "present": n,
            "coverage_pct": round(n / len(df) * 100, 1) if len(df) else 0,
            "win_rate_present": round(wr_present * 100, 1) if wr_present is not None else None,
            "win_rate_missing": round(wr_missing * 100, 1) if wr_missing is not None else None,
        })
    return rows


def segment_stats(df: pd.DataFrame, dim: str, col: str, limit: int | None = None) -> list[dict]:
    out = []
    grp = df.groupby(col, dropna=False)
    for key, g in grp:
        k = _clean_cat(key)
        wins = int(g["target"].sum())
        n = int(len(g))
        out.append({
            "dimension": dim,
            "key": k,
            "count": n,
            "wins": wins,
            "losses": int(n - wins),
            "win_rate": round(wins / n * 100, 1) if n else None,
            "avg_profit_pct": round(float(g["profit_pct"].mean()), 2) if n else None,
            "total_profit_pct": round(float(g["profit_pct"].sum()), 2) if n else None,
        })
    out.sort(key=lambda r: (-r["count"], str(r["key"])))
    if limit:
        out = out[:limit]
    return out


def build_segments(df: pd.DataFrame) -> list[dict]:
    d = df.copy()
    d["weekday"] = d["date_dt"].dt.day_name()
    d["hour_bucket"] = pd.cut(
        d["hour"], bins=[-1, 3, 7, 11, 15, 19, 23],
        labels=["00-03", "04-07", "08-11", "12-15", "16-19", "20-23"],
    ).astype(str)
    d["month"] = d["date"].astype(str).str.slice(0, 7)
    return [
        {"dimension": "exchange", "label": "Exchange", "rows": segment_stats(d, "exchange", "exchange_group")},
        {"dimension": "method", "label": "Gate / method", "rows": segment_stats(d, "method", "method_norm", limit=12)},
        {"dimension": "session", "label": "Session", "rows": segment_stats(d, "session", "session_fill")},
        {"dimension": "risk", "label": "Risk level", "rows": segment_stats(d, "risk", "risk_norm")},
        {"dimension": "hour", "label": "Signal hour (UTC)", "rows": segment_stats(d, "hour", "hour_bucket")},
        {"dimension": "weekday", "label": "Day of week", "rows": segment_stats(d, "weekday", "weekday")},
        {"dimension": "symbol", "label": "Top symbols", "rows": segment_stats(d, "symbol", "symbol", limit=15)},
        {"dimension": "month", "label": "Month", "rows": sorted(segment_stats(d, "month", "month"), key=lambda r: r["key"])},
    ]


def build_insights(df: pd.DataFrame, comparison: list[dict], best_label: str, temporal: dict, importance: list[dict], ablation: dict) -> list[str]:
    out = []
    n = len(df)
    wins = int(df["target"].sum())
    losses = n - wins
    out.append(
        f"{n} realized signals: {wins} wins / {losses} losses (base win rate {wins / n * 100:.1f}%)."
    )
    ex_coin = df[df["exchange_group"] == "Coinbase"]
    ex_bin = df[df["exchange_group"] == "Binance"]
    if len(ex_coin):
        out.append(
            f"Exchange drift: Coinbase has {int(ex_coin['target'].sum())}/{len(ex_coin)} wins "
            f"(0 losses), while Binance has {int(ex_bin['target'].sum())}/{len(ex_bin)} wins "
            f"({int((1 - ex_bin['target']).sum())} losses). All losses predate 2026-06-04 — "
            f"recent outcomes are win-only, so exchange trust is not yet validated on live losses."
        )
    best = next((m for m in comparison if m["label"] == best_label), comparison[0] if comparison else None)
    if best:
        out.append(
            f"{best_label} OOF: PR-AUC(loss) {best['pr_auc_loss']}, ROC-AUC {best['roc_auc']}, "
            f"Brier {best['brier']}, accuracy@0.5 {best['accuracy_05']}% vs {best['base_win_rate']}% majority baseline."
        )
    if temporal:
        tm = temporal["metrics"]
        out.append(
            f"Chronological Binance holdout ({temporal['test_from'][:10]} → {temporal['test_to'][:10]}, "
            f"{temporal['test_rows']} trades, {tm['losses']} losses): PR-AUC(loss) {tm['pr_auc_loss']}, "
            f"ROC-AUC {tm['roc_auc']}, accuracy@0.5 {tm['accuracy_05']}%."
        )
    if importance:
        top = [r["label"] for r in importance[:3]]
        out.append("Top permutation-importance features: " + ", ".join(top) + ".")
    bo = ablation.get("binance_only") or {}
    ne = ablation.get("no_exchange") or {}
    if bo and ne:
        out.append(
            f"Robustness: Binance-only OOF PR-AUC(loss) {bo.get('pr_auc_loss')} / ROC-AUC {bo.get('roc_auc')}; "
            f"masking exchange on all rows gives PR-AUC(loss) {ne.get('pr_auc_loss')} / ROC-AUC {ne.get('roc_auc')}. "
            f"Exchange contributes signal, not the whole score."
        )
    if temporal:
        tm = temporal["metrics"]
        out.append(
            f"Temporal warning: training before 2026-06 and testing on June+ Binance ({temporal['test_rows']} trades, "
            f"{tm['losses']} losses) collapses to PR-AUC(loss) {tm['pr_auc_loss']} / ROC-AUC {tm['roc_auc']} — "
            f"the OOF score is descriptive, not a guarantee of future generalisation."
        )
    return out


def main() -> None:
    df, meta = load_data()
    print(f"loaded {len(df)} realized rows", meta)

    specs = model_specs()
    cv = run_group_cv(df, specs)
    comparison = cv["comparison"]
    best_key = comparison[0]["key"]
    best_label = comparison[0]["label"]
    best_oof = cv["oof"][best_key]
    y = df["target"].to_numpy()
    profit = df["profit_pct"].to_numpy()

    print("model comparison:")
    for m in comparison:
        print(" ", m["label"], "pr_loss", m["pr_auc_loss"], "roc", m["roc_auc"], "brier", m["brier"])

    importance = permutation_importance_for_best(df, best_key, specs, cv["models"])
    temporal = temporal_binance_backtest(df, specs[best_key])

    # Robustness checks: (a) Binance-only OOF (both classes present, exchange
    # constant) and (b) full-data OOF with exchange masked out.
    binance_df = df[df["exchange_group"] == "Binance"].reset_index(drop=True)
    no_exch_df = df.copy()
    no_exch_df["exchange_group"] = "All"
    ablation = {
        "best_model": best_label,
        "binance_only": subset_group_cv(binance_df, specs[best_key]["factory"]),
        "no_exchange": subset_group_cv(no_exch_df, specs[best_key]["factory"]),
    }

    predictions = []
    for i, row in df.iterrows():
        predictions.append({
            "id": int(row["id"]) if pd.notna(row["id"]) else None,
            "date": str(row["date"]),
            "symbol": str(row["symbol"]),
            "exchange": str(row["exchange"]),
            "method": _clean_cat(row["method"]),
            "outcome": str(row["outcome"]),
            "profit_pct": round(float(profit[i]), 2) if pd.notna(profit[i]) else None,
            "prob": round(float(best_oof[i]), 4),
        })

    payload = {
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "meta": {
            **meta,
            "target": "outcome == 'win' (TP_HIT / All Targets Achieved) vs 'loss' (SL_HIT)",
            "excluded": "Cancelled / ignored_test / ignored_futures rows are excluded.",
            "validation": f"StratifiedGroupKFold {len(cv['folds'])} folds grouped by base symbol; sigmoid-calibrated probabilities.",
            "models": len(comparison),
            "features": len(NUMERIC_FEATURES + CATEGORICAL_FEATURES),
            "best_model": best_key,
            "best_label": best_label,
            "random_state": RANDOM_STATE,
            "note": "Trained offline with scikit-learn / XGBoost on the local SQLite DB. Cloudflare Workers AI is not used for tabular training.",
        },
        "summary": {
            "rows": int(len(df)),
            "wins": int(y.sum()),
            "losses": int((1 - y).sum()),
            "base_win_rate": round(float(y.mean()) * 100, 1),
            "avg_win_pct": round(float(df.loc[df["target"] == 1, "profit_pct"].mean()), 2),
            "avg_loss_pct": round(float(df.loc[df["target"] == 0, "profit_pct"].mean()), 2),
            "total_profit_pct": round(float(profit.sum()), 2),
            "date_from": str(df["date"].iloc[0]),
            "date_to": str(df["date"].iloc[-1]),
        },
        "insights": build_insights(df, comparison, best_label, temporal, importance, ablation),
        "comparison": comparison,
        "folds": cv["folds"],
        "ablation": ablation,
        "best_model": best_key,
        "best_label": best_label,
        "calibration": calibration_bins(y, best_oof, bins=10),
        "deciles": decile_table(y, best_oof, profit),
        "selection": selection_table(y, best_oof, profit),
        "thresholds": threshold_table(y, best_oof, profit),
        "confusion": confusion_at(y, best_oof, 0.5),
        "importance": importance[:18],
        "temporal_backtest": temporal,
        "data_quality": coverage_table(df),
        "segments": build_segments(df),
        "predictions": predictions,
    }

    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    print(f"wrote {OUT_PATH} ({os.path.getsize(OUT_PATH)} bytes)")
    print("insights:")
    for line in payload["insights"]:
        print(" -", line)


if __name__ == "__main__":
    main()

import sqlite3
import os
import requests
from flask import Flask, render_template, request, jsonify, Response, stream_with_context

app = Flask(__name__)

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data', 'trade_history.db')
LIVE_API_BASE_URL = os.getenv('LIVE_API_BASE_URL', 'https://coinbase-bot.fly.dev')


def query(sql, params=()):
    if not os.path.exists(DB_PATH):
        return []
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        cur = conn.cursor()
        cur.execute(sql, params)
        rows = [dict(r) for r in cur.fetchall()]
    finally:
        conn.close()
    return rows


def one(sql, params=()):
    if not os.path.exists(DB_PATH):
        return None
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        cur = conn.cursor()
        cur.execute(sql, params)
        row = cur.fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


def base_symbol(symbol):
    if not symbol:
        return ''
    s = symbol.upper().strip()
    for suffix in ('/USDC', '/USDT', 'USDC', 'USDT'):
        if s.endswith(suffix):
            s = s[: -len(suffix)]
    return s


@app.context_processor
def inject_globals():
    api_base = request.args.get('api') or os.getenv('LIVE_API_BASE_URL', 'https://coinbase-bot.fly.dev')
    return {'live_api_base': api_base}


@app.route('/api/<path:path>', methods=['GET'])
def proxy_api(path):
    api_base = request.args.get('api') or os.getenv('LIVE_API_BASE_URL', 'https://coinbase-bot.fly.dev')
    url = f"{api_base.rstrip('/')}/api/{path}"
    # Forward query parameters if any
    qs = request.query_string.decode('utf-8')
    if qs:
        url += f"?{qs}"
    
    if path == 'stream':
        # Optional streaming SSE proxy or forward chunked
        try:
            req = requests.get(url, stream=True, timeout=5)
            def generate():
                for chunk in req.iter_content(chunk_size=1024):
                    if chunk:
                        yield chunk
            return Response(stream_with_context(generate()), content_type=req.headers.get('content-type', 'text/event-stream'))
        except Exception:
            return jsonify({'error': 'Live stream unavailable'}), 503

    try:
        resp = requests.get(url, timeout=3.0)
        return Response(resp.content, status=resp.status_code, content_type=resp.headers.get('content-type', 'application/json'))
    except Exception as e:
        return jsonify({'error': str(e), 'status': 'offline'}), 503


@app.route('/')
def dashboard():
    overall = one('''
        SELECT COUNT(*) as total,
               SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) as wins,
               SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END) as losses,
               ROUND(AVG(profit_pct), 2) as avg_profit,
               ROUND(SUM(profit_pct), 2) as total_profit
        FROM trades WHERE outcome IN ('win', 'loss')
    ''') or {'total': 0, 'wins': 0, 'losses': 0, 'avg_profit': 0, 'total_profit': 0}
    total = overall.get('total') or 0
    wins = overall.get('wins') or 0
    losses = overall.get('losses') or 0
    overall['win_rate'] = round(wins / total * 100, 1) if total else 0

    open_trades = query('SELECT * FROM open_trades ORDER BY date DESC')
    active_signals = query('SELECT * FROM active_signals ORDER BY added_at DESC')
    blacklist_count = one('SELECT COUNT(*) as n FROM blacklist')['n'] if one('SELECT COUNT(*) as n FROM blacklist') else 0
    shadow_count = one('SELECT COUNT(*) as n FROM shadow_trades')['n'] if one('SELECT COUNT(*) as n FROM shadow_trades') else 0

    # last 5 realized trades
    recent = query('''
        SELECT date, symbol, base_symbol, method, status, profit_pct, duration, outcome
        FROM trades WHERE outcome IN ('win', 'loss') ORDER BY date DESC LIMIT 5
    ''')

    # method performance
    methods = query('''
        SELECT method,
               COUNT(*) as count,
               ROUND(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 1) as win_rate,
               ROUND(AVG(profit_pct), 2) as avg_profit
        FROM trades WHERE outcome IN ('win', 'loss') GROUP BY method ORDER BY count DESC
    ''')

    return render_template('dashboard.html',
                           overall=overall, open_trades=open_trades,
                           active_signals=active_signals, blacklist_count=blacklist_count,
                           shadow_count=shadow_count, recent=recent, methods=methods)


@app.route('/trades')
def trades():
    symbol_filter = request.args.get('symbol', '').strip()
    method_filter = request.args.get('method', '').strip()
    outcome_filter = request.args.get('outcome', '').strip()

    sql = '''
        SELECT id, date, symbol, base_symbol, method, status, direction, entry_price,
               tp1_price, stop_loss_price, profit_pct, duration, outcome, confidence,
               imbalance_pct, ai_reasoning
        FROM trades WHERE 1=1
    '''
    params = []
    if symbol_filter:
        sql += ' AND symbol LIKE ?'
        params.append(f'%{symbol_filter}%')
    if method_filter:
        sql += ' AND method = ?'
        params.append(method_filter)
    if outcome_filter:
        sql += ' AND outcome = ?'
        params.append(outcome_filter)
    sql += ' ORDER BY date DESC'

    rows = query(sql, tuple(params))
    methods = [r['method'] for r in query('SELECT DISTINCT method FROM trades ORDER BY method') if r.get('method')]
    return render_template('trades.html', trades=rows, methods=methods,
                           symbol_filter=symbol_filter, method_filter=method_filter,
                           outcome_filter=outcome_filter)


@app.route('/open-trades')
def open_trades_page():
    rows = query('SELECT * FROM open_trades ORDER BY date DESC')
    return render_template('open_trades.html', trades=rows)


@app.route('/signals')
def signals():
    rows = query('SELECT * FROM active_signals ORDER BY added_at DESC')
    return render_template('signals.html', signals=rows)


@app.route('/performance')
def performance():
    methods = query('''
        SELECT method,
               COUNT(*) as count,
               ROUND(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 1) as win_rate,
               ROUND(AVG(profit_pct), 2) as avg_profit,
               ROUND(SUM(profit_pct), 2) as total_profit,
               ROUND(AVG(duration_hours), 2) as avg_duration_hours
        FROM trades WHERE outcome IN ('win', 'loss') GROUP BY method ORDER BY win_rate DESC
    ''')
    monthly = query('''
        SELECT substr(date, 1, 7) as month,
               COUNT(*) as count,
               ROUND(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 1) as win_rate,
               ROUND(SUM(profit_pct), 2) as total_profit
        FROM trades WHERE outcome IN ('win', 'loss') GROUP BY month ORDER BY month DESC
    ''')
    return render_template('performance.html', methods=methods, monthly=monthly)


@app.route('/symbols')
def symbols():
    rows = query('''
        SELECT base_symbol as symbol, COUNT(*) as total,
               SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) as wins,
               SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END) as losses,
               ROUND(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 1) as win_rate,
               ROUND(AVG(profit_pct), 2) as avg_profit,
               ROUND(SUM(profit_pct), 2) as total_profit,
               MAX(date) as last_trade
        FROM trades WHERE outcome IN ('win', 'loss') GROUP BY base_symbol
        ORDER BY total DESC
    ''')
    for r in rows:
        r['losses'] = r['losses'] or 0
    return render_template('symbols.html', symbols=rows)


@app.route('/blacklist')
def blacklist():
    rows = query('SELECT * FROM blacklist ORDER BY symbol')
    return render_template('blacklist.html', rows=rows)


@app.route('/shadow')
def shadow():
    rows = query('SELECT * FROM shadow_trades ORDER BY created_at DESC')
    return render_template('shadow.html', rows=rows)


if __name__ == '__main__':
    app.run(host='127.0.0.1', port=5000, debug=True)

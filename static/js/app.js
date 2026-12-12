/* ML Signal Validator — shared dashboard runtime (cookie-based edge auth).
 *
 * Auth now flows through Cloudflare Pages Functions:
 *   - Session cookie `msv_session` (HttpOnly, Secure, SameSite=Lax) set by
 *     /api/auth/login and /api/auth/google/callback, validated by /api/auth/me.
 *   - All telemetry API calls are proxied through /api/telemetry/<path> (BFF),
 *     which enforces the session and forwards a cryptographically signed user
 *     identity to the upstream Fly.io backend.
 *   - No secrets or tokens are ever stored in localStorage or exposed to the
 *   browser. The `msv_session` cookie is HttpOnly and sent automatically
 *     with credentials: 'include'.
 *
 * Data strategy: live-first via BFF proxy, with transparent fallback to
 * exported snapshots in ./static/data/*.json.
 */
(function () {
  'use strict';

  var BASE = './static/data';
  var API_BASE = '/api/telemetry'; // BFF proxy on the same origin
  var AUTH_BASE = '/api/auth';     // Edge auth endpoints
  var SESSION_COOKIE = 'msv_session';

  /* Session / auth state */
  var sessionUser = null;   // { id, email, role, ... } or null
  var authChecked = false;  // whether /api/auth/me has been polled
  var authRequired = false; // set true after a 401/403 — stop live retries/SSE
  var healthIntervalId = null;
  var sseSource = null;

  /* ---- Helpers ---- */
  function esc(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function round(v, dec) {
    var p = Math.pow(10, dec || 0);
    return Math.round((Number(v) || 0) * p) / p;
  }

  function parseDurationHours(d) {
    if (d == null) return 0;
    if (typeof d === 'number') return d;
    var s = String(d).toLowerCase();
    var total = 0;
    var m = s.match(/([\d.]+)\s*d/); if (m) total += parseFloat(m[1]) * 24;
    m = s.match(/([\d.]+)\s*h/); if (m) total += parseFloat(m[1]);
    m = s.match(/([\d.]+)\s*m/); if (m) total += parseFloat(m[1]) / 60;
    if (!total) { m = s.match(/^([\d.]+)$/); if (m) total = parseFloat(m[1]); }
    return total;
  }

  function isNil(v) {
    return v === null || v === undefined || v === '' || (typeof v === 'number' && isNaN(v));
  }

  function fmtMoney(n, dec) {
    if (isNil(n)) return '–';
    var num = Number(n);
    if (isNaN(num)) return '–';
    return num.toFixed(dec == null ? 2 : dec);
  }

  function fmtNum(n, dec) {
    if (isNil(n)) return '–';
    var num = Number(n);
    if (isNaN(num)) return '–';
    try {
      return num.toLocaleString(undefined, {
        minimumFractionDigits: dec == null ? 0 : dec,
        maximumFractionDigits: dec == null ? 2 : dec
      });
    } catch (e) {
      return num.toFixed(dec == null ? 0 : dec);
    }
  }

  function fmtPct(n, dec) {
    if (isNil(n)) return '–';
    var num = Number(n);
    if (isNaN(num)) return '–';
    return num.toFixed(dec == null ? 1 : dec) + '%';
  }

  function fmtDate(s) {
    if (isNil(s)) return '–';
    var d = new Date(String(s).replace(' ', 'T'));
    if (isNaN(d.getTime())) return String(s);
    return d.toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: '2-digit',
      hour: '2-digit', minute: '2-minute'
    });
  }

  /* ---- Auth (cookie-based) ---- */
  function jsonHeaders(extra) {
    var h = { 'Content-Type': 'application/json' };
    if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
    return h;
  }

  async function apiAuth(path, opts) {
    opts = opts || {};
    var res = await fetch(AUTH_BASE + path, {
      method: opts.method || 'GET',
      headers: jsonHeaders(opts.headers),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'include', // send HttpOnly session cookie
      cache: 'no-store',
    });
    return res;
  }

  async function apiFetch(path, opts) {
    opts = opts || {};
    var res = await fetch(API_BASE + '/' + String(path).replace(/^\/+/, ''), {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body,
      credentials: 'include', // BFF proxy reads the session cookie
      cache: 'no-store',
      redirect: 'manual',
    });
    if (res.status === 401 || res.status === 403) {
      authRequired = true;
      stopLive();
    }
    return res;
  }

  async function checkSession() {
    try {
      var res = await apiAuth('/me');
      if (res.ok) {
        sessionUser = await res.json();
        authChecked = true;
        return sessionUser;
      }
      sessionUser = null;
      authChecked = true;
      return null;
    } catch (e) {
      sessionUser = null;
      authChecked = true;
      return null;
    }
  }

  function isAuthenticated() {
    return !!sessionUser && !authRequired;
  }

  function getUser() {
    return sessionUser;
  }

  async function login(email, password, rememberMe) {
    var res = await apiAuth('/login', {
      method: 'POST',
      body: { email: email, password: password, remember_me: rememberMe === true },
    });
    var data = await res.json().catch(function () { return {}; });
    if (res.ok && data.user) {
      sessionUser = data.user;
      authChecked = true;
      authRequired = false;
    }
    return { ok: res.ok, status: res.status, data: data };
  }

  async function register(email, password) {
    var res = await apiAuth('/register', {
      method: 'POST',
      body: { email: email, password: password },
    });
    var data = await res.json().catch(function () { return {}; });
    return { ok: res.ok, status: res.status, data: data };
  }

  async function logout() {
    try { await apiAuth('/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
    sessionUser = null;
    authChecked = true;
    authRequired = false;
    stopLive();
  }

  function stopLive() {
    if (healthIntervalId) { clearInterval(healthIntervalId); healthIntervalId = null; }
    if (sseSource) { try { sseSource.close(); } catch (e) {} sseSource = null; }
  }

  /* ---- Live fetching (via BFF proxy) ---- */
  function timeoutSignal(ms) {
    if (typeof AbortController === 'undefined') return { signal: undefined, clear: function () {} };
    var ctrl = new AbortController();
    var id = setTimeout(function () { ctrl.abort(); }, ms);
    return { signal: ctrl.signal, clear: function () { clearTimeout(id); } };
  }

  function fetchLive(path, timeoutMs) {
    if (authRequired) return Promise.reject(new Error('Auth required'));
    var t = timeoutSignal(timeoutMs || 4000);
    var headers = {};
    return apiFetch(path, { headers: headers, signal: t.signal })
      .then(function (res) {
        t.clear();
        if (res.status === 401 || res.status === 403) {
          authRequired = true;
          stopLive();
          throw new Error('Live API auth required ' + res.status);
        }
        if (!res.ok) throw new Error('Live API ' + res.status);
        return res.json();
      })
      .catch(function (err) {
        t.clear();
        throw err;
      });
  }

  function fetchSnapshot(name) {
    return fetch(BASE + '/' + name + '?t=' + Date.now(), { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('Snapshot ' + name + ' ' + res.status);
        return res.json();
      });
  }

  // Compatibility shim used by all root HTML pages: fetchJson('overall.json').
  function fetchJson(name) {
    return fetchLiveMapped(name)
      .then(function (data) {
        if (authRequired) return data;
        return data;
      })
      .catch(function (err) {
        if (window.console) console.warn('Live data for ' + name + ' failed (' + err.message + '), using snapshot.');
        return fetchSnapshot(name).then(function (data) {
          if (authRequired) { /* stay locked */ }
          return data;
        });
      });
  }

  function fetchLiveMapped(name) {
    var live;
    switch (name) {
      case 'overall.json':
        live = fetchLive('overview');
        return live.then(function (o) {
          var r = (o && o.realized) || {};
          var total = Number(r.total || 0);
          var avg = Number(r.avg_profit || 0);
          return {
            total: total,
            wins: Number(r.wins || 0),
            losses: Number(r.losses || 0),
            win_rate: Number(r.win_rate || 0),
            avg_profit: avg,
            total_profit: r.total_pnl != null ? Number(r.total_pnl) : round(avg * total, 2),
            open_positions: o.open_positions || 0,
            open_unrealized_pnl: o.open_unrealized_pnl != null ? o.open_unrealized_pnl : o.avg_unrealized_pnl,
            avg_unrealized_pnl: o.avg_unrealized_pnl != null ? o.avg_unrealized_pnl : o.open_unrealized_pnl,
            signals_per_cycle: o.signals_per_cycle,
            manual_cancel: o.manual_cancel,
            tickers: o.tickers,
          };
        });

      case 'methods.json':
        return liveTrades().then(aggregateMethods);

      case 'monthly.json':
        return liveTrades().then(aggregateMonthly);

      case 'symbols.json':
        return liveTrades().then(aggregateSymbols);

      case 'trades_realized.json':
        return liveTrades().then(function (rows) {
          return rows.filter(function (t) { return t.outcome === 'win' || t.outcome === 'loss'; });
        });

      case 'trades.json':
        return liveTrades();

      case 'open_trades.json':
        return fetchLive('signals/live').then(function (d) {
          return (d && d.open) || [];
        });

      case 'active_signals.json':
        return fetchLive('signals/live').then(function (d) {
          return ((d && d.open) || []).map(function (t) {
            var entry = Number(t.entry_price || 0);
            var tp = t.tp_price != null ? Number(t.tp_price) : null;
            return {
              symbol: t.symbol,
              entry_price: entry,
              tp_price: tp,
              tp_pct: tp && entry ? round(((tp - entry) / entry) * 100, 2) : null,
              confidence: t.confidence,
              reason: t.ai_reasoning || t.reason || t.method || 'live position',
              added_at: t.date || t.added_at || ''
            };
          });
        });

      case 'funnel.json':
        return fetchLive('funnel');

      case 'health.json':
        return fetchLive('health');

      case 'logs_recent.json':
        return fetchLive('logs/recent?limit=300');

      default:
        return Promise.reject(new Error('No live mapping for ' + name));
    }
  }

  var _liveTradesCache = null;
  var _liveTradesAt = 0;

  function liveTrades() {
    var now = Date.now();
    if (_liveTradesCache && now - _liveTradesAt < 10000) {
      return Promise.resolve(_liveTradesCache);
    }
    return fetchLive('trades?limit=1000').then(function (res) {
      var rows = ((res && res.rows) || []).map(normalizeTrade);
      _liveTradesCache = rows;
      _liveTradesAt = Date.now();
      return rows;
    });
  }

  function normalizeTrade(t) {
    var status = String(t.status || '').toUpperCase();
    var outcome = t.outcome || (status === 'TP_HIT' ? 'win'
      : (status === 'SL_HIT') ? 'loss'
      : (status === 'MANUAL_CANCEL') ? 'ignored_test'
      : (status === 'IGNORED_FUTURES') ? 'ignored_futures'
      : (status === 'OPEN' ? 'open' : ''));
    if (outcome) outcome = String(outcome).toLowerCase();
    return {
      id: t.id,
      date: t.date || t.created_at || '',
      symbol: t.symbol || t.base_symbol || '',
      base_symbol: t.base_symbol || baseSymbol(t.symbol || ''),
      method: t.method || '',
      status: status,
      outcome: outcome,
      direction: t.direction || 'Long',
      entry_price: t.entry_price,
      tp1_price: t.tp1_price != null ? t.tp1_price : t.tp_price,
      stop_loss_price: t.stop_loss_price,
      sl_price: t.sl_price,
      profit_pct: t.profit_pct,
      duration: t.duration || '',
      confidence: t.confidence,
      imbalance_pct: t.imbalance_pct,
      ai_reasoning: t.ai_reasoning,
      raw: t
    };
  }

  function baseSymbol(symbol) {
    return String(symbol || '').replace(/USDC$|USD$|-USD$/, '').replace(/-/g, '');
  }

  function aggregateMethods(trades) {
    var map = {};
    trades.forEach(function (t) {
      if (!isReal(t)) return;
      var key = t.method || 'Unknown';
      if (!map[key]) map[key] = { method: key, count: 0, wins: 0, total_profit: 0, duration: 0 };
      var g = map[key];
      g.count++;
      if (isWin(t)) g.wins++;
      g.total_profit += Number(t.profit_pct) || 0;
      g.duration += parseDurationHours(t.duration);
    });
    return Object.keys(map).map(function (k) {
      var g = map[k];
      return {
        method: g.method,
        count: g.count,
        win_rate: g.count ? round((g.wins / g.count) * 100, 1) : 0,
        avg_profit: g.count ? round(g.total_profit / g.count, 2) : 0,
        total_profit: round(g.total_profit, 2),
        avg_duration_hours: g.count ? round(g.duration / g.count, 1) : 0
      };
    }).sort(function (a, b) { return b.count - a.count; });
  }

  function aggregateMonthly(trades) {
    var map = {};
    trades.forEach(function (t) {
      if (!isReal(t)) return;
      var month = String(t.date || '').slice(0, 7) || '—';
      if (!map[month]) map[month] = { month: month, count: 0, wins: 0, total_profit: 0 };
      var g = map[month];
      g.count++;
      if (isWin(t)) g.wins++;
      g.total_profit += Number(t.profit_pct) || 0;
    });
    return Object.keys(map).sort().reverse().map(function (k) {
      var g = map[k];
      return {
        month: g.month,
        count: g.count,
        win_rate: g.count ? round((g.wins / g.count) * 100, 1) : 0,
        total_profit: round(g.total_profit, 2)
      };
    });
  }

  function aggregateSymbols(trades) {
    var map = {};
    trades.forEach(function (t) {
      if (!isReal(t)) return;
      var sym = t.base_symbol || baseSymbol(t.symbol);
      if (!map[sym]) map[sym] = { symbol: sym, total: 0, wins: 0, losses: 0, total_profit: 0, last_trade: '' };
      var g = map[sym];
      g.total++;
      if (isWin(t)) g.wins++; else g.losses++;
      g.total_profit += Number(t.profit_pct) || 0;
      if (!g.last_trade || String(t.date) > g.last_trade) g.last_trade = t.date;
    });
    return Object.keys(map).map(function (k) {
      var g = map[k];
      return {
        symbol: g.symbol,
        total: g.total,
        wins: g.wins,
        losses: g.losses,
        win_rate: g.total ? round((g.wins / g.total) * 100, 1) : 0,
        avg_profit: g.total ? round(g.total_profit / g.total, 2) : 0,
        total_profit: round(g.total_profit, 2),
        last_trade: g.last_trade
      };
    }).sort(function (a, b) { return b.total - a.total; });
  }

  function isWin(t) {
    var o = String(t.outcome || '').toLowerCase();
    if (o === 'win') return true;
    if (o === 'loss') return false;
    return String(t.status || '').toUpperCase() === 'TP_HIT';
  }

  function isReal(t) {
    var o = String(t.outcome || '').toLowerCase();
    return o === 'win' || o === 'loss';
  }

  /* ---- Badges ---- */
  function badgeForOutcome(outcome) {
    if (!outcome) return '<span class="badge badge-ignored">–</span>';
    var o = String(outcome).toLowerCase();
    if (o === 'win') return '<span class="badge badge-win">Win</span>';
    if (o === 'loss') return '<span class="badge badge-loss">Loss</span>';
    if (o === 'open') return '<span class="badge badge-pending">Open</span>';
    return '<span class="badge badge-ignored">' + esc(outcome) + '</span>';
  }

  function badgeForStatus(status) {
    if (!status) return '<span class="badge badge-ignored">–</span>';
    var s = String(status).toUpperCase();
    if (s === 'OPEN') return '<span class="badge badge-pending">Open</span>';
    if (s === 'TP_HIT') return '<span class="badge badge-tp">TP Hit</span>';
    if (s === 'SL_HIT') return '<span class="badge badge-sl">SL Hit</span>';
    if (s === 'MANUAL_CANCEL') return '<span class="badge badge-loss">Manual Cancel</span>';
    if (s === 'IGNORED_FUTURES') return '<span class="badge badge-ignored">Ignored</span>';
    if (s === 'CLOSED') return '<span class="badge badge-win">Closed</span>';
    return '<span class="badge badge-ignored">' + esc(status) + '</span>';
  }

  function pnlClass(v) {
    var n = Number(v);
    if (isNil(v) || isNaN(n)) return '';
    return n >= 0 ? 'text-green' : 'text-red';
  }

  function holdingAge(dateStr) {
    if (!dateStr) return '–';
    var start = new Date(String(dateStr).replace(' ', 'T'));
    if (isNaN(start.getTime())) return '–';
    var ms = Date.now() - start.getTime();
    if (ms < 0) ms = 0;
    var mins = Math.floor(ms / 60000);
    var hours = Math.floor(mins / 60);
    var days = Math.floor(hours / 24);
    if (days > 0) return days + 'd ' + (hours % 24) + 'h';
    if (hours > 0) return hours + 'h ' + (mins % 60) + 'm';
    return mins + 'm';
  }

  /* ---- Rendering helpers ---- */
  function renderKpis(kpis) {
    return kpis.map(function (k) {
      return '<div class="kpi-card">' +
        '<div class="kpi-label">' + esc(k.label) + '</div>' +
        '<div class="kpi-value ' + (k.color || '') + '">' + (k.html != null ? k.html : esc(k.value)) + '</div>' +
        '<div class="kpi-sub">' + (k.subHtml != null ? k.subHtml : esc(k.sub || '')) + '</div>' +
        '</div>';
    }).join('');
  }

  function buildTable(opts) {
    var rows = opts.rows || [];
    if (rows.length === 0) {
      return '<div class="empty">' + esc(opts.emptyMsg || 'No records found.') + '</div>';
    }
    var thead = (opts.columns || []).map(function (c) {
      return '<th class="' + (c.className || '') + '">' + esc(c.label) + '</th>';
    }).join('');
    var tbody = rows.map(function (r) {
      return '<tr' + (opts.rowAttrs ? ' ' + opts.rowAttrs(r) : '') + '>' + opts.rowRenderer(r) + '</tr>';
    }).join('');
    return '<table><thead><tr>' + thead + '</tr></thead><tbody>' + tbody + '</tbody></table>';
  }
  function renderTable(opts) { return buildTable(opts); }

  /* ---- Live stream (SSE via BFF proxy) ---- */
  function connectSSE(onEvent) {
    if (typeof EventSource === 'undefined') return null;
    if (authRequired) return null;
    var url = API_BASE + '/stream';
    var es = new EventSource(url);
    sseSource = es;
    var names = ['log_line', 'heartbeat', 'cycle_complete', 'signal_event', 'message'];
    names.forEach(function (name) {
      es.addEventListener(name, function (e) {
        var data = {};
        try { data = JSON.parse(e.data); } catch (err) { data = { message: e.data }; }
        try { onEvent(name, data); } catch (err) { /* keep stream alive */ }
      });
    });
    es.onopen = function () { if (!authRequired) {}; };
    es.onerror = function () {
      if (authRequired) { try { es.close(); } catch (e) {} sseSource = null; }
    };
    return es;
  }

  /* ---- Theme ---- */
  function getTheme() {
    try { return localStorage.getItem('msv_theme') || 'light'; } catch (e) { return 'light'; }
  }
  function setTheme(theme) {
    try { localStorage.setItem('msv_theme', theme); } catch (e) {}
    var root = document.documentElement;
    if (theme === 'dark') root.setAttribute('data-theme', 'dark');
    else root.removeAttribute('data-theme');
    var btn = document.getElementById('btn-theme-toggle');
    if (btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
  }
  function toggleTheme() {
    var cur = getTheme();
    setTheme(cur === 'dark' ? 'light' : 'dark');
  }

  /* ---- Navbar (workspace shell) ---- */
  function renderWorkspaceNav(activePage) {
    var pages = [
      { href: 'dashboard.html', label: 'Dashboard', icon: '📊' },
      { href: 'trades.html', label: 'Trades', icon: '💱' },
      { href: 'open-trades.html', label: 'Open Trades', icon: '📈' },
      { href: 'signals.html', label: 'Signals', icon: '📡' },
      { href: 'performance.html', label: 'Performance', icon: '📈' },
      { href: 'symbols.html', label: 'Symbols', icon: '🪙' },
      { href: 'blacklist.html', label: 'Blacklist', icon: '🚫' },
    ];
    var links = pages.map(function (p) {
      var active = activePage === p.href ? 'active' : '';
      return '<button class="nav-item ' + active + '" onclick="location.href=\'./' + p.href + '\'">' +
        '<span class="nav-icon">' + esc(p.icon) + '</span>' + esc(p.label) + '</button>';
    }).join('');
    var user = sessionUser || {};
    var initials = (user.email || 'U').split('@')[0].slice(0, 2).toUpperCase();
    return '' +
    '<div class="sidebar">' +
    '  <div class="sidebar-header">' +
    '    <div class="brand"><div class="brand-box">MSV</div><div class="brand-name">ML Signal Validator</div></div>' +
    '  </div>' +
    '  <div class="sidebar-nav">' + links + '</div>' +
    '  <div class="sidebar-footer">' +
    '    <div class="user-card">' +
    '      <div class="user-avatar">' + esc(initials) + '</div>' +
    '      <div class="user-info">' +
    '        <div class="user-name">' + esc(user.display_name || user.email || 'User') + '</div>' +
    '        <div class="user-email">' + esc(user.email) + ' <span style="opacity:0.7;">[' + esc(user.role || 'viewer') + ']</span></div>' +
    '      </div>' +
    '    </div>' +
    '    <button class="btn btn-sm" id="btn-sign-out-workspace">Sign out</button>' +
    '  </div>' +
    '</div>' +
    '<div class="topbar">' +
    '  <div class="topbar-left">' +
    '    <button class="btn btn-sm btn-outline" id="btn-toggle-sidebar" style="display:none;">☰</button>' +
    '    <div class="brand"><div class="brand-box">MSV</div><div class="brand-name">ML Signal Validator</div></div>' +
    '  </div>' +
    '  <div class="topbar-center">' +
    '    <div class="ticker-bar" id="ticker-bar"><span class="muted">Loading market data…</span></div>' +
    '  </div>' +
    '  <div class="topbar-right">' +
    '    <span id="live-badge" class="live-badge connecting" data-live-badge><span class="status-dot"></span>CONNECTING</span>' +
    '    <button class="theme-toggle" id="btn-theme-toggle" title="Toggle dark mode">🌙</button>' +
    '  </div>' +
    '</div>' +
    '<div class="main" id="workspace-main">' +
    '  <div id="workspace-content"></div>' +
    '</div>';
  }

  function initTicker() {
    // Load tickers once from overview (already fetched on dashboard), then poll lightly.
    var tickersEl = document.getElementById('ticker-bar');
    if (!tickersEl) return;
    function render(tickers) {
      var html = '';
      ['BTC-USDC', 'ETH-USDC'].forEach(function (sym) {
        var t = (tickers && tickers[sym]) || { price: null, change_pct: null };
        var price = t.price == null ? '–' : '$' + Number(t.price).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        var change = t.change_pct == null ? '–' : (t.change_pct >= 0 ? '+' : '') + t.change_pct + '%';
        var cls = t.change_pct == null ? '' : (t.change_pct >= 0 ? 'pos' : 'neg');
        html += '<div class="ticker-item"><span class="ticker-symbol">' + esc(sym) + '</span>' +
          '<span class="ticker-price">' + esc(price) + '</span>' +
          '<span class="ticker-change ' + esc(cls) + '">' + esc(change) + '</span></div>';
      });
      tickersEl.innerHTML = html;
    }
    render({});
    // Refresh tickers every 30s via overview (cheap, cached on backend).
    setInterval(function () {
      if (authRequired) return;
      fetchLive('overview', 5000).then(function (o) {
        render((o && o.tickers) || {});
      }).catch(function () { /* keep last values */ });
    }, 30000);
  }

  /* ---- Boot: check session, then route ---- */
  function boot() {
    checkSession().then(function (user) {
      var isAuthPage = /(login|register)\.html$/.test(window.location.pathname);
      if (user) {
        // Already authenticated: go to dashboard unless on login/register.
        if (isAuthPage) { location.replace('./dashboard.html'); return; }
        renderWorkspace();
      } else {
        // Not authenticated: show login unless on public landing.
        if (isAuthPage) { renderAuthPage(); }
        else { renderPublicLanding(); }
      }
    });
  }

  function renderWorkspace() {
    var path = window.location.pathname;
    var activePage = path === '/' || path.endsWith('index.html') ? 'dashboard.html' : path.split('/').pop();
    if (!activePage || activePage === 'index.html') activePage = 'dashboard.html';
    document.body.innerHTML = renderWorkspaceNav(activePage) + '<div class="sidebar-backdrop" id="sidebar-backdrop"></div>';
    document.getElementById('btn-sign-out-workspace').addEventListener('click', function (e) {
      e.preventDefault(); logout(); location.replace('./login.html');
    });
    document.getElementById('btn-theme-toggle').addEventListener('click', toggleTheme);
    setTheme(getTheme());
    initTicker();

    // Mobile sidebar toggle
    var btnToggle = document.getElementById('btn-toggle-sidebar');
    var backdrop = document.getElementById('sidebar-backdrop');
    var sidebar = document.querySelector('.sidebar');
    if (btnToggle && backdrop && sidebar) {
      btnToggle.style.display = 'inline-flex';
      btnToggle.addEventListener('click', function () {
        var open = document.body.classList.toggle('sidebar-open');
        backdrop.classList.toggle('open', open);
      });
      backdrop.addEventListener('click', function () {
        document.body.classList.remove('sidebar-open');
        backdrop.classList.remove('open');
      });
    }
  }

  function renderAuthPage() {
    // Default: if on login.html, show login form; register.html shows register form.
    // The HTML files themselves contain the form markup; this JS just wires auth handlers.
  }

  function renderPublicLanding() {
    // index.html contains its own landing markup; this JS wires the login/register links.
  }

  function startHealth() {
    if (healthIntervalId) return;
    healthIntervalId = setInterval(function () {
      if (authRequired) return;
      fetchLive('health', 5000).then(function (h) {
        var badge = document.getElementById('live-badge');
        if (badge) {
          badge.className = 'live-badge live';
          badge.innerHTML = '<span class="status-dot"></span>LIVE';
        }
        var detail = document.getElementById('health-metrics');
        if (detail && h) {
          var regime = h.btc_regime || 'NORMAL';
          detail.innerHTML =
            '<span class="pill">Uptime ' + Math.round(h.uptime_s || 0) + 's</span>' +
            '<span class="pill">Cycle #' + esc(h.cycle == null ? '—' : h.cycle) + '</span>' +
            '<span class="pill ' + (regime === 'NORMAL' ? 'text-green' : 'text-red') + '">BTC ' + esc(regime) + '</span>';
        }
      }).catch(function () {
        if (authRequired) return;
        var badge = document.getElementById('live-badge');
        if (badge) {
          badge.className = 'live-badge offline';
          badge.innerHTML = '<span class="status-dot"></span>OFFLINE';
        }
      });
    }, 30000);
    // initial
    fetchLive('health', 5000).catch(function () {});
  }

  // ---- Global API surface (used by HTML pages) ----
  var api = {
    BASE: BASE,
    API_BASE: API_BASE,
    checkSession: checkSession,
    isAuthenticated: isAuthenticated,
    getUser: getUser,
    login: login,
    register: register,
    logout: logout,
    fetchLive: fetchLive,
    fetchSnapshot: fetchSnapshot,
    fetchJson: fetchJson,
    fetchApi: apiFetch,
    startHealth: startHealth,
    connectSSE: connectSSE,
    stopLive: stopLive,
    renderKpis: renderKpis,
    buildTable: buildTable,
    renderTable: renderTable,
    esc: esc,
    fmtMoney: fmtMoney,
    fmtNum: fmtNum,
    fmtPct: fmtPct,
    fmtDate: fmtDate,
    pnlClass: pnlClass,
    holdingAge: holdingAge,
    badgeForOutcome: badgeForOutcome,
    badgeForStatus: badgeForStatus,
    normalizeTrade: normalizeTrade,
    aggregateMethods: aggregateMethods,
    aggregateMonthly: aggregateMonthly,
    aggregateSymbols: aggregateSymbols,
    parseDurationHours: parseDurationHours,
    toggleTheme: toggleTheme,
    setTheme: setTheme,
    getTheme: getTheme,
    // Legacy aliases
    signOut: signOutLegacy,
    setAuthToken: setAuthTokenLegacy,
    verifyToken: verifyTokenLegacy,
    showAuthGate: showAuthGateLegacy,
    hideAuthGate: hideAuthGateLegacy,
    renderNavbar: renderWorkspaceNav,
  };

  Object.keys(api).forEach(function (key) {
    try { window[key] = api[key]; } catch (e) { /* ignore */ }
  });

  // Backward-compatible aliases for legacy pages.
  function signOutLegacy() { logout(); location.replace('./login.html'); }
  function setAuthTokenLegacy() { /* cookie-based auth: no-op */ }
  function verifyTokenLegacy(token, onResult) {
    checkSession().then(function () { onResult(!!sessionUser && !authRequired); });
  }
  function showAuthGateLegacy() { /* handled by checkSession routing */ }
  function hideAuthGateLegacy() { /* no-op */ }

  // Global sign-out handler
  document.addEventListener('click', function (e) {
    if (e.target && e.target.id === 'btn-sign-out-workspace') {
      e.preventDefault();
      logout();
      location.replace('./login.html');
    }
  }, true);

  // Boot on ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

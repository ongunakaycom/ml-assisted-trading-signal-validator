/* ML Signal Validator – shared dashboard runtime.
 *
 * Classic script (no modules) so every helper below is available both as a
 * global binding and explicitly on `window`. The root GitHub Pages HTML files
 * rely on these globals.
 *
 * Data strategy: live-first (telemetry REST API on Fly.io) with a transparent
 * fallback to the exported snapshots in ./static/data/*.json.
 */
(function () {
  'use strict';

  var DEFAULT_LIVE_API = 'https://coinbase-bot.fly.dev';
  var BASE = './static/data';
  var API_TOKEN_KEY = 'msv_api_token';

  /* Client-side API token (never hardcoded). Stored in localStorage only. */
  var apiToken = null;

  function loadApiToken() {
    try {
      apiToken = localStorage.getItem(API_TOKEN_KEY) || null;
    } catch (e) { apiToken = null; }
    // One-time URL hash bootstrap: #token=... → save to localStorage, strip from URL
    try {
      var qs = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      var hashToken = qs.get('token');
      if (hashToken) {
        try { localStorage.setItem(API_TOKEN_KEY, hashToken); } catch (e) { /* ignore */ }
        apiToken = hashToken;
        window.history.replaceState(null, document.title, window.location.pathname + window.location.search);
      }
    } catch (e) { /* ignore */ }
  }

  loadApiToken();

  /* Auth state: true once a 401/403 has been received – stop live retries/SSE. */
  var authRequired = false;
  var healthIntervalId = null;
  var sseSource = null;

  function setAuthRequired() {
    authRequired = true;
    // Revoke the active session: clear token + stop SSE / health polling.
    try { localStorage.removeItem(API_TOKEN_KEY); apiToken = null; } catch (e) {}
    if (healthIntervalId) { clearInterval(healthIntervalId); healthIntervalId = null; }
    if (sseSource) { try { sseSource.close(); } catch (e) {} sseSource = null; }
    setDataSource('auth_required', '');
    // On admin pages (not the landing page), overlay the auth gate instead of
    // silently falling back to snapshot data.
    var path = window.location.pathname;
    var isLanding = path === '/' || path.endsWith('index.html');
    if (!isLanding) {
      showAuthGate(null, true);
    }
  }

  function readLiveBase() {
    try {
      var qs = new URLSearchParams(window.location.search).get('api');
      if (qs) return qs.replace(/\/+$/, '');
    } catch (e) { /* ignore */ }
    try {
      var stored = localStorage.getItem('LIVE_API_BASE_URL');
      if (stored) return stored.replace(/\/+$/, '');
    } catch (e) { /* ignore */ }
    var meta = document.querySelector('meta[name="live-api-base"]');
    if (meta && meta.content) return meta.content.replace(/\/+$/, '');
    return DEFAULT_LIVE_API;
  }

  var LIVE_API_BASE_URL = readLiveBase();

  /* ------------------------------------------------------------------ */
  /* Status badge                                                        */
  /* ------------------------------------------------------------------ */
  var dataState = 'connecting';
  var dataDetail = '';

  function setDataSource(state, detail) {
    dataState = state;
    dataDetail = detail || '';
    var badges = document.querySelectorAll('[data-live-badge], #live-badge');
    for (var i = 0; i < badges.length; i++) {
      var el = badges[i];
      el.classList.remove('live', 'offline', 'connecting', 'locked', 'autherror');
      var isLive = state === 'live';
      var isSnapshot = state === 'snapshot' || state === 'snapshot_locked';
      var isConnecting = state === 'connecting';
      var isAuthError = state === 'auth_required';
      el.classList.add(isLive ? 'live' : (isSnapshot ? 'offline' : (isConnecting ? 'connecting' : (isAuthError ? 'autherror' : 'locked'))));
      var label = state === 'live' ? 'LIVE' : (state === 'snapshot_locked' ? 'SNAPSHOT (🔒)' : (state === 'auth_required' ? 'AUTH REQUIRED (🔒)' : (state === 'snapshot' ? 'SNAPSHOT' : 'CONNECTING')));
      el.innerHTML = '<span class="status-dot"></span>' + label +
        (detail ? ' <span class="live-detail">' + esc(detail) + '</span>' : '');
      el.setAttribute('title', state === 'live'
        ? 'Streaming from ' + LIVE_API_BASE_URL
        : (state === 'snapshot_locked' ? 'No API token set – using exported snapshots. Click badge to set token.'
        : (state === 'auth_required' ? 'Invalid or missing API token – using exported snapshots. Click badge to set token.'
        : (state === 'snapshot' ? 'Live API unavailable – using exported snapshot' : 'Checking live API…'))));
    }
  }

  function initLiveStatus() {
    setupBadgeClick();
    if (!apiToken) {
      setDataSource('snapshot_locked', '');
      return;
    }
    setDataSource('connecting', '');
    refreshHealth();
    healthIntervalId = setInterval(refreshHealth, 30000);
  }

  function refreshHealth() {
    if (!apiToken) {
      setDataSource('snapshot_locked', '');
      return;
    }
    fetchLive('health', 3500).then(function (h) {
      if (authRequired) return;
      setDataSource('live', h && h.commit ? h.commit : '');
      var detail = document.getElementById('health-metrics');
      if (detail && h) {
        var regime = h.btc_regime || 'NORMAL';
        detail.innerHTML =
          '<span class="pill">Uptime ' + Math.round(h.uptime_s || 0) + 's</span>' +
          '<span class="pill">Cycle #' + esc(h.cycle == null ? '—' : h.cycle) + '</span>' +
          '<span class="pill">' + esc(h.last_cycle_duration_s == null ? '—' : h.last_cycle_duration_s) + 's / cycle</span>' +
          '<span class="pill ' + (regime === 'NORMAL' ? 'pill-green' : 'pill-red') + '">BTC ' + esc(regime) + '</span>';
      }
    }).catch(function () {
      if (authRequired) return;
      setDataSource('snapshot', '');
    });
  }

  /* ------------------------------------------------------------------ */
  /* Fetching                                                            */
  /* ------------------------------------------------------------------ */
  function timeoutSignal(ms) {
    if (typeof AbortController === 'undefined') return { signal: undefined, clear: function () {} };
    var ctrl = new AbortController();
    var id = setTimeout(function () { ctrl.abort(); }, ms);
    return { signal: ctrl.signal, clear: function () { clearTimeout(id); } };
  }

  function fetchLive(path, timeoutMs) {
    if (!apiToken) {
      return Promise.reject(new Error('No API token configured'));
    }
    var t = timeoutSignal(timeoutMs || 4000);
    var url = LIVE_API_BASE_URL + '/api/' + String(path).replace(/^\/+/, '');
    var headers = { 'Authorization': 'Bearer ' + apiToken };
    return fetch(url, { signal: t.signal, cache: 'no-store', headers: headers })
      .then(function (res) {
        t.clear();
        if (res.status === 401 || res.status === 403) {
          setAuthRequired();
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
        setDataSource('live', '');
        return data;
      })
      .catch(function (err) {
        if (window.console) console.warn('Live data for ' + name + ' failed (' + err.message + '), using snapshot.');
        return fetchSnapshot(name).then(function (data) {
          if (authRequired) {
            setDataSource('auth_required', '');
          } else if (!apiToken) {
            setDataSource('snapshot_locked', '');
          } else {
            setDataSource('snapshot', '');
          }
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
            manual_cancel: o.manual_cancel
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

  // Only TP_HIT / SL_HIT rows are "real" resolved trades. MANUAL_CANCEL and
  // IGNORED_FUTURES are audit-only and must not inflate trade counts or deflate win rate.
  function isReal(t) {
    var o = String(t.outcome || '').toLowerCase();
    return o === 'win' || o === 'loss';
  }

  /* ------------------------------------------------------------------ */
  /* Formatting                                                          */
  /* ------------------------------------------------------------------ */
  function isNil(v) { return v === null || v === undefined || v === '' || (typeof v === 'number' && isNaN(v)); }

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
      hour: '2-digit', minute: '2-digit'
    });
  }

  function esc(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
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

  /* ------------------------------------------------------------------ */
  /* Badges                                                              */
  /* ------------------------------------------------------------------ */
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

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */
  function renderNavbar(activePage) {
    var pages = [
      { href: 'index.html', label: 'Dashboard' },
      { href: 'trades.html', label: 'Trades' },
      { href: 'open-trades.html', label: 'Open Trades' },
      { href: 'signals.html', label: 'Signals' },
      { href: 'performance.html', label: 'Performance' },
      { href: 'symbols.html', label: 'Symbols' },
      { href: 'blacklist.html', label: 'Blacklist' }
    ];
    var authed = isAuthenticated();
    var links = authed ? pages.map(function (p) {
      var active = activePage === p.href ? 'active' : '';
      return '<a href="./' + p.href + '" class="' + active + '">' + esc(p.label) + '</a>';
    }).join('') : '';
    var signOutHtml = authed
      ? '<button id="btn-sign-out" class="btn" style="padding:0.4rem 0.9rem;font-size:0.8rem;">🔒 Sign Out</button>'
      : '';
    return '<nav class="navbar"><div class="container"><div class="navbar-inner">' +
      '<div class="brand"><div class="brand-box">MSV</div><div class="brand-name">ML Signal Validator</div></div>' +
      '<div class="nav-links">' + links + '</div>' +
      '<div class="auth-actions">' + signOutHtml + '</div>' +
      '<span id="live-badge" class="live-badge connecting" data-live-badge><span class="status-dot"></span>CONNECTING</span>' +
      '</div></div></nav>';
  }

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

  // Alias requested by the dashboard contract.
  function renderTable(opts) { return buildTable(opts); }

  /* ------------------------------------------------------------------ */
  /* Live stream                                                         */
  /* ------------------------------------------------------------------ */
  function connectSSE(onEvent) {
    if (typeof EventSource === 'undefined') return null;
    if (!apiToken) return null; // no token → no live SSE
    var url = LIVE_API_BASE_URL + '/api/stream?token=' + encodeURIComponent(apiToken);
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
    es.onopen = function () { if (!authRequired) setDataSource('live', ''); };
    es.onerror = function () {
      if (authRequired) { try { es.close(); } catch (e) {} sseSource = null; }
    };
    return es;
  }

  function setupBadgeClick() {
    var badges = document.querySelectorAll('[data-live-badge], #live-badge');
    for (var i = 0; i < badges.length; i++) {
      (function (el) {
        el.addEventListener('click', function () {
          var current = localStorage.getItem(API_TOKEN_KEY) || null;
          var msg = current
            ? 'A token is already set. Enter a new token, or leave blank to clear it:'
            : 'No API token set. Enter a token to unlock live telemetry, or leave blank to stay on snapshots:';
          var newToken = prompt(msg);
          if (newToken === null) return; // user cancelled
          newToken = newToken.trim();
          try {
            if (newToken) {
              localStorage.setItem(API_TOKEN_KEY, newToken);
              apiToken = newToken;
              authRequired = false;
            } else {
              localStorage.removeItem(API_TOKEN_KEY);
              apiToken = null;
              authRequired = false;
            }
          } catch (e) { /* ignore storage errors */ }
          location.reload();
        });
      })(badges[i]);
    }
  }

  function toggleLogs() {
    window.logsPaused = !window.logsPaused;
    var btn = document.getElementById('log-pause-btn');
    if (btn) btn.textContent = window.logsPaused ? 'Resume' : 'Pause';
    return window.logsPaused;
  }

  function clearLogs() {
    var el = document.getElementById('live-log-console');
    if (el) el.innerHTML = '<div class="terminal-muted">[System] Log console cleared.</div>';
    if (window.logBuffer) window.logBuffer.length = 0;
  }

  function switchTab(tab) {
    ['signals', 'funnel', 'logs'].forEach(function (t) {
      var panel = document.getElementById('tab-' + t);
      var btn = document.getElementById('tab-btn-' + t);
      if (panel) panel.classList.add('hidden');
      if (btn) btn.className = 'tab-btn';
    });
    var panel = document.getElementById('tab-' + tab);
    var btn = document.getElementById('tab-btn-' + tab);
    if (panel) panel.classList.remove('hidden');
    if (btn) btn.className = 'tab-btn active';
  }

  function toggleReason(tr) {
    var next = tr && tr.nextElementSibling;
    if (next && next.classList.contains('reason-row')) next.classList.toggle('hidden');
  }

  function appendTerminalLine(container, data, paused) {
    if (!container) return;
    var level = String(data.level || 'INFO').toUpperCase();
    var line = document.createElement('div');
    line.className = 'terminal-line ' + (level === 'ERROR' ? 'lvl-error' : (level === 'WARNING' || level === 'WARN' ? 'lvl-warn' : 'lvl-info'));
    var ts = data.timestamp || new Date().toLocaleTimeString();
    line.textContent = '[' + ts + '] [' + level + '] [' + (data.component || 'ENGINE') + ']' +
      (data.symbol ? ' (' + data.symbol + ')' : '') + ' ' + (data.message || '');
    var seed = container.querySelector('.terminal-muted');
    if (seed) seed.remove();
    container.appendChild(line);
    if (!paused) container.scrollTop = container.scrollHeight;
  }

  /* ------------------------------------------------------------------ */
  /* Admin Auth Guard                                                   */
  /* ------------------------------------------------------------------ */

  var AUTH_GATE_ID = 'auth-gate-overlay';

  function isAuthenticated() {
    return !!apiToken && !authRequired;
  }

  // Fetch a live API path using a specific token (without mutating apiToken).
  // Used to verify a user-supplied token before accepting it.
  function fetchLiveWithToken(token, path, timeoutMs) {
    var t = timeoutSignal(timeoutMs || 5000);
    var url = LIVE_API_BASE_URL + '/api/' + String(path).replace(/^\/+/, '');
    var headers = { 'Authorization': 'Bearer ' + token };
    return fetch(url, { signal: t.signal, cache: 'no-store', headers: headers })
      .then(function (res) {
        t.clear();
        if (res.status === 401 || res.status === 403) throw new Error('Auth failed ' + res.status);
        if (!res.ok) throw new Error('Live API ' + res.status);
        return res.json();
      });
  }

  function verifyToken(token, onResult) {
    if (!token) { onResult(false); return; }
    fetchLiveWithToken(token, 'overview', 5000)
      .then(function () { onResult(true); })
      .catch(function () { onResult(false); });
  }

  function setAuthToken(token) {
    try {
      if (token) {
        localStorage.setItem(API_TOKEN_KEY, token);
        apiToken = token;
        authRequired = false;
      } else {
        localStorage.removeItem(API_TOKEN_KEY);
        apiToken = null;
        authRequired = false;
      }
    } catch (e) { /* ignore storage errors */ }
  }

  function signOut() {
    try { localStorage.removeItem(API_TOKEN_KEY); } catch (e) {}
    apiToken = null;
    authRequired = false;
    if (sseSource) { try { sseSource.close(); } catch (e) {} sseSource = null; }
    if (healthIntervalId) { clearInterval(healthIntervalId); healthIntervalId = null; }
    location.replace('index.html');
  }

  function renderAuthGate(backToLanding) {
    var backBtn = backToLanding
      ? '<a href="./index.html" class="btn btn-muted" style="margin-left:0.5rem;">Back to Landing Page</a>'
      : '';
    return '' +
    '<div id="' + AUTH_GATE_ID + '" class="auth-gate">' +
    '  <div class="auth-card">' +
    '    <h2>🔐 Admin Authentication Required</h2>' +
    '    <p class="auth-sub">Enter your API token to unlock live telemetry and admin views.</p>' +
    '    <form id="auth-signin-form">' +
    '      <div class="auth-field">' +
    '        <label for="auth-token-input">API Token</label>' +
    '        <input type="password" id="auth-token-input" placeholder="Paste your admin token…" required>' +
    '      </div>' +
    '      <div style="display:flex;gap:0.5rem;margin-top:0.25rem;">' +
    '        <button type="submit" id="auth-signin-btn" class="btn">Unlock Admin</button>' + backBtn +
    '      </div>' +
    '      <div id="auth-error" class="auth-error">Invalid token or API unreachable. Try again.</div>' +
    '      <p class="auth-hint">Tip: bootstrap with <code>index.html#token=YOUR_TOKEN</code></p>' +
    '    </form>' +
    '  </div>' +
    '</div>';
  }

  function showAuthGate(backToLanding) {
    if (document.getElementById(AUTH_GATE_ID)) return;
    document.body.insertAdjacentHTML('beforeend', renderAuthGate(backToLanding));
    var form = document.getElementById('auth-signin-form');
    var errorEl = document.getElementById('auth-error');
    var btn = document.getElementById('auth-signin-btn');
    var input = document.getElementById('auth-token-input');
    if (form) {
      form.onsubmit = function (e) {
        e.preventDefault();
        var token = input ? input.value.trim() : '';
        if (!token) return;
        btn.disabled = true;
        btn.textContent = 'Verifying…';
        if (errorEl) errorEl.style.display = 'none';
        verifyToken(token, function (ok) {
          btn.disabled = false;
          btn.textContent = 'Unlock Admin';
          if (ok) {
            setAuthToken(token);
            location.reload();
          } else {
            if (errorEl) errorEl.style.display = 'block';
          }
        });
      };
    }
  }

  function hideAuthGate() {
    var el = document.getElementById(AUTH_GATE_ID);
    if (el) el.remove();
  }

  /* ------------------------------------------------------------------ */
  /* Export to window                                                    */
  /* ------------------------------------------------------------------ */
  var api = {
    BASE: BASE,
    LIVE_API_BASE_URL: LIVE_API_BASE_URL,
    get liveBase() { return readLiveBase(); },
    fetchLive: fetchLive,
    fetchSnapshot: fetchSnapshot,
    fetchJson: fetchJson,
    setDataSource: setDataSource,
    initLiveStatus: initLiveStatus,
    isAuthenticated: isAuthenticated,
    getAuthToken: function () { return apiToken; },
    setAuthToken: setAuthToken,
    signOut: signOut,
    verifyToken: verifyToken,
    showAuthGate: showAuthGate,
    hideAuthGate: hideAuthGate,
    normalizeTrade: normalizeTrade,
    aggregateMethods: aggregateMethods,
    aggregateMonthly: aggregateMonthly,
    aggregateSymbols: aggregateSymbols,
    parseDurationHours: parseDurationHours,
    fmtMoney: fmtMoney,
    fmtNum: fmtNum,
    fmtPct: fmtPct,
    fmtDate: fmtDate,
    esc: esc,
    pnlClass: pnlClass,
    holdingAge: holdingAge,
    badgeForOutcome: badgeForOutcome,
    badgeForStatus: badgeForStatus,
    renderNavbar: renderNavbar,
    renderKpis: renderKpis,
    buildTable: buildTable,
    renderTable: renderTable,
    connectSSE: connectSSE,
    appendTerminalLine: appendTerminalLine,
    toggleLogs: toggleLogs,
    clearLogs: clearLogs,
    switchTab: switchTab,
    toggleReason: toggleReason,
    logsPaused: false
  };

  Object.keys(api).forEach(function (key) {
    try { window[key] = api[key]; } catch (e) { /* ignore */ }
  });

  // Global sign-out handler (button is rendered dynamically by renderNavbar).
  document.addEventListener('click', function (e) {
    if (e.target && e.target.id === 'btn-sign-out') {
      e.preventDefault();
      signOut();
    }
  }, true);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initLiveStatus);
  } else {
    initLiveStatus();
  }
})();

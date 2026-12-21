/* ==========================================================================
   ML Signal Validator — Application runtime (classic script, window.App)
   Cookie-based edge auth · BFF telemetry proxy · Cornix-grade UI helpers
   ========================================================================== */
(function () {
  'use strict';

  var API_BASE = '/api/telemetry';
  var AUTH_BASE = '/api/auth';
  var SNAPSHOT_BASE = './static/data';
  // Pro-only static JSON snapshots guarded at the edge by
  // functions/static/data/[[path]].js. Requests carry the signed Bearer token.
  var PRO_SNAPSHOTS = {
    'open_trades.json': 1, 'active_signals.json': 1, 'ml_analysis.json': 1,
    'funnel.json': 1, 'whitelist.json': 1,
  };

  var state = {
    user: null,
    token: null,
    role: null,
    subscription: null,
    hasVipAccess: false,
    tgId: null,
    authRequired: false,
    tickerTimer: null,
    healthTimer: null,
    live: false,
    visibilityBound: false,
  };

  /* ---------------------------------------------------------------- helpers */
  function esc(v) {
    if (v == null) return '';
    return String(v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function isNil(v) { return v === null || v === undefined || v === '' || (typeof v === 'number' && isNaN(v)); }
  function num(v) { var n = Number(v); return isNaN(n) ? null : n; }
  function fmtNum(v, dec) {
    if (isNil(v)) return '—';
    var n = Number(v); if (isNaN(n)) return '—';
    try {
      return n.toLocaleString('en-US', {
        minimumFractionDigits: dec == null ? 0 : dec,
        maximumFractionDigits: dec == null ? 2 : dec,
      });
    } catch (e) { return n.toFixed(dec == null ? 0 : dec); }
  }
  function fmtUSDC(v) {
    if (v == null || v === '') return '';
    var n = Number(v);
    if (!isFinite(n)) return '';
    if (n === 0) return '0.00 USDC';
    var a = Math.abs(n), s, parts, dec;
    if (a >= 100) {
      s = n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    } else if (a >= 1) {
      s = n.toFixed(4);
      parts = s.split('.');
      dec = parts[1].replace(/0+$/, '');
      if (dec.length < 2) dec = dec.padEnd(2, '0');
      parts[0] = Number(parts[0]).toLocaleString('en-US');
      s = parts[0] + '.' + dec;
    } else if (a >= 0.01) {
      s = n.toFixed(6);
      parts = s.split('.');
      dec = parts[1].replace(/0+$/, '');
      if (dec.length < 4) dec = dec.padEnd(4, '0');
      parts[0] = Number(parts[0]).toLocaleString('en-US');
      s = parts[0] + '.' + dec;
    } else {
      s = n.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
    }
    return s + ' USDC';
  }
  function fmtUSDCVol(v) {
    if (v == null || v === '') return '—';
    var n = Number(v);
    if (!isFinite(n)) return '—';
    if (n === 0) return '0.00 USDC';
    var a = Math.abs(n);
    if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B USDC';
    if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M USDC';
    if (a >= 1e3) return (n / 1e3).toFixed(2) + 'K USDC';
    return fmtUSDC(n);
  }
  // Backward-compat alias: all price/volume display now uses USDC (no $).
  var fmtPrice = fmtUSDC;
  // Plain numeric formatter (used for percents/ratios): no $, no USDC suffix.
  function fmtMoney(v, dec) { var n = num(v); return n == null ? '—' : n.toFixed(dec == null ? 2 : dec); }
  function fmtPct(v, dec) { var n = num(v); return n == null ? '—' : n.toFixed(dec == null ? 2 : dec) + '%'; }
  function fmtSigned(v, dec) { var n = num(v); if (n == null) return '—'; return (n > 0 ? '+' : '') + n.toFixed(dec == null ? 2 : dec); }
  function parseUtcDate(s) {
    if (isNil(s)) return null;
    var str = String(s).trim();
    if (!str) return null;
    var iso = str.replace(' ', 'T');
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) iso += 'T00:00:00';
    // Bot timestamps are naive UTC ("YYYY-MM-DD HH:MM:SS"). Without an
    // explicit zone JS parses them as local time and shifts the displayed hour.
    if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(iso)) iso += 'Z';
    var d = new Date(iso);
    return isNaN(d.getTime()) ? null : d;
  }
  function fmtDate(s) {
    if (isNil(s)) return '—';
    var d = parseUtcDate(s);
    if (!d) return String(s);
    return d.toLocaleString('en-US', { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  function relTime(s) {
    if (!s) return '—';
    var d = parseUtcDate(s);
    if (!d) return String(s);
    var diff = Math.round((Date.now() - d.getTime()) / 1000);
    if (diff < 0) diff = 0;
    if (diff < 60) return diff + 's ago';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    return Math.floor(diff / 86400) + 'd ago';
  }
  function pnlClass(v) { var n = num(v); if (n == null) return ''; return n >= 0 ? 'text-positive' : 'text-negative'; }
  function round(v, d) { var p = Math.pow(10, d || 0); return Math.round((Number(v) || 0) * p) / p; }
  function parseDurationHours(d) {
    if (d == null) return 0;
    if (typeof d === 'number') return d;
    var s = String(d).toLowerCase(), t = 0, m;
    m = s.match(/([\d.]+)\s*d/); if (m) t += parseFloat(m[1]) * 24;
    m = s.match(/([\d.]+)\s*h/); if (m) t += parseFloat(m[1]);
    m = s.match(/([\d.]+)\s*m/); if (m) t += parseFloat(m[1]) / 60;
    if (!t) { m = s.match(/^([\d.]+)$/); if (m) t = parseFloat(m[1]); }
    return t;
  }
  function baseSymbol(s) { return String(s || '').replace(/USDC$|USD$|-USD$/, '').replace(/-/g, ''); }

  var COLOR_POOL = ['#2563eb', '#7c3aed', '#0891b2', '#059669', '#d97706', '#db2777', '#4f46e5', '#0ea5e9'];
  function symColor(sym) {
    var h = 0; var s = String(sym || '');
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) & 0xffff;
    return COLOR_POOL[h % COLOR_POOL.length];
  }
  function symIcon(sym) { return '<span class="sym-ico" style="background:' + symColor(sym) + '">' + esc(baseSymbol(sym).slice(0, 3).toUpperCase()) + '</span>'; }

  /* --------------------------------------------------------------- badges */
  function badgeStatus(status) {
    var s = String(status || '').toUpperCase();
    if (s === 'OPEN') return '<span class="badge badge-pending">Open</span>';
    if (s === 'TP_HIT') return '<span class="badge badge-tp">TP Hit</span>';
    if (s === 'SL_HIT') return '<span class="badge badge-sl">SL Hit</span>';
    if (s === 'MANUAL_CANCEL') return '<span class="badge badge-loss">Manual Cancel</span>';
    if (s === 'IGNORED_FUTURES') return '<span class="badge badge-neutral">Ignored</span>';
    if (s === 'CLOSED') return '<span class="badge badge-win">Closed</span>';
    return s ? '<span class="badge badge-neutral">' + esc(status) + '</span>' : '<span class="badge badge-neutral">—</span>';
  }
  function badgeOutcome(o) {
    var s = String(o || '').toLowerCase();
    if (s === 'win') return '<span class="badge badge-win">Win</span>';
    if (s === 'loss') return '<span class="badge badge-loss">Loss</span>';
    if (s === 'open') return '<span class="badge badge-pending">Open</span>';
    if (!s) return '<span class="badge badge-neutral">—</span>';
    return '<span class="badge badge-neutral">' + esc(o) + '</span>';
  }

  /* ------------------------------------------------------------- exchange */
  function exchangeKind(ex) {
    var s = String(ex || '').toLowerCase();
    if (!s) return '';
    if (s.indexOf('binance') >= 0) return 'binance';
    if (s.indexOf('coinbase') >= 0) return 'coinbase';
    return 'other';
  }
  function exchangeLabel(ex) {
    var k = exchangeKind(ex);
    if (k === 'binance') return 'Binance Spot';
    if (k === 'coinbase') return 'Coinbase Advanced Spot';
    return ex == null || ex === '' ? '—' : String(ex);
  }
  function exchangeBadge(ex) {
    var k = exchangeKind(ex);
    var full = exchangeLabel(ex);
    if (k === 'binance') return '<span class="exch-badge exch-binance" title="' + esc(full) + '">◆ Binance</span>';
    if (k === 'coinbase') return '<span class="exch-badge exch-coinbase" title="' + esc(full) + '">◈ Coinbase</span>';
    if (!k) return '<span class="exch-badge">—</span>';
    return '<span class="exch-badge" title="' + esc(full) + '">' + esc(full) + '</span>';
  }

  /* --------------------------------------------------------------- theme */
  function getTheme() { try { return localStorage.getItem('msv_theme') || 'light'; } catch (e) { return 'light'; } }
  function applyTheme(t) {
    var mode = t === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', mode);
    var sw = document.getElementById('theme-switch');
    if (sw) sw.checked = mode === 'dark';
  }
  function setTheme(t) { try { localStorage.setItem('msv_theme', t === 'dark' ? 'dark' : 'light'); } catch (e) {} applyTheme(t); }
  function toggleTheme() { var n = getTheme() === 'dark' ? 'light' : 'dark'; setTheme(n); return n; }
  applyTheme(getTheme()); // apply ASAP to avoid flash

  /* --------------------------------------------------------------- prefs */
  // Live-alert preferences (auto-refresh timers + chime) are Pro/Admin only.
  // For Free/Viewer sessions we ignore localStorage AND any URL/query state,
  // and always return/force both flags to false.
  var PREFS_KEY = 'msv_prefs';
  function lockedPrefs() { return { autoRefresh: false, soundNotifications: false }; }
  function getPrefs() {
    // Entitlement is defined below (function declarations are hoisted).
    if (!canUseLiveAlerts()) return lockedPrefs();
    var d = { autoRefresh: true, soundNotifications: false };
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return d;
      var p = JSON.parse(raw);
      if (p && typeof p === 'object') {
        if (p.autoRefresh === false) d.autoRefresh = false;
        if (p.soundNotifications === true) d.soundNotifications = true;
      }
    } catch (e) { /* ignore */ }
    // Never let a tampered/stale storage entry enable alerts for a locked role.
    if (!canUseLiveAlerts()) return lockedPrefs();
    return d;
  }
  function setPref(key, value) {
    if (!canUseLiveAlerts()) {
      var locked = lockedPrefs();
      // Scrub any previously-persisted truthy flags so a reload cannot revive them.
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(locked)); } catch (e) { /* ignore */ }
      applyPrefs();
      return locked;
    }
    var p = getPrefs();
    if (key === 'autoRefresh' || key === 'soundNotifications') p[key] = !!value;
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch (e) { /* ignore */ }
    applyPrefs();
    return p;
  }
  function applyPrefs() {
    if (typeof document !== 'undefined' && document.getElementById('app-shell')) initTickers();
  }

  /* --------------------------------------------------------------- toasts */
  function toast(msg, type) {
    var wrap = document.querySelector('.toast-wrap');
    if (!wrap) { wrap = document.createElement('div'); wrap.className = 'toast-wrap'; document.body.appendChild(wrap); }
    var el = document.createElement('div');
    el.className = 'toast ' + (type || '');
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(function () { el.style.opacity = '0'; el.style.transform = 'translateY(8px)'; setTimeout(function () { el.remove(); }, 250); }, 3200);
  }

  /* --------------------------------------------------------------- auth */
  async function authReq(path, opts) {
    opts = opts || {};
    var res = await fetch(AUTH_BASE + path, {
      method: opts.method || 'GET',
      headers: Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'include',
      cache: 'no-store',
    });
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { ok: res.ok, status: res.status, data: data };
  }
  async function loadIdentity() {
    // 1) Signed session token (Pro flow) takes precedence.
    var token = loadStoredToken();
    if (token) {
      // A token payload is only a claim until the backend verifies its
      // signature and active subscription. Fail closed for Free/expired tokens.
      try {
        var sub = await fetchLive('auth/subscription', { timeout: 8000 });
        applyEntitlement(sub);
        return { role: state.role, tgId: state.tgId, source: 'token' };
      } catch (e) {
        if (!state.token) {
          state.user = null;
          state.role = null;
          state.subscription = null;
          state.hasVipAccess = false;
          return { role: null, source: 'none' };
        }
        // Verification unavailable: keep the session but lock all Pro features.
        state.role = 'free';
        state.subscription = 'free';
        state.hasVipAccess = false;
        if (state.user) state.user.role = 'free';
        return { role: 'free', tgId: state.tgId, source: 'token' };
      }
    }
    // 2) Fall back to existing Cloudflare BFF admin session (msv_session cookie).
    try {
      var r = await authReq('/me');
      if (r.ok && r.data && r.data.authenticated !== false) {
        state.user = r.data.user || r.data;
        applyEntitlement(state.user);
        return { role: state.role, source: 'cookie' };
      }
    } catch (e) { /* ignore */ }
    state.user = null;
    clearToken();
    state.subscription = null;
    state.hasVipAccess = false;
    return { role: null, source: 'none' };
  }
  async function login(email, password, remember) {
    var r = await authReq('/login', { method: 'POST', body: { email: email, password: password, remember_me: !!remember } });
    if (r.ok && r.data && r.data.user) { state.user = r.data.user; applyEntitlement(state.user); }
    return r;
  }
  async function register(email, password) {
    return authReq('/register', { method: 'POST', body: { email: email, password: password } });
  }
  async function resendVerification(email) {
    return authReq('/resend-verification', { method: 'POST', body: { email: email } });
  }
  async function logout() {
    clearToken();
    try { await authReq('/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
    state.user = null;
    state.subscription = null;
    state.hasVipAccess = false;
    stopLive();
  }
  function user() { return state.user; }

  /* --------------------------------------------------------------- token (signed session, Pro flow) */
  function TOKEN_KEY() { return 'msv_session_token'; }
  function decodeToken(token) {
    if (!token) return null;
    var parts = String(token).split('|');
    if (parts.length !== 4) return null;
    var userId = Number(parts[0]), exp = Number(parts[1]), role = parts[2];
    if (!isFinite(userId) || !isFinite(exp) || !role) return null;
    if (Date.now() > exp * 1000) return null; // expired client-side
    return { userId: userId, exp: exp, role: role };
  }
  function normalizeRole(v) { return String(v == null ? '' : v).trim().toLowerCase(); }
  // Verified entitlement: role comes from the D1 session (/api/auth/me) or the
  // server-signed token payload; subscription/hasVipAccess come from verified
  // auth/subscription + /me responses. Never from localStorage prefs or URL.
  function canUseLiveAlerts() {
    var role = normalizeRole(state.role || (state.user && state.user.role));
    var subscription = normalizeRole(state.subscription || (state.user && state.user.subscription));
    var hasVipAccess = state.hasVipAccess === true || !!(state.user && state.user.hasVipAccess === true);
    return role === 'admin' || role === 'pro' || subscription === 'pro' || hasVipAccess;
  }
  function isProOrAdmin() { return canUseLiveAlerts(); }
  function applyEntitlement(data) {
    if (!data || typeof data !== 'object') return;
    var role = data.role != null ? normalizeRole(data.role) : normalizeRole(state.role);
    var status = normalizeRole(data.status);
    var hasStatus = !!status;
    var active = status === 'active';
    var revoked = hasStatus && !active;
    var sub = data.subscription != null ? normalizeRole(data.subscription) : '';
    var vipFlag = data.hasVipAccess === true || data.has_vip_access === true || data.hasVipAccess === 'true';
    var isAdmin = role === 'admin' || data.is_admin === true;
    // /api/auth/subscription returns the token's role alongside an explicit
    // status; status "free"/"inactive" must revoke Pro even if role says pro.
    var privilegedRole = isAdmin || (role === 'pro' && !revoked);
    var activeSub = active || sub === 'pro';
    var hasVip = isAdmin || privilegedRole || activeSub || (vipFlag && !revoked);
    if (!hasVip && role === 'pro') role = 'free';
    if (!hasVip) {
      // Drop any persisted enabled flags so a reload cannot revive them.
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(lockedPrefs())); } catch (e) { /* ignore */ }
    }
    if (role) state.role = role;
    state.hasVipAccess = !!hasVip;
    state.subscription = hasVip ? 'pro' : 'free';
    if (state.user && typeof state.user === 'object') {
      if (role) state.user.role = role;
      state.user.subscription = state.subscription;
      state.user.hasVipAccess = state.hasVipAccess;
    }
  }
  function setRoleEntitlement(role) {
    role = role ? normalizeRole(role) : null;
    state.role = role;
    var privileged = role === 'pro' || role === 'admin';
    state.subscription = privileged ? 'pro' : (role ? 'free' : null);
    state.hasVipAccess = privileged;
  }
  function loadStoredToken() {
    var token = null;
    try { token = localStorage.getItem(TOKEN_KEY()); } catch (e) { return null; }
    if (!token) return null;
    var d = decodeToken(token);
    if (!d) { clearToken(); return null; }
    state.token = token;
    setRoleEntitlement(d.role);
    state.tgId = d.userId;
    return token;
  }
  function setToken(token) {
    try { localStorage.setItem(TOKEN_KEY(), token); } catch (e) {}
    var d = decodeToken(token);
    state.token = token;
    setRoleEntitlement(d ? d.role : null);
    state.tgId = d ? d.userId : null;
  }
  function clearToken() {
    try { localStorage.removeItem(TOKEN_KEY()); } catch (e) {}
    state.token = null;
    setRoleEntitlement(null);
    state.tgId = null;
  }
  // Backward-compatible alias: Pro/Admin/VIP entitlement gates live alerts.
  function isPro() { return canUseLiveAlerts(); }
  function authHeaders() {
    var h = {};
    if (state.token) h['Authorization'] = 'Bearer ' + state.token;
    return h;
  }

  /* --------------------------------------------------------------- live data */
  function fetchLive(path, opts) {
    opts = opts || {};
    if (state.authRequired) return Promise.reject(new Error('auth required'));
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, opts.timeout || 6000) : null;
    return fetch(API_BASE + '/' + String(path).replace(/^\/+/, ''), {
      headers: Object.assign({}, opts.headers || {}, authHeaders()),
      credentials: 'include',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined,
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      if (res.status === 401 || res.status === 403) {
        // Token expired / insufficient role: fall back to Free view silently.
        clearToken(); stopLive();
        throw new Error('auth ' + res.status);
      }
      if (!res.ok) throw new Error('api ' + res.status);
      return res.json();
    }).catch(function (e) { if (timer) clearTimeout(timer); throw e; });
  }

  var _snapCache = {}, _snapInflight = {};
  function fetchSnapshot(name, opts) {
    opts = opts || {};
    if (!opts.force && _snapCache[name]) return Promise.resolve(_snapCache[name]);
    if (_snapInflight[name]) return _snapInflight[name];
    var headers = {};
    if (PRO_SNAPSHOTS[name]) Object.assign(headers, authHeaders());
    var p = fetch(SNAPSHOT_BASE + '/' + name, {
      headers: headers,
      credentials: 'include',
      cache: opts.force ? 'reload' : 'no-cache',
    }).then(function (r) {
      if (r.status === 401 || r.status === 403) {
        if (PRO_SNAPSHOTS[name] && state.token) { clearToken(); stopLive(); }
        throw new Error('snapshot ' + r.status);
      }
      if (!r.ok) throw new Error('snapshot ' + r.status);
      return r.json();
    }).then(function (d) {
      _snapCache[name] = d;
      delete _snapInflight[name];
      return d;
    }).catch(function (e) {
      delete _snapInflight[name];
      throw e;
    });
    _snapInflight[name] = p;
    return p;
  }

  function scheduleIdle(fn, timeout) {
    if (typeof requestIdleCallback === 'function') {
      return requestIdleCallback(fn, { timeout: timeout || 1500 });
    }
    return setTimeout(fn, 120);
  }

  // Map logical dataset -> live BFF data with snapshot fallback.
  // Derived/heavy datasets use stale-while-revalidate: the compact static
  // snapshot paints instantly, then live API data refreshes while idle.
  var SWR_DATASETS = {
    'methods.json': 1, 'monthly.json': 1, 'symbols.json': 1,
    'trades_realized.json': 1, 'trades.json': 1,
  };
  function fetchMapped(name, onUpdate) {
    if (SWR_DATASETS[name]) {
      var livePromise = null;
      function startLive() {
        if (!livePromise) livePromise = liveFor(name);
        return livePromise;
      }
      return fetchSnapshot(name).then(function (snap) {
        scheduleIdle(function () {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          startLive().then(function (live) {
            if (typeof onUpdate === 'function') onUpdate(live, name);
          }).catch(function () { /* keep snapshot */ });
        });
        return snap;
      }).catch(function () {
        return startLive();
      });
    }
    return liveFor(name).catch(function () { return fetchSnapshot(name); });
  }

  var _prefetched = {};
  function prefetchUrl(href) {
    if (!href || _prefetched[href] || typeof document === 'undefined') return;
    _prefetched[href] = true;
    var l = document.createElement('link');
    l.rel = 'prefetch';
    l.as = 'document';
    l.href = href;
    document.head.appendChild(l);
  }
  function liveFor(name) {
    switch (name) {
      case 'overall.json':
      case 'overview': return fetchLive('overview').then(mapOverview);
      case 'methods.json': return liveTrades().then(aggregateMethods);
      case 'monthly.json': return liveTrades().then(aggregateMonthly);
      case 'symbols.json': return liveTrades().then(aggregateSymbols);
      case 'trades_realized.json': return liveTrades().then(function (rows) { return rows.filter(isReal); });
      case 'trades.json': return liveTrades();
      case 'open_trades.json': return fetchLive('signals/live').then(function (d) { return (d && d.open) || []; });
      case 'active_signals.json': return fetchLive('signals/live').then(function (d) { return (d && d.open) || []; });
      case 'funnel.json': return fetchLive('funnel');
      case 'health.json': return fetchLive('health');
      case 'signals_live': return fetchLive('signals/live');
      case 'logs_recent.json': return fetchLive('logs/recent?limit=300');
      default: return Promise.reject(new Error('no mapping ' + name));
    }
  }
  function mapOverview(o) {
    var r = (o && o.realized) || {};
    var total = Number(r.total || 0), avg = Number(r.avg_profit || 0);
    return {
      total: total, wins: Number(r.wins || 0), losses: Number(r.losses || 0),
      win_rate: Number(r.win_rate || 0), avg_profit: avg,
      total_profit: r.total_pnl != null ? Number(r.total_pnl) : round(avg * total, 2),
      open_positions: o.open_positions || 0,
      open_unrealized_pnl: o.open_unrealized_pnl != null ? o.open_unrealized_pnl : o.avg_unrealized_pnl,
      avg_unrealized_pnl: o.avg_unrealized_pnl != null ? o.avg_unrealized_pnl : o.open_unrealized_pnl,
      signals_per_cycle: o.signals_per_cycle,
      manual_cancel: o.manual_cancel || { count: 0, avg_pnl: null },
      tickers: o.tickers || {},
      raw: o,
    };
  }

  var _tradesCache = null, _tradesAt = 0;
  function liveTrades() {
    var now = Date.now();
    if (_tradesCache && now - _tradesAt < 10000) return Promise.resolve(_tradesCache);
    var PAGE = 1000;
    function page(offset) { return fetchLive('trades?limit=' + PAGE + '&offset=' + offset); }
    return page(0).then(function (first) {
      var raw = (first && first.rows) || [];
      var total = Number(first && first.total);
      if (!isFinite(total) || total <= raw.length || !raw.length) return raw;
      var offsets = [];
      for (var off = raw.length; off < total; off += PAGE) offsets.push(off);
      return Promise.all(offsets.map(page)).then(function (pages) {
        pages.forEach(function (p2) { raw = raw.concat((p2 && p2.rows) || []); });
        return raw;
      });
    }).then(function (raw) {
      var rows = raw.map(normalizeTrade);
      _tradesCache = rows; _tradesAt = Date.now(); return rows;
    });
  }
  function normalizeTrade(t) {
    var status = String(t.status || '').toUpperCase();
    var outcome = t.outcome || (status === 'TP_HIT' ? 'win' : status === 'SL_HIT' ? 'loss'
      : status === 'MANUAL_CANCEL' ? 'ignored_test' : status === 'IGNORED_FUTURES' ? 'ignored_futures'
      : status === 'OPEN' ? 'open' : '');
    return {
      id: t.id, date: t.date || t.created_at || '', symbol: t.symbol || t.base_symbol || '',
      exchange: t.exchange || '',
      opened_at: t.opened_at || t.date || t.created_at || '',
      closed_at: t.closed_at || t.date || t.created_at || '',
      base_symbol: t.base_symbol || baseSymbol(t.symbol || ''), method: t.method || '',
      status: status, outcome: String(outcome || '').toLowerCase(), direction: t.direction || 'Long',
      entry_price: t.entry_price, tp1_price: t.tp1_price != null ? t.tp1_price : t.tp_price,
      stop_loss_price: t.stop_loss_price, sl_price: t.sl_price, profit_pct: t.profit_pct,
      exit_price: t.exit_price, duration: t.duration || '', duration_hours: t.duration_hours,
      confidence: t.confidence, imbalance_pct: t.imbalance_pct,
      session: t.session, gate_score: t.gate_score, gate_score_max: t.gate_score_max,
      pre_pump: t.pre_pump, breakout: t.breakout,
      whale_methods_passed: t.whale_methods_passed, whale_methods_total: t.whale_methods_total,
      order_flow_imbalance_score: t.order_flow_imbalance_score, volume_24h: t.volume_24h,
      change_24h_pct: t.change_24h_pct, risk_level: t.risk_level, target_pct: t.target_pct,
      amount_pct: t.amount_pct, rr_ratio: t.rr_ratio, stage: t.stage, ai_status: t.ai_status,
      signal_message_id: t.signal_message_id, signal_utc: t.signal_utc,
      ai_reasoning: t.ai_reasoning, volume: t.volume != null ? t.volume : t.quote_volume,
      raw: t,
    };
  }
  function isWin(t) { var o = String(t.outcome || '').toLowerCase(); if (o === 'win') return true; if (o === 'loss') return false; return String(t.status || '').toUpperCase() === 'TP_HIT'; }
  function isReal(t) { var o = String(t.outcome || '').toLowerCase(); return o === 'win' || o === 'loss'; }

  function aggregateMethods(trades) {
    var map = {};
    trades.forEach(function (t) {
      if (!isReal(t)) return;
      var k = t.method || 'Whale';
      if (!map[k]) map[k] = { method: k, count: 0, wins: 0, total_profit: 0 };
      map[k].count++; if (isWin(t)) map[k].wins++;
      map[k].total_profit += Number(t.profit_pct) || 0;
    });
    return Object.keys(map).map(function (k) {
      var g = map[k];
      return { method: g.method, count: g.count, win_rate: g.count ? round((g.wins / g.count) * 100, 1) : 0,
        avg_profit: g.count ? round(g.total_profit / g.count, 2) : 0, total_profit: round(g.total_profit, 2) };
    }).sort(function (a, b) { return b.count - a.count; });
  }
  function aggregateMonthly(trades) {
    var map = {};
    trades.forEach(function (t) {
      if (!isReal(t)) return;
      var m = String(t.date || '').slice(0, 7) || '—';
      if (!map[m]) map[m] = { month: m, count: 0, wins: 0, total_profit: 0 };
      map[m].count++; if (isWin(t)) map[m].wins++;
      map[m].total_profit += Number(t.profit_pct) || 0;
    });
    return Object.keys(map).sort().reverse().map(function (k) {
      var g = map[k];
      return { month: g.month, count: g.count, win_rate: g.count ? round((g.wins / g.count) * 100, 1) : 0, total_profit: round(g.total_profit, 2) };
    });
  }
  function aggregateSymbols(trades) {
    var map = {};
    trades.forEach(function (t) {
      if (!isReal(t)) return;
      var s = t.base_symbol || baseSymbol(t.symbol);
      if (!map[s]) map[s] = { symbol: s, total: 0, wins: 0, losses: 0, total_profit: 0, last_trade: '' };
      var g = map[s]; g.total++; if (isWin(t)) g.wins++; else g.losses++;
      g.total_profit += Number(t.profit_pct) || 0;
      if (!g.last_trade || String(t.date) > g.last_trade) g.last_trade = t.date;
    });
    return Object.keys(map).map(function (k) {
      var g = map[k];
      return { symbol: g.symbol, total: g.total, wins: g.wins, losses: g.losses,
        win_rate: g.total ? round((g.wins / g.total) * 100, 1) : 0,
        avg_profit: g.total ? round(g.total_profit / g.total, 2) : 0, total_profit: round(g.total_profit, 2), last_trade: g.last_trade };
    }).sort(function (a, b) { return b.total - a.total; });
  }

  /* --------------------------------------------- live status (REST only) */
  // The topbar badge reflects REST freshness from /api/telemetry/overview.
  // No long-lived connections: poll only while the tab is visible.
  function setLive(v) {
    state.live = v;
    var el = document.getElementById('live-indicator');
    if (el) {
      el.className = 'live-badge ' + (v ? '' : 'connecting');
      el.innerHTML = '<span class="dot ' + (v ? 'dot-pulse' : '') + '"></span>' + (v ? 'LIVE' : 'OFFLINE');
    }
  }
  function refreshLiveStatus() {
    if (state.authRequired) return Promise.resolve(false);
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return Promise.resolve(state.live);
    }
    return fetchLive('overview', { timeout: 6000 }).then(function (o) {
      setLive(true);
      renderTickers((o && o.tickers) || {});
      return true;
    }).catch(function () {
      setLive(false);
      return false;
    });
  }
  function stopLive() {
    if (state.tickerTimer) { clearInterval(state.tickerTimer); state.tickerTimer = null; }
    if (state.notifTimer) { clearInterval(state.notifTimer); state.notifTimer = null; }
    if (state.healthTimer) { clearInterval(state.healthTimer); state.healthTimer = null; }
  }

  /* ------------------------------------------- notifications (open signals) */
  var notifState = { open: [], loaded: false, loading: false, error: null, prevKeys: null };

  function openSignalKey(r) {
    r = r || {};
    return [r.symbol || '', r.entry_price != null ? r.entry_price : '', r.date || r.added_at || r.opened_at || ''].join('|');
  }
  function playAlertSound() {
    // Hard gate: the chime must never fire for Free/Viewer sessions or when
    // the (Pro/Admin-only) sound preference is off.
    if (!isProOrAdmin() || !canUseLiveAlerts()) return;
    if (!getPrefs().soundNotifications) return;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!state.audioCtx) state.audioCtx = new AC();
      var ctx = state.audioCtx;
      if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.28);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(); osc.stop(ctx.currentTime + 0.3);
    } catch (e) { /* ignore */ }
  }
  function clearNotifState() {
    notifState.open = [];
    notifState.prevKeys = null;
    notifState.loaded = false;
    notifState.loading = false;
    notifState.error = null;
  }
  function handleOpenSignals(rows) {
    // Free/Viewer sessions must never receive open-signal alert state, badge
    // counts, or chime triggers — even if called directly from DevTools.
    if (!isProOrAdmin() || !canUseLiveAlerts()) {
      clearNotifState();
      renderNotifications();
      return;
    }
    rows = Array.isArray(rows) ? rows : [];
    var keys = rows.map(openSignalKey);
    var prev = notifState.prevKeys;
    if (prev && rows.length > prev.length) {
      var known = {};
      prev.forEach(function (k) { known[k] = 1; });
      var fresh = keys.filter(function (k) { return !known[k]; });
      var prefs = getPrefs();
      if (fresh.length && isProOrAdmin() && prefs.soundNotifications) playAlertSound();
    }
    notifState.prevKeys = keys;
    notifState.open = rows;
    notifState.loaded = true;
    notifState.error = null;
  }
  function renderNotifications() {
    var body = document.getElementById('bell-body');
    var sub = document.getElementById('bell-sub');
    var badge = document.getElementById('bell-badge');
    var foot = document.getElementById('bell-foot');
    if (!body) return;
    if (!isProOrAdmin() || !canUseLiveAlerts()) {
      // Locked session: never retain alert rows or expose a badge count.
      notifState.open = [];
      notifState.prevKeys = null;
      notifState.loaded = false;
      notifState.loading = false;
      notifState.error = null;
      if (badge) { badge.hidden = true; badge.textContent = ''; }
      if (sub) sub.textContent = 'Pro subscription required';
      body.innerHTML = '' +
        '<div class="notif-locked">' +
          '<div class="notif-lock-ico">🔒</div>' +
          '<h4>Open signal alerts require Pro</h4>' +
          '<p>Upgrade to track active open signals, entries, and live PnL in real time.</p>' +
          '<div class="notif-cta">' +
            '<a class="btn btn-sm btn-block" href="https://t.me/cryptosignaladminbot" target="_blank" rel="noopener noreferrer">Upgrade ($50/mo)</a>' +
            '<a class="btn btn-soft btn-sm btn-block" href="./code.html?next=open-trades.html">Enter Telegram Code</a>' +
          '</div>' +
        '</div>';
      if (foot) foot.innerHTML = '';
      return;
    }
    var rows = notifState.open || [];
    if (badge) {
      badge.hidden = rows.length === 0;
      badge.textContent = rows.length > 99 ? '99+' : String(rows.length);
    }
    if (sub) sub.textContent = rows.length ? (rows.length + ' active open signal' + (rows.length === 1 ? '' : 's')) : 'No active open signals';
    if (notifState.loading && !notifState.loaded) {
      body.innerHTML = '<div class="notif-empty"><div class="notif-empty-ico">◔</div><h4>Loading open signals…</h4></div>';
      if (foot) foot.innerHTML = '';
      return;
    }
    if (notifState.error) {
      body.innerHTML = '<div class="notif-empty"><div class="notif-empty-ico">!</div><h4>Could not load open signals</h4><p>' + esc(notifState.error) + '</p><button class="btn btn-ghost btn-sm" id="notif-retry" type="button">Retry</button></div>';
      var retry = document.getElementById('notif-retry');
      if (retry) retry.addEventListener('click', function (e) { e.stopPropagation(); refreshOpenSignals(true); });
      if (foot) foot.innerHTML = '';
      return;
    }
    if (!rows.length) {
      body.innerHTML = '<div class="notif-empty"><div class="notif-empty-ico">📡</div><h4>No active open signals</h4><p>New validated entries will appear here as soon as a position opens.</p></div>';
      if (foot) foot.innerHTML = '';
      return;
    }
    body.innerHTML = rows.map(function (r) {
      var sym = r.symbol || '—';
      var side = r.side || r.direction || r.gate || r.method || 'Open';
      var pnl = r.unrealized_pnl_pct != null ? r.unrealized_pnl_pct : r.profit_pct;
      var pnlHtml;
      if (pnl != null && pnl !== '' && isFinite(Number(pnl))) {
        var n = Number(pnl);
        pnlHtml = '<span class="notif-pnl ' + (n >= 0 ? 'text-positive' : 'text-negative') + '">' + fmtSigned(n, 2) + '%</span>';
      } else {
        pnlHtml = '<span class="notif-status">Open</span>';
      }
      return '' +
        '<a class="notif-item" href="./open-trades.html">' +
          symIcon(sym) +
          '<span class="notif-main">' +
            '<span class="notif-sym">' + esc(sym) + '</span>' +
            '<span class="notif-sub">' + esc(side) + ' · Entry ' + esc(fmtPrice(r.entry_price)) + '</span>' +
          '</span>' +
          '<span class="notif-right">' + pnlHtml + '<span class="notif-time">' + esc(relTime(r.date || r.opened_at)) + '</span></span>' +
        '</a>';
    }).join('');
    if (foot) foot.innerHTML = '<a class="notif-view-all" href="./open-trades.html">View all open positions →</a>';
  }
  function refreshOpenSignals(manual) {
    if (!isProOrAdmin() || !canUseLiveAlerts()) {
      clearNotifState();
      renderNotifications();
      return Promise.resolve();
    }
    if (notifState.loading && !manual) return Promise.resolve();
    notifState.loading = true;
    if (!notifState.loaded) renderNotifications();
    return fetchLive('signals/live', { timeout: 8000 }).then(function (d) {
      if (!isProOrAdmin() || !canUseLiveAlerts()) {
        clearNotifState();
        renderNotifications();
        return;
      }
      handleOpenSignals((d && d.open) || []);
      notifState.loading = false;
      renderNotifications();
    }).catch(function () {
      notifState.loading = false;
      if (!isProOrAdmin() || !canUseLiveAlerts()) {
        clearNotifState();
        renderNotifications();
        return;
      }
      notifState.error = 'The live signals endpoint is unavailable right now.';
      renderNotifications();
    });
  }

  /* --------------------------------------------------------------- table */
  // config: { columns:[{key,label,align,type,render}], rows, emptyTitle, emptyMsg, loading,
  //           defaultSort, defaultDir, pageSize, detailRender, isExpanded,
  //           toggleExpanded, rowKey, rowClass }
  // Rows are rendered progressively in pageSize chunks (IntersectionObserver
  // auto-loads the next chunk near the viewport, with a manual button fallback).
  // Expandable details are inserted/removed in place without rebuilding the table.
  function buildTable(mount, config) {
    if (!mount) return;
    if (typeof mount._tblCleanup === 'function') {
      try { mount._tblCleanup(); } catch (e) { /* ignore */ }
      mount._tblCleanup = null;
    }
    var columns = config.columns || [];
    var allRows = config.rows || [];
    if (config.loading) { mount.innerHTML = skeletonTable(columns.length); return; }
    if (!allRows.length) {
      mount.innerHTML = emptyState(config.emptyTitle || 'No data yet', config.emptyMsg || 'Nothing to show here for the current view.');
      return;
    }

    var pageSize = Math.max(10, config.pageSize || 60);
    var defaultSort = config.defaultSort || null;
    var sortState = mount._tblSort;
    if (!sortState || sortState._default !== defaultSort) {
      sortState = mount._tblSort = {
        key: defaultSort,
        dir: config.defaultDir || 'desc',
        _default: defaultSort,
      };
    }
    var sortKey = sortState.key, sortDir = sortState.dir;
    var rendered = 0, sorted = [], rowsByKey = {};
    var detailCount = columns.length;
    var table = null, tbody = null, moreWrap = null, statusEl = null, sentinelEl = null;
    var observer = null, loadingChunk = false;

    function sortRows(arr) {
      if (!sortKey) return arr.slice();
      var col = null;
      for (var ci = 0; ci < columns.length; ci++) {
        if (columns[ci].key === sortKey) { col = columns[ci]; break; }
      }
      var type = col ? col.type : 'str';
      return arr.slice().sort(function (a, b) {
        var av = a[sortKey], bv = b[sortKey];
        if (type === 'num') {
          av = num(av) == null ? -Infinity : num(av);
          bv = num(bv) == null ? -Infinity : num(bv);
          return sortDir === 'asc' ? av - bv : bv - av;
        }
        if (type === 'date') {
          var ad = parseUtcDate(av), bd = parseUtcDate(bv);
          av = ad ? ad.getTime() : 0;
          bv = bd ? bd.getTime() : 0;
          return sortDir === 'asc' ? av - bv : bv - av;
        }
        av = String(av || '').toLowerCase();
        bv = String(bv || '').toLowerCase();
        return sortDir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
      });
    }

    function keyFor(r, i) {
      return config.rowKey ? String(config.rowKey(r, i)) : (r.id != null ? String(r.id) : String(i));
    }
    function renderRowHtml(r, idx) {
      var key = keyFor(r, idx);
      rowsByKey[key] = r;
      var main = '<tr data-row-key="' + esc(key) + '"' + (config.rowClass ? ' class="' + esc(config.rowClass(r)) + '"' : '') + '>' + columns.map(function (c) {
        return '<td class="' + (c.align === 'right' ? 'text-right' : c.align === 'center' ? 'text-center' : '') + ' ' + (c.tnum ? 'tnum' : '') + '">' + c.render(r) + '</td>';
      }).join('') + '</tr>';
      if (config.detailRender && config.isExpanded && config.isExpanded(r)) {
        main += '<tr class="row-detail"><td colspan="' + detailCount + '">' + config.detailRender(r) + '</td></tr>';
      }
      return main;
    }
    function renderHead() {
      return columns.map(function (c) {
        var sortable = c.sortable !== false;
        var ind = sortable && c.key === sortKey ? (sortDir === 'asc' ? '↑' : '↓') : '';
        return '<th class="' + (c.align === 'right' ? 'text-right' : c.align === 'center' ? 'text-center' : '') + (sortable ? ' sortable' : '') + '"' +
          (sortable ? ' data-key="' + esc(c.key) + '"' : '') + '>' +
          esc(c.label) + (sortable ? '<span class="sort-ind">' + ind + '</span>' : '') + '</th>';
      }).join('');
    }
    function buildShell() {
      mount.innerHTML = '<div class="table-scroll"><table class="data"><thead><tr>' + renderHead() + '</tr></thead><tbody></tbody></table></div>' +
        '<div class="table-more" hidden><span class="tm-status"></span><button type="button" class="btn btn-ghost btn-sm tm-more">Show more</button><div class="tm-sentinel" aria-hidden="true"></div></div>';
      table = mount.querySelector('table.data');
      tbody = mount.querySelector('tbody');
      moreWrap = mount.querySelector('.table-more');
      statusEl = mount.querySelector('.tm-status');
      sentinelEl = mount.querySelector('.tm-sentinel');
      table.addEventListener('click', onTableClick);
      mount.querySelector('.tm-more').addEventListener('click', function () { appendChunk(); });
      if (typeof IntersectionObserver !== 'undefined' && sentinelEl) {
        observer = new IntersectionObserver(function (entries) {
          for (var i = 0; i < entries.length; i++) {
            if (entries[i].isIntersecting) { appendChunk(); break; }
          }
        }, { root: null, rootMargin: '400px 0px' });
        observer.observe(sentinelEl);
      }
    }
    function onTableClick(e) {
      var target = e.target;
      if (!target || !target.closest) return;
      var th = target.closest('th.sortable');
      if (th) {
        var k = th.getAttribute('data-key');
        if (k === sortKey) sortDir = sortDir === 'asc' ? 'desc' : 'asc';
        else { sortKey = k; sortDir = 'desc'; }
        mount._tblSort = { key: sortKey, dir: sortDir, _default: defaultSort };
        rebuild();
        return;
      }
      var btn = target.closest('.row-expand');
      if (!btn) return;
      var tr = btn.closest('tr');
      if (!tr || !config.detailRender) return;
      var key = btn.getAttribute('data-key') || tr.getAttribute('data-row-key');
      var row = rowsByKey[tr.getAttribute('data-row-key')];
      if (!row) return;
      var next = tr.nextElementSibling;
      var isOpen = !!(next && next.classList && next.classList.contains('row-detail'));
      var open = !isOpen;
      if (config.toggleExpanded) {
        var res = config.toggleExpanded(key, row, open);
        if (res === false) open = false;
        else if (res === true) open = true;
      }
      if (open && !isOpen) {
        tr.insertAdjacentHTML('afterend', '<tr class="row-detail"><td colspan="' + detailCount + '">' + config.detailRender(row) + '</td></tr>');
      } else if (!open && isOpen) {
        next.parentNode.removeChild(next);
      }
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.textContent = open ? '▾' : '▸';
      btn.title = open ? 'Hide details' : 'Show all data';
    }
    function appendChunk() {
      if (loadingChunk || rendered >= sorted.length) return;
      loadingChunk = true;
      var work = function () {
        var end = Math.min(sorted.length, rendered + pageSize);
        var html = '';
        for (var i = rendered; i < end; i++) html += renderRowHtml(sorted[i], i);
        if (html) tbody.insertAdjacentHTML('beforeend', html);
        rendered = end;
        loadingChunk = false;
        updateMore();
      };
      // Yield a frame so scrolling / typing stays smooth between chunks.
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(work);
      else work();
    }
    function updateMore() {
      if (!moreWrap) return;
      var left = sorted.length - rendered;
      if (sorted.length <= pageSize) { moreWrap.hidden = true; return; }
      moreWrap.hidden = false;
      var btn = moreWrap.querySelector('.tm-more');
      if (left <= 0) {
        btn.hidden = true;
        statusEl.textContent = 'All ' + fmtNum(sorted.length) + ' rows loaded';
        if (observer) { observer.disconnect(); observer = null; }
      } else {
        btn.hidden = false;
        btn.textContent = 'Show ' + fmtNum(Math.min(pageSize, left)) + ' more';
        statusEl.textContent = 'Showing ' + fmtNum(rendered) + ' of ' + fmtNum(sorted.length) + ' rows';
      }
    }
    function rebuild() {
      if (observer) { observer.disconnect(); observer = null; }
      sorted = sortRows(allRows);
      rowsByKey = {};
      rendered = 0;
      buildShell();
      var end = Math.min(sorted.length, pageSize);
      var html = '';
      for (var i = 0; i < end; i++) html += renderRowHtml(sorted[i], i);
      tbody.insertAdjacentHTML('beforeend', html);
      rendered = end;
      updateMore();
    }
    mount._tblCleanup = function () {
      if (observer) { observer.disconnect(); observer = null; }
      if (table) table.removeEventListener('click', onTableClick);
    };
    rebuild();
  }
  function skeletonTable(cols) {
    var head = '<tr>' + Array(cols).fill('<th>&nbsp;</th>').join('') + '</tr>';
    var body = Array(6).fill('<tr class="skeleton-row">' + Array(cols).fill('<td><div class="skeleton" style="width:' + (50 + Math.random() * 40) + '%"></div></td>').join('') + '</tr>').join('');
    return '<div class="table-scroll"><table class="data"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';
  }
  function emptyState(title, msg) {
    return '<div class="empty-state"><div class="es-ico">◔</div><h3>' + esc(title) + '</h3><p>' + esc(msg) + '</p></div>';
  }

  /* --------------------------------------------------------------- icons */
  var ICO = {
    overview: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="11" width="7" height="10" rx="1.5"/><rect x="3" y="15" width="7" height="6" rx="1.5"/></svg>',
    open: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 17l6-6 4 4 8-8"/><path d="M21 7v5h-5"/></svg>',
    trades: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h13l-3-3M20 17H7l3 3"/></svg>',
    perf: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 3v18h18"/><path d="M7 14l3-4 3 3 4-6"/></svg>',
    symbols: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><path d="M12 8v8M9.5 10.5h4M9.5 13.5h4" stroke-linecap="round"/></svg>',
    bell: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>',
    search: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>',
    chevron: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>',
    collapse: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m11 17-5-5 5-5M18 17l-5-5 5-5"/></svg>',
    sun: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    moon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
    settings: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1l2-1.5-2-3.5-2.3 1a7 7 0 0 0-1.7-1L14.5 3h-4l-.4 2.5a7 7 0 0 0-1.7 1l-2.3-1-2 3.5L6 11a7 7 0 0 0 0 2l-2 1.5 2 3.5 2.3-1a7 7 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7 7 0 0 0 1.7-1l2.3 1 2-3.5-2-1.5c.1-.3.1-.7.1-1z"/></svg>',
    logout: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg>',
    instagram: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none"/></svg>',
    youtube: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M23 12s0-3.5-.45-5.17a3 3 0 0 0-2.11-2.12C18.75 4.25 12 4.25 12 4.25s-6.75 0-8.44.46A3 3 0 0 0 1.45 6.83C1 8.5 1 12 1 12s0 3.5.45 5.17a3 3 0 0 0 2.11 2.12c1.69.46 8.44.46 8.44.46s6.75 0 8.44-.46a3 3 0 0 0 2.11-2.12C23 15.5 23 12 23 12zM9.75 15.5v-7l6 3.5-6 3.5z"/></svg>',
    tradingview: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 14l3-4 3 3 4-6"/></svg>',
    telegram: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21.94 4.6 18.7 19.9c-.24 1.07-.88 1.33-1.78.83l-4.9-3.62-2.37 2.28c-.26.26-.48.48-.99.48l.35-5.01 9.13-8.25c.4-.35-.09-.55-.61-.2L6.27 13.1l-4.84-1.51c-1.05-.33-1.07-1.05.22-1.55L20.2 3.1c.88-.33 1.65.2 1.37 1.5z"/></svg>',
    terms: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/></svg>',
    ml: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V5M4 19h16"/><path d="M7.5 14l3-4 2.5 2 3-5 3 4"/><circle cx="13" cy="12" r="0.8" fill="currentColor"/></svg>',
  };

  var NAV = [
    { key: 'overview', label: 'Overview', href: 'dashboard.html', icon: ICO.overview },
    { key: 'open', label: 'Open Positions', href: 'open-trades.html', icon: ICO.open },
    { key: 'trades', label: 'Trade History', href: 'trades.html', icon: ICO.trades },
    { key: 'perf', label: 'Performance', href: 'performance.html', icon: ICO.perf },
    { key: 'ml', label: 'ML Analysis', href: 'ml-analysis.html', icon: ICO.ml },
    { key: 'symbols', label: 'Symbols', href: 'symbols.html', icon: ICO.symbols },
  ];
  function navMeta(key) { for (var i = 0; i < NAV.length; i++) if (NAV[i].key === key) return NAV[i]; return NAV[0]; }

  /* --------------------------------------------------------------- shell */
  function displayName(u) {
    if (u && (u.display_name || u.email)) return u.display_name || u.email;
    return state.tgId ? 'Telegram VIP' : 'User';
  }
  function initials(u) {
    var s = (u && (u.display_name || u.email)) || (state.tgId ? 'Telegram' : 'U');
    return s.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase();
  }
  function uid(u) {
    if (u && (u.uid || u.id)) return String(u.uid || u.id).slice(0, 8).toUpperCase();
    if (state.tgId) return String(state.tgId);
    return '————';
  }

  function renderShell(activeKey) {
    var u = state.user || {};
    var effRole = state.role || u.role || 'free';
    var wsName = effRole === 'admin' ? 'Admin Interface' : (effRole === 'pro' ? 'Pro Workspace' : '');
    var sectionTitle = activeKey === 'settings' ? 'Settings' : navMeta(activeKey).label;
    var nav = NAV.map(function (n, idx) {
      var active = n.key === activeKey ? 'active' : '';
      var locked = !isPro() && (n.key === 'open' || n.key === 'ml');
      return '<button class="nav-item ' + active + '" data-nav-index="' + idx + '"><span class="nav-ico">' + n.icon + '</span><span class="nav-label">' + esc(n.label) + (locked ? ' 🔒' : '') + '</span></button>';
    }).join('');

    return '' +
    '<div class="app" id="app-shell">' +
      '<aside class="sidebar">' +
        '<div class="sidebar-head">' +
          '<div class="sidebar-brand"><img src="/images/logo.jpg" alt="Crypto Signals Channel logo" class="brand-logo" width="34" height="34"><div class="brand-text"><div class="brand-name">Signal Validator</div><div class="brand-tag">Trading Engine 1.0™</div></div></div>' +
        '</div>' +
        '<div class="ws-dropdown" title="Workspace">' +
          '<div class="ws-avatar">AI</div>' +
          '<div class="ws-meta"><div class="ws-title">Workspaces</div>' + (wsName ? '<div class="ws-name">' + esc(wsName) + '</div>' : '') + '</div>' +
          '<span class="chev">' + ICO.chevron + '</span>' +
        '</div>' +
        '<nav class="nav">' +
          '<div class="nav-section">Navigation</div>' + nav +
        '</nav>' +
        '<div class="sidebar-foot">' +
          '<div class="sidebar-foot-links">' +
            '<a class="sidebar-foot-link" id="nav-settings" href="./settings.html"><span>' + ICO.settings + '</span><span class="sidebar-foot-text">Settings</span></a>' +
            '<a class="sidebar-foot-link" href="/terms" target="_blank" rel="noopener noreferrer"><span>' + ICO.terms + '</span><span class="sidebar-foot-text">Terms &amp; Risk</span></a>' +
            '<button class="sidebar-foot-link" id="nav-logout"><span>' + ICO.logout + '</span><span class="sidebar-foot-text">Log out</span></button>' +
          '</div>' +
          '<div class="sidebar-social">' +
            '<a class="social-icon" href="https://instagram.com/cryptocurrency_signals_channel" target="_blank" rel="noopener noreferrer" aria-label="Instagram — Crypto Signals Channel" title="Instagram">' + ICO.instagram + '</a>' +
            '<a class="social-icon" href="https://youtube.com/@CryptoSignalsChannel" target="_blank" rel="noopener noreferrer" aria-label="YouTube — Crypto Signals Channel" title="YouTube">' + ICO.youtube + '</a>' +
            '<a class="social-icon" href="https://tradingview.com/u/CryptoSignalsChannel/" target="_blank" rel="noopener noreferrer" aria-label="TradingView — Crypto Signals Channel" title="TradingView">' + ICO.tradingview + '</a>' +
            '<a class="social-icon" href="https://t.me/BitcoinSignalsChannel" target="_blank" rel="noopener noreferrer" aria-label="Telegram — Bitcoin Signals Channel" title="Telegram">' + ICO.telegram + '</a>' +
          '</div>' +
          '<button class="sidebar-collapse-btn" id="sidebar-collapse">' + ICO.collapse + '<span class="sidebar-foot-text">Collapse</span></button>' +
        '</div>' +
      '</aside>' +
      '<div class="backdrop" id="backdrop"></div>' +
      '<div class="main-col">' +
        '<header class="app-header">' +
          '<div class="header-title">' +
            '<span class="h-title" id="section-title">' + esc(sectionTitle) + '</span>' +
            '<span class="h-badge badge badge-accent"><span class="dot"></span>Trading Engine 1.0™</span>' +
          '</div>' +
          '<div class="header-tickers" id="header-tickers"></div>' +
          '<div class="header-right">' +
            '<span class="live-badge connecting" id="live-indicator"><span class="dot"></span>CONNECTING</span>' +
            '<button class="icon-btn" id="bell-btn" title="Open signal alerts" aria-haspopup="true" aria-expanded="false">' + ICO.bell + '<span class="notif-badge" id="bell-badge" hidden></span></button>' +
            '<button class="avatar-btn" id="avatar-btn" aria-haspopup="true" aria-expanded="false">' +
              '<span class="avatar">' + esc(initials(u)) + '</span>' +
              '<span class="avatar-meta"><span class="avatar-name">' + esc(displayName(u).split('@')[0]) + '</span></span>' +
            '</button>' +
          '</div>' +
          '<div class="popover notif-popover" id="bell-popover" role="dialog" aria-label="Open signal alerts">' +
            '<div class="notif-head">' +
              '<div><div class="notif-title">Open Signals</div><div class="notif-sub" id="bell-sub">Live open positions</div></div>' +
              '<button class="notif-refresh" id="bell-refresh" type="button" title="Refresh open signals" aria-label="Refresh open signals">↻</button>' +
            '</div>' +
            '<div class="notif-body" id="bell-body"></div>' +
            '<div class="notif-foot" id="bell-foot"></div>' +
          '</div>' +
          '<div class="popover" id="profile-popover">' +
            '<div class="popover-head">' +
              '<span class="avatar">' + esc(initials(u)) + '</span>' +
              '<div><div class="po-name">' + esc(displayName(u)) + '</div><div class="po-mail">' + esc(u.email || (state.tgId ? 'Telegram ID ' + state.tgId : '')) + '</div></div>' +
            '</div>' +
            '<div class="popover-meta">' +
              '<div class="meta-chip"><div class="mc-label">UID</div><div class="mc-val">' + esc(uid(u)) + '</div></div>' +
              '<div class="meta-chip"><div class="mc-label">Role</div><div class="mc-val" style="text-transform:capitalize">' + esc(effRole) + '</div></div>' +
            '</div>' +
            '<div class="popover-list">' +
              '<button class="popover-item" id="theme-toggle-item"><span>' + ICO.moon + '</span><span class="pi-spacer">Dark Mode</span><label class="switch"><input type="checkbox" id="theme-switch"><span class="track"></span></label></button>' +
              '<button class="popover-item" id="pop-settings"><span>' + ICO.settings + '</span><span>Settings</span></button>' +
              '<button class="popover-item danger" id="pop-logout"><span>' + ICO.logout + '</span><span>Log out</span></button>' +
            '</div>' +
          '</div>' +
        '</header>' +
        '<main class="app-content" id="app-content"></main>' +
      '</div>' +
    '</div>';
  }

  function mountShell() {
    // Sidebar collapse (desktop) / open (mobile)
    var shell = document.getElementById('app-shell');
    var collapseBtn = document.getElementById('sidebar-collapse');
    if (collapseBtn) collapseBtn.addEventListener('click', function () {
      if (window.innerWidth <= 820) { closeMobileNav(); }
      else shell.classList.toggle('sidebar-collapsed');
    });
    // Mobile: avatar? use collapse btn as toggle too
    // Nav targets come from the static NAV allowlist, never from DOM text.
    document.querySelectorAll('.nav-item[data-nav-index]').forEach(function (b) {
      var navIndex = Number(b.getAttribute('data-nav-index'));
      if (!isFinite(navIndex) || Math.floor(navIndex) !== navIndex || navIndex < 0 || navIndex >= NAV.length) return;
      var target = './' + NAV[navIndex].href;
      b.addEventListener('click', function () { location.href = target; });
      b.addEventListener('mouseenter', function () { prefetchUrl(target); });
      b.addEventListener('focus', function () { prefetchUrl(target); });
    });
    // Mobile nav open via live badge? Provide tap on brand for small screens
    var brand = document.querySelector('.sidebar-brand');
    if (brand) brand.addEventListener('click', function () {
      if (window.innerWidth <= 820) shell.classList.toggle('sidebar-open');
    });
    var backdrop = document.getElementById('backdrop');
    if (backdrop) backdrop.addEventListener('click', closeMobileNav);

    // Profile popover
    var avatarBtn = document.getElementById('avatar-btn');
    var pop = document.getElementById('profile-popover');
    if (avatarBtn && pop) {
      avatarBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var open = pop.classList.toggle('open');
        avatarBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) {
          var bp = document.getElementById('bell-popover');
          if (bp) bp.classList.remove('open');
          var bb = document.getElementById('bell-btn');
          if (bb) bb.setAttribute('aria-expanded', 'false');
        }
      });
      document.addEventListener('click', function (e) {
        if (pop.classList.contains('open') && !pop.contains(e.target) && !avatarBtn.contains(e.target)) {
          pop.classList.remove('open');
          avatarBtn.setAttribute('aria-expanded', 'false');
        }
      });
    }
    // Theme switch
    var sw = document.getElementById('theme-switch');
    if (sw) {
      sw.checked = getTheme() === 'dark';
      sw.addEventListener('change', function () { setTheme(sw.checked ? 'dark' : 'light'); });
    }
    var themeItem = document.getElementById('theme-toggle-item');
    // clicking the row toggles switch (except on the switch itself)
    if (themeItem && sw) themeItem.addEventListener('click', function (e) { if (e.target !== sw) { sw.checked = !sw.checked; setTheme(sw.checked ? 'dark' : 'light'); } });

    // Logout buttons
    ['nav-logout', 'pop-logout'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('click', doLogout);
    });
    ['nav-settings', 'pop-settings'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('click', function () { location.href = './settings.html'; });
    });
    var bell = document.getElementById('bell-btn');
    var bellPop = document.getElementById('bell-popover');
    if (bell && bellPop) {
      bell.addEventListener('click', function (e) {
        e.stopPropagation();
        var open = bellPop.classList.toggle('open');
        bell.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) {
          if (pop) { pop.classList.remove('open'); if (avatarBtn) avatarBtn.setAttribute('aria-expanded', 'false'); }
          renderNotifications();
          if (canUseLiveAlerts()) refreshOpenSignals(true);
        }
      });
      bellPop.addEventListener('click', function (e) { e.stopPropagation(); });
      var bellRefresh = document.getElementById('bell-refresh');
      if (bellRefresh) bellRefresh.addEventListener('click', function (e) {
        e.stopPropagation();
        if (canUseLiveAlerts()) refreshOpenSignals(true); else renderNotifications();
      });
      document.addEventListener('click', function (e) {
        if (bellPop.classList.contains('open') && !bellPop.contains(e.target) && e.target !== bell && !bell.contains(e.target)) {
          bellPop.classList.remove('open');
          bell.setAttribute('aria-expanded', 'false');
        }
      });
    }
    renderNotifications();

    initTickers();
  }
  function closeMobileNav() { var s = document.getElementById('app-shell'); if (s) s.classList.remove('sidebar-open'); var b = document.getElementById('backdrop'); if (b) b.classList.remove('open'); }

  function doLogout() { logout().then(function () { location.replace('./index.html'); }); }

  /* --------------------------------------------------------------- tickers */
  function renderTickers(t) {
    t = t || {};
    var el = document.getElementById('header-tickers');
    if (!el) return;
    el.innerHTML = ['BTC-USDC', 'ETH-USDC'].map(function (sym) {
      var d = t[sym] || {};
      var price = isNil(d.price) ? '—' : fmtPrice(d.price);
      var chg = isNil(d.change_pct) ? '—' : fmtSigned(d.change_pct, 2) + '%';
      var cls = isNil(d.change_pct) ? '' : (d.change_pct >= 0 ? 'pos' : 'neg');
      return '<div class="ticker"><span class="t-sym">' + sym.replace('-', '/') + '</span><span class="t-price">' + price + '</span><span class="t-chg ' + cls + '">' + chg + '</span></div>';
    }).join('');
  }
  function initTickers() {
    renderTickers({});
    if (state.tickerTimer) { clearInterval(state.tickerTimer); state.tickerTimer = null; }
    if (state.notifTimer) { clearInterval(state.notifTimer); state.notifTimer = null; }
    var liveAlerts = canUseLiveAlerts();
    refreshLiveStatus();
    if (liveAlerts) {
      refreshOpenSignals();
    } else {
      clearNotifState();
      renderNotifications();
    }
    // 30-second auto-refresh / open-signal polling is strictly Pro/Admin.
    // Free/Viewer sessions never start either timer (getPrefs() is forced off).
    if (liveAlerts && getPrefs().autoRefresh) {
      state.tickerTimer = setInterval(function () {
        if (!canUseLiveAlerts() || !getPrefs().autoRefresh) { stopLive(); return; }
        refreshLiveStatus();
      }, 30000);
      state.notifTimer = setInterval(function () {
        if (!canUseLiveAlerts() || !getPrefs().autoRefresh) { stopLive(); return; }
        refreshOpenSignals();
      }, 30000);
    }
    if (!state.visibilityBound) {
      state.visibilityBound = true;
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible' && canUseLiveAlerts() && getPrefs().autoRefresh) {
          refreshLiveStatus();
          refreshOpenSignals();
        }
      });
    }
  }

  function proLock() {
    return '' +
    '<div class="pro-lock">' +
      '<div class="pro-lock-card">' +
        '<div class="pro-lock-ico">🔒</div>' +
        '<h3>Pro Subscription Required</h3>' +
        '<p>Live signals, open positions, ML analysis, and funnel reports are unlocked with an active VIP subscription.</p>' +
        '<div class="pro-lock-actions">' +
          '<a class="btn btn-lg btn-block" href="https://t.me/cryptosignaladminbot" target="_blank" rel="noopener noreferrer">Upgrade ($50/mo)</a>' +
          '<button class="btn btn-soft btn-lg btn-block" id="pro-code-btn">Already VIP? Sign in with Telegram Code</button>' +
        '</div>' +
        '<p class="pro-lock-hint">To get a code, message <b>@cryptosignaladminbot</b> on Telegram with <code>/web</code>, then enter the 6-digit code here.</p>' +
      '</div>' +
    '</div>';
  }
  function showProLock(container) {
    if (!container) return;
    container.innerHTML = proLock();
    var btn = container.querySelector('#pro-code-btn');
    if (btn) btn.addEventListener('click', function () {
      var next = location.pathname.split('/').pop() || 'dashboard.html';
      location.replace('./code.html?next=' + encodeURIComponent(next));
    });
  }

  /* --------------------------------------------------------------- boot */
  async function boot(activeKey, renderContent) {
    var ident = await loadIdentity();
    // Strict auth gate: without a session (Admin cookie or valid Pro Bearer
    // token) redirect anonymous visitors straight to the login page.
    if (ident.source === 'none') {
      var next = location.pathname.split('/').pop() || 'dashboard.html';
      location.replace('./login.html?next=' + encodeURIComponent(next));
      return;
    }
    document.body.innerHTML = renderShell(activeKey);
    mountShell();
    var content = document.getElementById('app-content');
    try {
      // Pro-gated sections: lock for Free/viewer users (API enforces this too).
      if ((activeKey === 'open' || activeKey === 'ml') && !isPro()) {
        showProLock(content);
        return;
      }
      await renderContent(content, ident);
    }
    catch (e) { content.innerHTML = emptyState('Could not load data', 'The telemetry API is unavailable right now. Please retry shortly.'); }
  }

  /* --------------------------------------------------------------- export */
  var App = {
    // auth
    checkSession: loadIdentity, loadIdentity: loadIdentity, login: login, register: register, resendVerification: resendVerification,
    logout: logout, user: user, doLogout: doLogout,
    setToken: setToken, clearToken: clearToken, loadStoredToken: loadStoredToken,
    isPro: isPro, isProOrAdmin: isProOrAdmin, canUseLiveAlerts: canUseLiveAlerts,
    applyEntitlement: applyEntitlement,
    proLock: proLock, showProLock: showProLock,
    // data
    fetchLive: fetchLive, fetchMapped: fetchMapped, fetchSnapshot: fetchSnapshot,
    liveTrades: liveTrades, refreshLiveStatus: refreshLiveStatus, stopLive: stopLive,
    prefetchUrl: prefetchUrl, scheduleIdle: scheduleIdle,
    // format
    esc: esc, fmtNum: fmtNum, fmtMoney: fmtMoney, fmtUSDC: fmtUSDC, fmtUSDCVol: fmtUSDCVol, fmtPct: fmtPct, fmtSigned: fmtSigned, fmtPrice: fmtPrice,
    fmtDate: fmtDate, parseUtcDate: parseUtcDate, relTime: relTime, pnlClass: pnlClass, round: round, parseDurationHours: parseDurationHours,
    baseSymbol: baseSymbol, symIcon: symIcon, symColor: symColor,
    // badges
    badgeStatus: badgeStatus, badgeOutcome: badgeOutcome,
    exchangeKind: exchangeKind, exchangeLabel: exchangeLabel, exchangeBadge: exchangeBadge,
    // data transforms
    normalizeTrade: normalizeTrade, aggregateMethods: aggregateMethods, aggregateMonthly: aggregateMonthly,
    aggregateSymbols: aggregateSymbols,
    // ui
    buildTable: buildTable, emptyState: emptyState, skeletonTable: skeletonTable, toast: toast,
    theme: { get: getTheme, set: setTheme, toggle: toggleTheme },
    prefs: { get: getPrefs, set: setPref, locked: function () { return !canUseLiveAlerts(); } },
    refreshOpenSignals: refreshOpenSignals,
    handleOpenSignals: handleOpenSignals,
    renderNotifications: renderNotifications,
    icons: ICO, nav: NAV,
    // boot
    boot: boot,
    state: state,
  };
  window.App = App;

  // Legacy aliases so older inline snippets keep working.
  window.esc = esc; window.fmtDate = fmtDate; window.fmtMoney = fmtMoney; window.fmtNum = fmtNum;
  window.fmtPct = fmtPct; window.pnlClass = pnlClass; window.badgeForStatus = badgeStatus;
  window.badgeForOutcome = badgeOutcome;
})();

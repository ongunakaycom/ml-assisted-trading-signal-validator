const BASE = 'static/data';
const LIVE_API_BASE_URL = localStorage.getItem('LIVE_API_BASE_URL') || document.querySelector('meta[name="live-api-base"]')?.content || 'https://coinbase-bot.fly.dev';

async function fetchLive(path) {
  const url = new URLSearchParams(window.location.search).get('api') || LIVE_API_BASE_URL;
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), 2500);

  try {
    const res = await fetch(`${url}/api/${path}`, { signal: controller.signal });
    clearTimeout(id);
    if (!res.ok) throw new Error(`Live API ${res.status}`);
    return await res.json();
  } catch (e) {
    clearTimeout(id);
    console.warn(`Fallback to static data for ${path}: ${e.message}`);
    const res = await fetch(`${BASE}/${path.split('?')[0].replace(/\//g, '_')}.json?t=${Date.now()}`);
    return await res.json();
  }
}

function fmtMoney(n, dec = 2) {
  if (n == null || n === undefined) return '–';
  return Number(n).toFixed(dec);
}

function fmtPct(n, dec = 1) {
  if (n == null || n === undefined) return '–';
  return Number(n).toFixed(dec) + '%';
}

function esc(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function badgeForOutcome(outcome) {
  if (!outcome) return '<span class="badge badge-ignored">–</span>';
  const o = String(outcome).toLowerCase();
  if (o === 'win') return '<span class="badge badge-win">Win</span>';
  if (o === 'loss') return '<span class="badge badge-loss">Loss</span>';
  return `<span class="badge badge-ignored">${esc(outcome)}</span>`;
}

function badgeForStatus(status) {
  if (!status) return '<span class="badge badge-ignored">–</span>';
  const s = String(status).toUpperCase();
  if (s === 'OPEN') return '<span class="badge badge-pending">Open</span>';
  if (s === 'TP_HIT') return '<span class="badge badge-tp">TP Hit</span>';
  if (s === 'SL_HIT') return '<span class="badge badge-sl">SL Hit</span>';
  if (s === 'CLOSED') return '<span class="badge badge-win">Closed</span>';
  return `<span class="badge badge-ignored">${esc(status)}</span>`;
}

function renderNavbar(activePage) {
  const pages = [
    { href: 'index.html', label: 'Dashboard' },
    { href: 'trades.html', label: 'Trades' },
    { href: 'open-trades.html', label: 'Open Trades' },
    { href: 'signals.html', label: 'Signals' },
    { href: 'performance.html', label: 'Performance' },
    { href: 'symbols.html', label: 'Symbols' },
    { href: 'blacklist.html', label: 'Blacklist' },
    { href: 'shadow.html', label: 'Shadow Trades' },
  ];
  const links = pages.map(p => {
    const active = activePage === p.href ? 'active' : '';
    return `<a href="${p.href}" class="${active}">${esc(p.label)}</a>`;
  }).join('');
  return `<nav class="navbar"><div class="container"><div class="navbar-inner"><div class="brand"><div class="brand-box">MSV</div><div class="brand-name">ML Signal Validator</div></div><div class="nav-links">${links}</div></div></div></nav>`;
}

function renderKpis(kpis) {
  return kpis.map(k => `
    <div class="kpi-card">
      <div class="kpi-label">${esc(k.label)}</div>
      <div class="kpi-value ${k.color || ''}">${esc(k.value)}</div>
      <div class="kpi-sub">${esc(k.sub || '')}</div>
    </div>
  `).join('');
}

function buildTable({ columns, rows, rowRenderer, emptyMsg = 'No records found.' }) {
  if (!rows || rows.length === 0) {
    return `<div class="empty">${esc(emptyMsg)}</div>`;
  }
  const thead = columns.map(c => `<th>${esc(c.label)}</th>`).join('');
  const tbody = rows.map(r => `<tr>${rowRenderer(r)}</tr>`).join('');
  return `<table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>`;
}

let logsPaused = false;
function toggleLogs() { logsPaused = !logsPaused; }

function connectSSE(onEvent) {
  const url = new URLSearchParams(window.location.search).get('api') || LIVE_API_BASE_URL;
  const es = new EventSource(`${url}/api/stream`);
  es.onmessage = (e) => {
    const data = JSON.parse(e.data);
    onEvent(e.type, data);
  };
  return es;
}

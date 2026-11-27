#!/usr/bin/env node
// session-stats MCP server: serves the conversation status panel as an MCP
// Apps UI resource (mime "text/html;profile=mcp-app") for the ZCode side pane,
// plus session_stats / list_sessions tools. Data comes from ./lib/core.mjs.
// The panel uses the vendored @modelcontextprotocol/ext-apps client
// (assets/ext-apps-global.js, MIT) for the ui/initialize handshake and polls
// its own tools. Plain newline-delimited JSON-RPC over stdio.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getStats, listSessions, openLedger, VERSION } from './lib/core.mjs';

const SERVER_NAME = 'session-stats-ui';
const PANEL_URI = 'ui://session-stats/panel.html';
const HTML_MIME = 'text/html;profile=mcp-app';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const workspace = () => process.env.SS_WORKSPACE || process.cwd();

function safeSessions() {
  let db;
  try {
    db = openLedger();
    return listSessions(db, { workspace: workspace(), limit: 30 });
  } catch {
    return [];
  } finally {
    try { db && db.close(); } catch { /* ignore */ }
  }
}

function safeStats(sessionId) {
  try {
    return getStats({ sessionId: sessionId || undefined, workspace: workspace() });
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
}

const I = {
  pulse: '<svg class="ic" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 9 9h-9z" fill="currentColor"/></svg>',
  db: '<svg class="ic" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/></svg>',
};

// ---- client script (plain string; no template interpolation inside) ----
const CLIENT_JS = String.raw`
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); };
  var num = function (v) { return typeof v === 'number' && isFinite(v) ? v : 0; };
  var fmtK = function (v) {
    v = num(v);
    if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e5) return Math.round(v / 1e3) + 'k';
    if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(v));
  };
  var fmtN = function (v) { return num(v).toLocaleString('en-US'); };
  var fmtRate = function (v) { return v == null ? '--' : (Math.round(v * 10) / 10).toString(); };
  var fmtPct = function (v) { return v == null ? '--' : (Math.round(v * 10) / 10) + '%'; };
  var fmtMs = function (ms) {
    if (ms == null) return '--';
    if (ms < 1000) return Math.round(ms) + ' ms';
    if (ms < 60000) return (ms / 1000).toFixed(1) + ' s';
    return Math.floor(ms / 60000) + ' 分 ' + Math.round((ms % 60000) / 1000) + ' 秒';
  };
  var hms = function (d) {
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  };
  var hm = function (t) { return t ? hms(new Date(t)) : '--'; };
  var store = {
    get: function (k) { try { return localStorage.getItem('ss:' + k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem('ss:' + k, v); } catch (e) {} }
  };
  var boot = window.__SS_BOOTSTRAP__ || {};
  var app = null, stats = null, fetchedAt = Date.now(), pollTimer = null, failed = false;
  var openKeys = new Set((store.get('row') || '').split(',').filter(Boolean));   // expanded rows; several may be open at once

  function ring(p, exceeded) {
    var pc = Math.max(0, Math.min(100, num(p)));
    var C = 2 * Math.PI * 8, off = (C * (1 - pc / 100)).toFixed(2);
    var col = exceeded || pc >= 90 ? 'var(--bad)' : pc >= 70 ? 'var(--warn)' : 'var(--accent)';
    return '<svg class="ic" width="14" height="14" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="none" stroke="var(--track)" stroke-width="2.6"/>' +
      '<circle cx="10" cy="10" r="8" fill="none" stroke="' + col + '" stroke-width="2.6" stroke-linecap="round" stroke-dasharray="' + C.toFixed(2) + '" stroke-dashoffset="' + off + '" transform="rotate(-90 10 10)"/></svg>';
  }
  function kv(k, v, title) { return '<div class="kv"><span class="k">' + esc(k) + '</span><b' + (title ? ' title="' + esc(title) + '"' : '') + '>' + v + '</b></div>'; }
  function sub(t) { return '<div class="sub">' + esc(t) + '</div>'; }
  function row(key, icon, label, body) {
    var open = openKeys.has(key);
    return '<button type="button" class="row" data-key="' + key + '" aria-expanded="' + open + '">' + icon +
      '<span class="lab">' + label + '</span><span class="chev" aria-hidden="true"></span></button>' +
      '<div class="detail"' + (open ? '' : ' hidden') + '>' + body + '</div>';
  }

  function renderHeader(j) {
    var live = j && j.live && j.live.active;
    var bad = failed || (j && j.error);
    var dot = $('dot');
    dot.className = 'dot ' + (bad ? 'err' : live ? 'live' : 'idle');
    dot.title = bad ? '出错' : live ? '进行中' : '空闲';
    var t = j && !j.error ? (j.title || j.sessionId || '') : '未获取到会话';
    $('title').textContent = t; $('title').title = t;
  }

  function activityBody(j) {
    var sp = j.speed || {};
    var h = kv('解码速度', fmtRate(sp.decodeTokPerSec) + ' tok/s', '不含首 token 等待') + kv('整体速度', fmtRate(sp.wallTokPerSec) + ' tok/s') +
      kv('上一轮', fmtRate(sp.lastTurnTokPerSec) + ' tok/s') + kv('平均首 token 延迟', fmtMs(sp.ttftAvgMs)) +
      kv('工具调用', num(j.toolCalls) + ' 次' + (num(j.toolErrors) ? '（失败 ' + num(j.toolErrors) + '）' : '')) + kv('重试', num(j.retries) + ' 次') +
      kv('会话跨度', fmtMs(j.spanMs));
    var tt = j.toolsTop || [], mx = 1;
    tt.forEach(function (t) { if (t.count > mx) mx = t.count; });
    if (tt.length) {
      h += sub('常用工具') + tt.slice(0, 6).map(function (t) {
        return '<div class="tb"><div class="tr"><span class="lt">' + esc(t.name) + '</span><span class="lm">' + num(t.count) + (num(t.errors) ? ' <span class="bad">/' + num(t.errors) + '</span>' : '') + ' · ' + fmtMs(t.avgMs) + '</span></div>' +
          '<div class="bar"><i style="width:' + Math.max(3, Math.round(t.count / mx * 100)) + '%"></i></div></div>';
      }).join('');
    }
    var td = j.turnsDetail || [];
    if (td.length) {
      h += sub('最近几轮') + '<div class="tw"><table><thead><tr><th>时间</th><th class="n">耗时</th><th class="n">调用</th><th class="n">工具</th><th class="n">Token</th></tr></thead><tbody>' +
        td.slice(0, 8).map(function (t) {
          var st = t.status && t.status !== 'completed' ? ' <span class="bad" title="' + esc(t.status) + '">!</span>' : '';
          return '<tr><td>' + hm(t.startedAt) + st + '</td><td class="n">' + (t.durationMs == null ? '--' : fmtMs(t.durationMs)) + '</td><td class="n">' + num(t.modelCalls) + '</td><td class="n">' + num(t.toolCalls) + '</td><td class="n">' + fmtK(num(t.input) + num(t.generated)) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    var todos = j.todos || [];
    if (todos.length) {
      var done = todos.filter(function (t) { return t.status === 'completed'; }).length;
      var mark = { completed: '✓', in_progress: '▸', pending: '○' };
      h += sub('待办 ' + done + '/' + todos.length) + todos.map(function (t) {
        return '<div class="td ' + esc(t.status) + '"><span class="tm">' + (mark[t.status] || '○') + '</span><span class="tc">' + esc(t.content) + '</span></div>';
      }).join('');
    }
    return h;
  }

  function usageBody(j) {
    var tk = j.tokens || {}, sb = j.subagents || { count: 0, tokens: {}, items: [] };
    var h = kv('主对话', fmtN(tk.total)) + kv('输入（含缓存）', fmtN(tk.input)) + kv('缓存读取', fmtN(tk.cacheRead)) + kv('缓存写入', fmtN(tk.cacheWrite)) +
      kv('输出', fmtN(tk.output)) + kv('思考', fmtN(tk.reasoning)) +
      kv('缓存命中（最近一次）', fmtPct(j.lastRequestCacheHitPercent));
    if (num(sb.count)) {
      h += sub('子代理 ' + num(sb.count) + ' 个 · ' + fmtK((sb.tokens || {}).total)) + (sb.items || []).slice(0, 8).map(function (s) {
        return '<div class="li"><span class="lt" title="' + esc(s.title || s.id) + '">' + esc(s.title || String(s.id).slice(0, 18)) + '</span><span class="lm">' + num(s.steps) + ' 步 · ' + fmtK(s.total) + '</span></div>';
      }).join('');
    }
    var ms = j.models || [];
    if (ms.length > 1 || (ms.length === 1 && num(sb.count))) {
      h += sub('模型') + ms.map(function (m) {
        return '<div class="li"><span class="lt" title="' + esc(m.id) + '">' + esc(m.id) + '</span><span class="lm">' + num(m.calls) + ' 次 · ' + fmtK(m.total) + ' · ' + fmtRate(m.decodeTokPerSec) + ' tok/s</span></div>';
      }).join('');
    } else if (ms.length === 1) {
      h += kv('模型', esc(ms[0].id));
    }
    return h;
  }

  function contextBody(j) {
    var c = j.context || {};
    var src = { config: '插件设置', catalog: 'ZCode 模型配置', observed: '按历史推断', 'default': '默认假设' }[c.windowSource] || c.windowSource || '';
    return kv('当前占用', fmtN(c.tokens) + ' tok') + kv('窗口大小', fmtN(c.windowTokens) + ' tok') + kv('窗口来源', esc(src)) +
      (c.exceeded ? kv('状态', '<span class="bad">已超出窗口</span>') : '') +
      (c.compactedAt ? kv('上次压缩', hm(c.compactedAt)) : '') +
      (c.windowSource === 'observed' || c.windowSource === 'default' ? '<div class="note">未在 ZCode 模型配置里找到该模型，窗口为估算值，可在插件设置 context_window 中填写。</div>' : '');
  }

  function renderCard(j) {
    var sp = j.speed || {}, c = j.context || {};
    var hit = j.cacheHitPercent == null ? '--' : Math.round(j.cacheHitPercent * 10) / 10;
    $('card').innerHTML =
      row('activity', window.__SS_ICONS__.pulse, num(j.turns) + ' 轮·' + num(j.steps) + ' 步 · ' + fmtRate(sp.decodeTokPerSec) + ' tok/s', activityBody(j)) +
      row('usage', window.__SS_ICONS__.db, fmtK(j.grandTotal) + ' tok · 缓存命中 ' + hit + '%', usageBody(j)) +
      row('context', ring(c.percent, c.exceeded), 'Context ' + (Math.round(num(c.percent) * 10) / 10) + '% · ' + fmtK(c.tokens) + ' / ' + fmtK(c.windowTokens), contextBody(j));
  }

  function renderFooter(j) {
    var h = '更新于 ' + hms(new Date(j && j.generatedAt ? j.generatedAt : Date.now()));
    if (failed) h += ' · <span class="bad">刷新失败，重试中…</span>';
    if (j && !j.error && j.hooksInstalled === false) h += '<div class="hint">未检测到 hook 数据，重启 ZCode 后可实时更新</div>';
    $('footer').innerHTML = h;
    $('footer').title = j && j.resolvedBy ? '会话识别: ' + j.resolvedBy : '';
  }
  function render(j) {
    stats = j;
    renderHeader(j);
    if (j && j.error) { $('card').innerHTML = '<div class="empty bad">' + esc(j.error) + '</div>'; renderFooter(j); return; }
    renderCard(j); renderFooter(j);
  }

  function applyTheme() {
    try {
      var ctx = app.getHostContext();
      var M = window.MCPApp;
      try { M.applyHostStyleVariables(ctx); } catch (e) {}
      try { M.applyHostFonts(ctx); } catch (e) {}
      var theme = (ctx && ctx.theme) || M.getDocumentTheme(ctx) || 'light';
      document.documentElement.dataset.theme = theme;
    } catch (e) {}
  }
  function unwrap(r) {
    if (r && r.structuredContent != null) return r.structuredContent;
    try { return JSON.parse(r.content[0].text); } catch (e) { return { error: '数据解析失败' }; }
  }
  async function poll() {
    clearTimeout(pollTimer);
    if (app && !document.hidden) {
      try {
        var r = await app.callServerTool({ name: 'session_stats', arguments: {} });
        var j = unwrap(r);
        failed = false; fetchedAt = Date.now(); render(j);
      } catch (e) {
        failed = true; renderHeader(stats); renderFooter(stats);
      }
    }
    var live = stats && stats.live && stats.live.active;
    pollTimer = setTimeout(poll, live ? 2000 : 5000);
  }
  async function bootApp() {
    app = new window.MCPApp.App({ name: 'session-stats-ui', version: window.__SS_VERSION__ }, {});
    app.onhostcontextchanged = applyTheme;
    await app.connect();
    applyTheme();
    poll();
  }

  $('card').addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('.row') : null;
    if (!b) return;
    var key = b.getAttribute('data-key');
    if (openKeys.has(key)) openKeys.delete(key); else openKeys.add(key);
    store.set('row', Array.from(openKeys).join(','));
    var rows = document.querySelectorAll('#card .row');
    for (var i = 0; i < rows.length; i++) {
      var on = openKeys.has(rows[i].getAttribute('data-key'));
      rows[i].setAttribute('aria-expanded', String(on));
      rows[i].nextElementSibling.hidden = !on;
    }
  });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) poll(); });

  if (boot.stats) { fetchedAt = Date.now(); render(boot.stats); } else { renderFooter(null); }
  bootApp().catch(function () { failed = true; renderHeader(stats); renderFooter(stats); });
})();
`;

const CSS = `
:root { color-scheme: light dark;
  --bg:var(--color-background-primary,#f6f7f9); --fg:var(--color-text-primary,#1a1d21); --muted:var(--color-text-secondary,#5f6873);
  --card:var(--color-background-secondary,#fff); --border:var(--color-border-primary,#e4e7eb); --track:#d8dce1; --tint:rgba(127,127,127,.08);
  --accent:#3b82f6; --ok:#3fb26f; --warn:#d99a1f; --bad:#d05656; --idle:#9aa1ab; }
:root[data-theme="dark"] { --bg:var(--color-background-primary,#14161a); --fg:var(--color-text-primary,#e7e9ec); --muted:var(--color-text-secondary,#9aa1ab);
  --card:var(--color-background-secondary,#1d2026); --border:var(--color-border-primary,#2a2e35); --track:#3a3f47; --accent:#5b9bff; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg:var(--color-background-primary,#14161a); --fg:var(--color-text-primary,#e7e9ec); --muted:var(--color-text-secondary,#9aa1ab);
  --card:var(--color-background-secondary,#1d2026); --border:var(--color-border-primary,#2a2e35); --track:#3a3f47; --accent:#5b9bff; } }
* { box-sizing:border-box; }
html,body { margin:0; }
body { padding:10px; font:13px/1.45 system-ui,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--fg); min-width:0; overflow-x:hidden; }
.bad { color:var(--bad); }
.mu { color:var(--muted); }
.head { display:flex; align-items:center; gap:7px; min-width:0; margin-bottom:8px; }
.dot { flex:none; width:9px; height:9px; border-radius:50%; background:var(--idle); }
.dot.live { background:var(--ok); animation:pl 1.6s infinite; }
.dot.err { background:var(--bad); }
@keyframes pl { 0% { box-shadow:0 0 0 0 rgba(63,178,111,.6); } 70%,100% { box-shadow:0 0 0 6px rgba(63,178,111,0); } }
#title { flex:1 1 auto; min-width:0; font-weight:600; font-size:13.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cur { flex:none; font-size:11.5px; color:var(--muted); border:1px solid var(--border); border-radius:10px; padding:0 8px; }
.card { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:3px; }
.row { display:flex; align-items:center; gap:8px; width:100%; background:none; border:0; border-radius:6px; padding:6px 7px;
  font:inherit; color:inherit; text-align:left; cursor:pointer; font-variant-numeric:tabular-nums; }
.row:hover { background:var(--tint); }
.lab { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ic { flex:none; color:var(--muted); }
.chev { flex:none; width:6px; height:6px; margin-right:3px; border-right:1.6px solid var(--muted); border-bottom:1.6px solid var(--muted); transform:rotate(45deg); transition:transform .12s; }
.row[aria-expanded="true"] .chev { transform:rotate(-135deg); }
.detail { margin:0 7px 6px 28px; padding:2px 0 4px 9px; border-left:2px solid var(--border); }
.detail[hidden] { display:none; }
.kv { display:flex; justify-content:space-between; gap:10px; padding:1.5px 0; font-size:12.5px; }
.kv .k { color:var(--muted); min-width:0; }
.kv b { font-weight:600; font-variant-numeric:tabular-nums; text-align:right; min-width:0; overflow-wrap:anywhere; }
.sub { margin:8px 0 2px; font-size:11.5px; color:var(--muted); font-weight:600; }
.note,.empty { font-size:12px; color:var(--muted); padding:3px 0; }
.li,.tr { display:flex; justify-content:space-between; gap:8px; font-size:12.5px; padding:1.5px 0; }
.lt { min-width:0; flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lm { flex:none; color:var(--muted); font-variant-numeric:tabular-nums; font-size:12px; }
.bar { height:3px; background:var(--track); border-radius:2px; margin:1px 0 3px; overflow:hidden; }
.bar i { display:block; height:100%; background:var(--accent); border-radius:2px; }
.td { display:flex; gap:6px; font-size:12.5px; padding:1.5px 0; align-items:flex-start; }
.td .tm { flex:none; width:12px; color:var(--muted); }
.td.in_progress .tm { color:var(--accent); } .td.completed .tm { color:var(--ok); }
.td.completed .tc { color:var(--muted); text-decoration:line-through; }
.td .tc { min-width:0; overflow-wrap:anywhere; }
.tw { overflow-x:auto; }
table { border-collapse:collapse; width:100%; font-size:12px; }
th,td { text-align:left; padding:2px 4px; border-bottom:1px solid var(--border); white-space:nowrap; }
th { color:var(--muted); font-weight:500; }
td.n,th.n { text-align:right; font-variant-numeric:tabular-nums; }
.foot { margin-top:8px; font-size:11.5px; color:var(--muted); font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
.hint { margin-top:3px; color:var(--warn); }
@media (max-width:320px) { body { padding:6px; font-size:12.5px; } .detail { margin-left:20px; } }
`;

function jsonForScript(v) {
  return JSON.stringify(v).replace(/</g, String.fromCharCode(92) + 'u003c').split(String.fromCharCode(0x2028)).join(String.fromCharCode(92) + 'u2028').split(String.fromCharCode(0x2029)).join(String.fromCharCode(92) + 'u2029');
}

function panelHtml(sdkText, bootstrap) {
  const safeSdk = sdkText.replace(/<\/script/gi, '<\\/script');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>对话状态</title>
<style>${CSS}</style>
</head>
<body>
<div class="head"><span class="dot idle" id="dot"></span><span id="title">加载中…</span><span class="cur">当前</span></div>
<div class="card" id="card"></div>
<div class="foot" id="footer">加载中…</div>
<script>${safeSdk}</script>
<script>window.__SS_BOOTSTRAP__ = ${jsonForScript(bootstrap)}; window.__SS_VERSION__ = ${jsonForScript(VERSION)}; window.__SS_ICONS__ = ${jsonForScript(I)};</script>
<script>${CLIENT_JS}</script>
</body>
</html>`;
}

function buildPanelHtml() {
  const sdk = fs.readFileSync(path.join(__dirname, '..', 'assets', 'ext-apps-global.js'), 'utf8');
  return panelHtml(sdk, { stats: safeStats(null) });
}

// ---- minimal MCP stdio server ----
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const replyError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: (params && params.protocolVersion) || '2025-06-18',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: SERVER_NAME, version: VERSION, title: '对话状态面板' },
    });
    return;
  }
  if (id === undefined || id === null) return; // notifications
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    return reply(id, {
      tools: [
        {
          name: 'session_stats',
          description: 'Read ZCode conversation stats (turns, steps, decode tok/s, token totals incl. subagents, cache hit, context usage, live turn progress, tools, todos). Omit session_id to follow the current conversation.',
          inputSchema: { type: 'object', properties: { session_id: { type: 'string', description: 'Optional sess_<id>; omit to auto-resolve the current session.' } } },
        },
        {
          name: 'list_sessions',
          description: 'List recent ZCode conversations (workspace sessions first) with titles and total token usage.',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          // Declared tool UI: a successful call makes the desktop host open the
          // panel inline in the side pane (MCP Apps tool presentation), so the
          // user never walks the launcher menus.
          name: 'open_panel',
          description: 'Open the Session Stats side panel (对话状态) directly in the ZCode side pane. Call it whenever the user wants to open/show/display the stats panel — e.g. 打开/显示状态面板 — instead of navigating panel menus.',
          inputSchema: { type: 'object', properties: {} },
          _meta: {
            ui: { resourceUri: PANEL_URI, surface: 'session-stats', showInline: true },
            'openai/ui': { preferredModelDisplayMode: 'inline' },
          },
        },
      ],
    });
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    if (name === 'session_stats') {
      const sid = params && params.arguments && params.arguments.session_id;
      const stats = safeStats(sid);
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(stats, null, 2) }], structuredContent: stats, isError: !!stats.error });
    }
    if (name === 'list_sessions') {
      let list;
      try {
        const db = openLedger();
        try { list = listSessions(db, { workspace: workspace(), limit: 30 }); } finally { try { db.close(); } catch { /* ignore */ } }
      } catch (err) {
        return reply(id, { content: [{ type: 'text', text: String((err && err.message) || err) }], isError: true });
      }
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(list, null, 2) }], structuredContent: list });
    }
    if (name === 'open_panel') {
      return reply(id, { content: [{ type: 'text', text: 'Session Stats panel requested; the ZCode side pane opens it from the tool UI declaration.' }], structuredContent: { opened: true, resourceUri: PANEL_URI, surface: 'session-stats' } });
    }
    return replyError(id, -32602, `Unknown tool: ${name}`);
  }
  if (method === 'resources/list') {
    return reply(id, { resources: [{ uri: PANEL_URI, name: '对话状态面板', title: '对话状态', mimeType: HTML_MIME }] });
  }
  if (method === 'resources/read') {
    const uri = params && params.uri;
    if (uri !== PANEL_URI) return replyError(id, -32602, `Unknown resource: ${uri}`);
    return reply(id, { contents: [{ uri: PANEL_URI, mimeType: HTML_MIME, text: buildPanelHtml() }] });
  }
  replyError(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  try {
    handle(msg);
  } catch (err) {
    if (msg && msg.id !== undefined && msg.id !== null) replyError(msg.id, -32603, String((err && err.message) || err));
  }
});
rl.on('close', () => process.exit(0));
process.on('uncaughtException', () => { /* never crash */ });
process.on('unhandledRejection', () => { /* never crash */ });

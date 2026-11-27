// session-stats core: reads ZCode's SQLite ledger (read-only) plus the live
// hook files and folds them into a display-ready Stats object.
// Zero dependencies; requires Node >= 22.5 (node:sqlite).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { catalogContextWindow } from './model-window.mjs';

export const VERSION = '1.0.4';

const STALE_MS = 30 * 60 * 1000;
const WINDOW_STEPS = [128000, 200000, 256000, 400000, 512000, 1000000, 2000000];
const DEFAULT_WINDOW = 200000;

export function zcodeHome() {
  return process.env.ZCODE_HOME || path.join(os.homedir(), '.zcode');
}

export function resolveDataDir() {
  if (process.env.SS_DATA_DIR) return process.env.SS_DATA_DIR;
  const base = path.join(zcodeHome(), 'cli', 'plugins', 'data');
  try {
    const hit = fs.readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('session-stats@'))
      .map((e) => e.name).sort();
    if (hit.length) return path.join(base, hit[0]);
  } catch { /* no data dir */ }
  return null;
}

export function openLedger(dbPath) {
  const p = dbPath || path.join(zcodeHome(), 'cli', 'db', 'db.sqlite');
  if (!fs.existsSync(p)) throw new Error(`找不到 ZCode 账本: ${p}`);
  let db;
  try {
    db = new DatabaseSync(p, { readOnly: true });
  } catch (err) {
    throw new Error(`无法打开账本 ${p}: ${err.message}`);
  }
  try { db.exec('PRAGMA busy_timeout = 3000'); } catch { /* best effort */ }
  return db;
}

export function normalizeDir(p) {
  if (!p) return '';
  let s = String(p);
  if (!/^[a-zA-Z]:[\\/]/.test(s) && !s.startsWith('/') && !s.startsWith('\\')) s = path.resolve(s);
  s = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase();
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

// ---- helpers ---------------------------------------------------------------

const tableCache = new WeakMap();
function hasTable(db, name) {
  let m = tableCache.get(db);
  if (!m) {
    m = new Set();
    try {
      for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) m.add(r.name);
    } catch { /* ignore */ }
    tableCache.set(db, m);
  }
  return m.has(name);
}

const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const round = (v, d) => { const f = 10 ** d; return Math.round(v * f) / f; };

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isTopLevelId(id) {
  return typeof id === 'string' && !id.startsWith('sess_subagent_') && !id.startsWith('sess_dwf-');
}

function liveDir(dataDir) { return dataDir ? path.join(dataDir, 'live') : null; }

function sessionExists(db, id) {
  try { return !!db.prepare('SELECT 1 FROM session WHERE id = ?').get(id); } catch { return false; }
}

function isTopLevelInDb(db, id) {
  try {
    const r = db.prepare('SELECT parent_id FROM session WHERE id = ?').get(id);
    return !!r && r.parent_id == null;
  } catch { return false; }
}

function listLiveFiles(dataDir) {
  const dir = liveDir(dataDir);
  const out = [];
  if (!dir) return out;
  let names;
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const f of names) {
    if (!f.endsWith('.json') || f === '_active.json') continue;
    const j = readJson(path.join(dir, f));
    if (j && j.sessionId) out.push(j);
  }
  return out;
}

// ---- session resolution ----------------------------------------------------

export function resolveCurrentSession(db, { workspace, dataDir } = {}) {
  if (dataDir === undefined) dataDir = resolveDataDir();
  const ws = workspace ? normalizeDir(workspace) : null;
  const dir = liveDir(dataDir);
  const active = dir ? readJson(path.join(dir, '_active.json')) : null;

  if (ws && active && active.byWorkspace) {
    const hit = active.byWorkspace[ws];
    if (hit && isTopLevelId(hit.sessionId) && isTopLevelInDb(db, hit.sessionId)) {
      return { sessionId: hit.sessionId, source: 'hook-workspace' };
    }
  }

  if (ws) {
    const cands = listLiveFiles(dataDir)
      .filter((j) => isTopLevelId(j.sessionId) && (!j.agentType || j.agentType === 'zcode-agent') && normalizeDir(j.cwd) === ws)
      .filter((j) => !sessionExists(db, j.sessionId) || isTopLevelInDb(db, j.sessionId))
      .sort((a, b) => n(b.lastEventAt) - n(a.lastEventAt));
    if (cands[0]) return { sessionId: cands[0].sessionId, source: 'hook-workspace' };
  }

  let rows = null;
  try {
    rows = db.prepare(`
      SELECT s.id, s.directory FROM session s
      WHERE s.parent_id IS NULL AND s.time_deleted IS NULL AND s.time_archived IS NULL
        AND s.id NOT LIKE 'sess_subagent_%' AND s.id NOT LIKE 'sess_dwf-%'
        AND EXISTS (SELECT 1 FROM model_usage m WHERE m.session_id = s.id)
      ORDER BY s.time_updated DESC`).all();
  } catch { rows = null; }

  if (ws && rows) {
    const r = rows.find((x) => normalizeDir(x.directory) === ws);
    if (r) return { sessionId: r.id, source: 'db-workspace' };
  }

  if (active && active.last && isTopLevelId(active.last.sessionId) && isTopLevelInDb(db, active.last.sessionId)) {
    return { sessionId: active.last.sessionId, source: 'hook-last' };
  }

  if (rows && rows[0]) return { sessionId: rows[0].id, source: 'db-latest' };
  return null;
}

export function listSessions(db, { workspace, limit = 30 } = {}) {
  const ws = workspace ? normalizeDir(workspace) : null;
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT s.id, s.title, s.directory, s.time_updated AS updatedAt,
             COALESCE(t.total, 0) AS total
      FROM session s
      LEFT JOIN (SELECT session_id, SUM(computed_total_tokens) AS total FROM model_usage
                 WHERE status='completed' AND query_source != 'session_title' GROUP BY session_id) t
        ON t.session_id = s.id
      WHERE s.parent_id IS NULL AND s.time_deleted IS NULL AND s.time_archived IS NULL
        AND s.id NOT LIKE 'sess_subagent_%' AND s.id NOT LIKE 'sess_dwf-%'
      ORDER BY s.time_updated DESC`).all();
  } catch { return []; }
  return rows.map((r) => ({
    id: r.id, title: r.title ?? null, directory: r.directory, updatedAt: n(r.updatedAt),
    total: n(r.total), inWorkspace: !!ws && normalizeDir(r.directory) === ws,
  })).slice(0, limit);
}

// ---- stats -----------------------------------------------------------------

const AGG_COLS = `
  COUNT(*) AS steps, COUNT(DISTINCT turn_id) AS turns,
  COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output,
  COALESCE(SUM(reasoning_tokens),0) AS reasoning,
  COALESCE(SUM(cache_creation_input_tokens),0) AS cacheWrite,
  COALESCE(SUM(cache_read_input_tokens),0) AS cacheRead,
  COALESCE(SUM(computed_total_tokens),0) AS total,
  COALESCE(SUM(duration_ms),0) AS durMs,
  COALESCE(SUM(tool_call_count),0) AS toolCalls, COALESCE(SUM(retry_count),0) AS retries,
  COALESCE(SUM(CASE WHEN time_to_first_token_ms > 0 AND duration_ms > time_to_first_token_ms
                    THEN output_tokens + reasoning_tokens END),0) AS decTok,
  COALESCE(SUM(CASE WHEN time_to_first_token_ms > 0 AND duration_ms > time_to_first_token_ms
                    THEN duration_ms - time_to_first_token_ms END),0) AS decMs,
  AVG(CASE WHEN time_to_first_token_ms > 0 THEN time_to_first_token_ms END) AS ttftAvg,
  MIN(started_at) AS firstAt, MAX(completed_at) AS lastAt`;

const BASE_WHERE = "status = 'completed' AND query_source != 'session_title'";

function rate(tok, ms) { return ms > 0 && tok > 0 ? round(tok / (ms / 1000), 1) : null; }

function resolveWindow(db, latestModel, windowTokens, latestProvider) {
  const cfg = Number(windowTokens) > 0 ? Number(windowTokens)
    : [process.env.SS_CONTEXT_WINDOW, process.env.ZCODE_CONTEXT_WINDOW]
        .map((v) => parseInt(v, 10)).find((v) => v > 0);
  if (cfg) return { windowTokens: cfg, windowSource: 'config' };
  // The window ZCode itself uses: its cached model-rule catalog.
  try {
    const hit = catalogContextWindow(zcodeHome(), latestProvider, latestModel);
    if (hit) return { windowTokens: hit.windowTokens, windowSource: 'catalog' };
  } catch { /* fall through */ }
  if (latestModel) {
    try {
      const r = db.prepare(`SELECT MAX(input_tokens + output_tokens + reasoning_tokens) AS mx
        FROM model_usage WHERE model_id = ? AND status='completed'`).get(latestModel);
      const mx = n(r && r.mx);
      if (mx > 0) {
        const step = WINDOW_STEPS.find((s) => s >= mx);
        return { windowTokens: step || mx, windowSource: 'observed' };
      }
    } catch { /* fall through */ }
  }
  return { windowTokens: DEFAULT_WINDOW, windowSource: 'default' };
}

function collectDescendants(db, rootId) {
  const children = new Map();
  const add = (p, c) => {
    if (!p || !c || p === c) return;
    if (!children.has(p)) children.set(p, new Set());
    children.get(p).add(c);
  };
  try {
    for (const r of db.prepare('SELECT id, parent_id FROM session WHERE parent_id IS NOT NULL').all()) add(r.parent_id, r.id);
  } catch { /* ignore */ }
  if (hasTable(db, 'session_task_link')) {
    try {
      for (const r of db.prepare('SELECT parent_session_id, child_session_id FROM session_task_link').all()) add(r.parent_session_id, r.child_session_id);
    } catch { /* ignore */ }
  }
  const seen = new Set([rootId]);
  const out = [];
  let frontier = [rootId];
  for (let depth = 0; depth < 5 && frontier.length; depth++) {
    const next = [];
    for (const p of frontier) {
      for (const c of children.get(p) || []) {
        if (seen.has(c)) continue;
        seen.add(c); out.push(c); next.push(c);
      }
    }
    frontier = next;
  }
  return out;
}

function kindOf(id) {
  if (id.startsWith('sess_subagent_')) return 'subagent';
  if (id.startsWith('sess_dwf-')) return 'workflow';
  return 'fork';
}

function liveSection(live, now) {
  if (!live) return null;
  const t = live.turn || null;
  const lastEventAt = n(live.lastEventAt);
  const stale = lastEventAt > 0 ? now - lastEventAt > STALE_MS : true;
  const active = !!(t && t.active) && !stale;
  const startedAt = t ? n(t.startedAt) : 0;
  const elapsed = !t || !startedAt ? 0
    : active ? Math.max(0, now - startedAt)
    : Math.max(0, (n(t.endedAt) || lastEventAt || now) - startedAt);
  return {
    active,
    turnStartedAt: startedAt,
    turnElapsedMs: elapsed,
    toolCalls: t ? n(t.toolCalls) : 0,
    toolErrors: t ? n(t.toolErrors) : 0,
    currentTools: active && t && Array.isArray(t.currentTools)
      ? t.currentTools.map((c) => ({ name: c.name, elapsedMs: Math.max(0, now - n(c.startedAt)) })) : [],
    lastEvent: live.lastEvent || '',
    lastEventAt,
    stale,
  };
}

export function computeStats(db, sessionId, { dataDir, windowTokens } = {}) {
  try {
    if (dataDir === undefined) dataDir = resolveDataDir();
    if (!hasTable(db, 'model_usage') || !hasTable(db, 'session')) {
      return { error: '账本缺少 model_usage/session 表，不是 ZCode 账本' };
    }
    const now = Date.now();
    const sess = db.prepare('SELECT id, title, directory, time_compacting FROM session WHERE id = ?').get(sessionId);
    const agg = db.prepare(`SELECT ${AGG_COLS} FROM model_usage WHERE session_id = ? AND ${BASE_WHERE}`).get(sessionId);
    if (!sess && n(agg.steps) === 0) return { error: `找不到会话 ${sessionId}` };

    const latestSql = (cols) => `SELECT turn_id, model_id, ${cols}input_tokens, output_tokens, reasoning_tokens,
        cache_read_input_tokens, context_exceeded
      FROM model_usage WHERE session_id = ? AND ${BASE_WHERE}
      ORDER BY completed_at DESC, started_at DESC LIMIT 1`;
    let latest;
    try { latest = db.prepare(latestSql('provider_id, ')).get(sessionId); }
    catch { latest = db.prepare(latestSql('')).get(sessionId); } // older ledgers without provider_id

    // live
    const liveFile = dataDir ? readJson(path.join(dataDir, 'live', `${sessionId}.json`)) : null;
    const live = liveSection(liveFile, now);
    let hooksInstalled = false;
    if (dataDir) {
      try { hooksInstalled = fs.readdirSync(path.join(dataDir, 'live')).some((f) => f.endsWith('.json')); } catch { /* none */ }
    }

    // turns (+1 when the live turn has no model row yet)
    let turns = n(agg.turns);
    if (live && live.active && live.turnStartedAt > 0) {
      const r = db.prepare(`SELECT 1 FROM model_usage WHERE session_id = ? AND query_source != 'session_title'
        AND started_at >= ? LIMIT 1`).get(sessionId, live.turnStartedAt - 2000);
      if (!r) turns += 1;
    }

    // tools
    let toolCalls = n(agg.toolCalls);
    let toolErrors = 0;
    let toolsTop = [];
    if (hasTable(db, 'tool_usage')) {
      const t = db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(status='error'),0) AS e FROM tool_usage WHERE session_id = ?`).get(sessionId);
      if (n(t.c) > 0) { toolCalls = n(t.c); toolErrors = n(t.e); }
      toolsTop = db.prepare(`SELECT tool_name AS name, COUNT(*) AS count, COALESCE(SUM(status='error'),0) AS errors,
          COALESCE(SUM(duration_ms),0) AS totalMs
        FROM tool_usage WHERE session_id = ? GROUP BY tool_name ORDER BY count DESC, totalMs DESC LIMIT 10`).all(sessionId)
        .map((r) => ({ name: r.name, count: n(r.count), errors: n(r.errors), totalMs: n(r.totalMs),
          avgMs: r.count ? Math.round(n(r.totalMs) / n(r.count)) : 0 }));
    }

    // speed
    let lastTurnTokPerSec = null;
    if (latest && latest.turn_id) {
      const lt = db.prepare(`SELECT ${AGG_COLS} FROM model_usage WHERE session_id = ? AND turn_id = ? AND ${BASE_WHERE}`)
        .get(sessionId, latest.turn_id);
      lastTurnTokPerSec = rate(n(lt.decTok), n(lt.decMs));
    }
    const generated = n(agg.output) + n(agg.reasoning);
    const speed = {
      decodeTokPerSec: rate(n(agg.decTok), n(agg.decMs)),
      wallTokPerSec: rate(generated, n(agg.durMs)),
      lastTurnTokPerSec,
      ttftAvgMs: agg.ttftAvg == null ? null : Math.round(n(agg.ttftAvg)),
    };

    // context
    const win = resolveWindow(db, latest && latest.model_id, windowTokens, latest && latest.provider_id);
    const ctxTokens = latest ? n(latest.input_tokens) + n(latest.output_tokens) + n(latest.reasoning_tokens) : 0;
    const context = {
      tokens: ctxTokens,
      windowTokens: win.windowTokens,
      windowSource: win.windowSource,
      percent: round((ctxTokens / win.windowTokens) * 100, 1),
      exceeded: !!(latest && latest.context_exceeded),
      compactedAt: sess && sess.time_compacting != null ? n(sess.time_compacting) : null,
    };

    // subagents
    const descendants = collectDescendants(db, sessionId);
    const subTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, total: 0 };
    let subSteps = 0;
    const items = [];
    if (descendants.length) {
      const ph = descendants.map(() => '?').join(',');
      const perSess = new Map(db.prepare(`SELECT session_id AS sid, ${AGG_COLS} FROM model_usage
        WHERE session_id IN (${ph}) AND ${BASE_WHERE} GROUP BY session_id`).all(...descendants).map((r) => [r.sid, r]));
      const meta = new Map(db.prepare(`SELECT id, title, time_updated FROM session WHERE id IN (${ph})`).all(...descendants).map((r) => [r.id, r]));
      const linkModel = new Map();
      if (hasTable(db, 'session_task_link')) {
        for (const r of db.prepare(`SELECT child_session_id AS id, model FROM session_task_link WHERE child_session_id IN (${ph})`).all(...descendants)) {
          if (r.model) linkModel.set(r.id, r.model);
        }
      }
      const lastModel = new Map();
      for (const r of db.prepare(`SELECT session_id AS sid, model_id FROM model_usage
        WHERE session_id IN (${ph}) AND ${BASE_WHERE} ORDER BY completed_at ASC`).all(...descendants)) lastModel.set(r.sid, r.model_id);
      for (const id of descendants) {
        const a = perSess.get(id);
        const m = meta.get(id);
        if (a) {
          subSteps += n(a.steps);
          subTokens.input += n(a.input); subTokens.output += n(a.output); subTokens.reasoning += n(a.reasoning);
          subTokens.cacheRead += n(a.cacheRead); subTokens.total += n(a.total);
        }
        items.push({
          id, title: m ? m.title ?? null : null, kind: kindOf(id),
          model: lastModel.get(id) || linkModel.get(id) || null,
          steps: a ? n(a.steps) : 0, total: a ? n(a.total) : 0, updatedAt: m ? n(m.time_updated) : 0,
        });
      }
      items.sort((x, y) => y.updatedAt - x.updatedAt);
    }

    // models (main + subagents)
    const ids = [sessionId, ...descendants];
    const ph2 = ids.map(() => '?').join(',');
    const models = db.prepare(`SELECT model_id AS id, ${AGG_COLS} FROM model_usage
      WHERE session_id IN (${ph2}) AND ${BASE_WHERE} GROUP BY model_id ORDER BY steps DESC`).all(...ids)
      .map((r) => ({ id: r.id, calls: n(r.steps), input: n(r.input), generated: n(r.output) + n(r.reasoning),
        total: n(r.total), decodeTokPerSec: rate(n(r.decTok), n(r.decMs)) }));

    // turn detail
    let turnsDetail = [];
    if (hasTable(db, 'turn_usage')) {
      turnsDetail = db.prepare(`SELECT turn_id, status, started_at, duration_ms, model_request_count, tool_call_count,
          tool_error_count, input_tokens, output_tokens, reasoning_tokens, time_to_first_token_ms
        FROM turn_usage WHERE session_id = ? ORDER BY started_at DESC LIMIT 15`).all(sessionId)
        .map((r) => ({ turnId: r.turn_id, status: r.status, startedAt: n(r.started_at), durationMs: n(r.duration_ms),
          modelCalls: n(r.model_request_count), toolCalls: n(r.tool_call_count), toolErrors: n(r.tool_error_count),
          input: n(r.input_tokens), generated: n(r.output_tokens) + n(r.reasoning_tokens), ttftMs: n(r.time_to_first_token_ms) }));
    }

    let todos = [];
    if (hasTable(db, 'todo')) {
      todos = db.prepare('SELECT content, status FROM todo WHERE session_id = ? ORDER BY position ASC')
        .all(sessionId).map((r) => ({ content: r.content, status: r.status }));
    }

    const tokens = {
      input: n(agg.input), output: n(agg.output), reasoning: n(agg.reasoning),
      cacheRead: n(agg.cacheRead), cacheWrite: n(agg.cacheWrite), total: n(agg.total),
    };
    const firstAt = agg.firstAt == null ? null : n(agg.firstAt);
    const lastAt = agg.lastAt == null ? null : n(agg.lastAt);

    return {
      version: VERSION,
      generatedAt: new Date(now).toISOString(),
      sessionId,
      title: sess ? sess.title ?? null : null,
      directory: sess ? sess.directory : '',
      resolvedBy: 'explicit',
      live,
      hooksInstalled,
      turns,
      steps: n(agg.steps),
      toolCalls, toolErrors,
      retries: n(agg.retries),
      speed,
      tokens,
      cacheHitPercent: tokens.input > 0 ? round((tokens.cacheRead / tokens.input) * 100, 2) : null,
      lastRequestCacheHitPercent: latest && n(latest.input_tokens) > 0
        ? round((n(latest.cache_read_input_tokens) / n(latest.input_tokens)) * 100, 2) : null,
      context,
      subagents: { count: descendants.length, steps: subSteps, tokens: subTokens, items: items.slice(0, 20) },
      grandTotal: tokens.total + subTokens.total,
      models,
      turnsDetail,
      toolsTop,
      todos,
      firstAt, lastAt,
      spanMs: firstAt != null && lastAt != null ? Math.max(0, lastAt - firstAt) : null,
    };
  } catch (err) {
    return { error: `统计失败: ${err.message}` };
  }
}

export function getStats({ sessionId, workspace, windowTokens, dbPath } = {}) {
  let db;
  try {
    db = openLedger(dbPath);
  } catch (err) {
    return { error: err.message };
  }
  try {
    const dataDir = resolveDataDir();
    let resolvedBy = 'explicit';
    let id = sessionId;
    if (!id) {
      const ws = workspace || process.env.SS_WORKSPACE || process.env.ZCODE_PROJECT_DIR || process.cwd();
      const r = resolveCurrentSession(db, { workspace: ws, dataDir });
      if (!r) return { error: '账本里还没有任何会话记录' };
      id = r.sessionId; resolvedBy = r.source;
    }
    const s = computeStats(db, id, { dataDir, windowTokens });
    if (!s.error) s.resolvedBy = resolvedBy;
    return s;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

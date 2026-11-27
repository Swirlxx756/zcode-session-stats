import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  normalizeDir, openLedger, resolveCurrentSession, computeStats, getStats, listSessions,
} from '../scripts/lib/core.mjs';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ss-core-')); }

const SCHEMA_CORE = `
CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT,
  time_created INTEGER, time_updated INTEGER, time_compacting INTEGER, time_archived INTEGER, time_deleted INTEGER);
CREATE TABLE session_task_link (id TEXT, parent_session_id TEXT, child_session_id TEXT, role TEXT, agent_type TEXT, model TEXT, status TEXT);
CREATE TABLE model_usage (id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, query_source TEXT, model_id TEXT, status TEXT,
  started_at INTEGER, completed_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, tool_call_count INTEGER DEFAULT 0,
  input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0,
  cache_creation_input_tokens INTEGER DEFAULT 0, cache_read_input_tokens INTEGER DEFAULT 0, computed_total_tokens INTEGER DEFAULT 0,
  retry_count INTEGER DEFAULT 0, context_exceeded INTEGER DEFAULT 0);
`;
const SCHEMA_OPT = `
CREATE TABLE turn_usage (session_id TEXT, turn_id TEXT, status TEXT, started_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER,
  model_request_count INTEGER, tool_call_count INTEGER, tool_error_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER);
CREATE TABLE tool_usage (session_id TEXT, turn_id TEXT, tool_name TEXT, status TEXT, duration_ms INTEGER);
CREATE TABLE todo (session_id TEXT, content TEXT, status TEXT, position INTEGER);
`;

function makeDb({ optional = true } = {}) {
  const dir = tmp();
  const file = path.join(dir, 'db.sqlite');
  const w = new DatabaseSync(file);
  w.exec(SCHEMA_CORE + (optional ? SCHEMA_OPT : ''));
  const addSession = (id, o = {}) => w.prepare('INSERT INTO session (id,parent_id,directory,title,time_updated) VALUES (?,?,?,?,?)')
    .run(id, o.parent ?? null, o.dir ?? 'C:\\Users\\X\\Proj', o.title ?? id, o.updated ?? 1000);
  let mid = 0;
  const addModel = (sid, o = {}) => w.prepare(`INSERT INTO model_usage (id,session_id,turn_id,query_source,model_id,status,started_at,completed_at,
      duration_ms,time_to_first_token_ms,input_tokens,output_tokens,reasoning_tokens,cache_read_input_tokens,computed_total_tokens,context_exceeded)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(++mid, sid, o.turn ?? 't1', o.src ?? 'main_turn', o.model ?? 'glm', o.status ?? 'completed',
    o.start ?? 1000, o.end ?? 2000, o.dur ?? 1000, o.ttft ?? 0, o.in ?? 100, o.out ?? 10, o.reason ?? 0, o.cache ?? 0, o.total ?? (o.in ?? 100) + (o.out ?? 10), o.exceeded ?? 0);
  return { w, file, dir, addSession, addModel, open: () => openLedger(file) };
}

test('normalizeDir unifies windows path variants', () => {
  assert.equal(normalizeDir('C:\\Users\\X\\Proj'), normalizeDir('c:/users/x/proj/'));
  assert.equal(normalizeDir('C:\\Users\\X\\Proj'), 'c:/users/x/proj');
});

test('session resolution order and subagent exclusion', () => {
  const h = makeDb();
  const dataDir = tmp();
  fs.mkdirSync(path.join(dataDir, 'live'));
  h.addSession('sess_dbws', { updated: 100 });
  h.addSession('sess_hook', { updated: 50 });
  h.addSession('sess_other', { dir: 'D:\\Other', updated: 9999 });
  h.addSession('sess_subagent_x', { parent: 'sess_dbws', updated: 99999 });
  for (const s of ['sess_dbws', 'sess_hook', 'sess_other', 'sess_subagent_x']) h.addModel(s);
  const db = h.open();
  const ws = 'c:/users/x/proj/';

  // db-workspace beats db-latest; subagent (newest) never chosen
  assert.deepEqual(resolveCurrentSession(db, { workspace: ws, dataDir }), { sessionId: 'sess_dbws', source: 'db-workspace' });
  // no workspace -> db-latest, still not the subagent
  assert.deepEqual(resolveCurrentSession(db, { dataDir }), { sessionId: 'sess_other', source: 'db-latest' });

  // live file in same workspace beats db-workspace
  fs.writeFileSync(path.join(dataDir, 'live', 'sess_hook.json'),
    JSON.stringify({ sessionId: 'sess_hook', cwd: 'C:\\Users\\X\\Proj', agentType: 'zcode-agent', lastEventAt: Date.now() }));
  assert.deepEqual(resolveCurrentSession(db, { workspace: ws, dataDir }), { sessionId: 'sess_hook', source: 'hook-workspace' });

  // _active.json byWorkspace beats live scan
  fs.writeFileSync(path.join(dataDir, 'live', '_active.json'),
    JSON.stringify({ v: 1, byWorkspace: { 'c:/users/x/proj': { sessionId: 'sess_dbws', at: 1 } }, last: { sessionId: 'sess_other', at: 1, cwd: 'D:\\Other' } }));
  assert.deepEqual(resolveCurrentSession(db, { workspace: ws, dataDir }), { sessionId: 'sess_dbws', source: 'hook-workspace' });

  // unknown workspace falls to active.last
  assert.deepEqual(resolveCurrentSession(db, { workspace: 'Z:\\none', dataDir }), { sessionId: 'sess_other', source: 'hook-last' });

  // listSessions excludes subagents and flags workspace
  const list = listSessions(db, { workspace: ws });
  assert.ok(!list.some((s) => s.id.startsWith('sess_subagent_')));
  assert.equal(list.find((s) => s.id === 'sess_dbws').inWorkspace, true);
  db.close();
});

test('steps exclude session_title; decode tok/s math; turns', () => {
  const h = makeDb();
  h.addSession('sess_a');
  // decode: (100+0) tok over (2000-500)=1500ms; second: 200 tok over (3000-1000)=2000ms -> 300/3.5s = 85.7
  h.addModel('sess_a', { turn: 't1', out: 60, reason: 40, dur: 2000, ttft: 500, start: 1000, end: 3000, in: 1000, cache: 500, total: 1100 });
  h.addModel('sess_a', { turn: 't2', out: 200, dur: 3000, ttft: 1000, start: 4000, end: 7000, in: 2000, cache: 1000, total: 2200 });
  h.addModel('sess_a', { turn: 't2', src: 'session_title', out: 9999, dur: 100, ttft: 50, in: 5, total: 10004 });
  h.addModel('sess_a', { turn: 't3', status: 'error' });
  const db = h.open();
  const s = computeStats(db, 'sess_a', { dataDir: null });
  assert.equal(s.steps, 2);
  assert.equal(s.turns, 2);
  assert.equal(s.speed.decodeTokPerSec, 85.7);
  assert.equal(s.speed.wallTokPerSec, 60); // 300 tok / 5s
  assert.equal(s.speed.lastTurnTokPerSec, 100); // 200 tok / 2s
  assert.equal(s.speed.ttftAvgMs, 750);
  assert.equal(s.tokens.total, 3300);
  assert.equal(s.cacheHitPercent, 50);
  assert.equal(s.context.tokens, 2200);
  assert.equal(s.grandTotal, 3300);
  db.close();
});

test('missing optional tables tolerated', () => {
  const h = makeDb({ optional: false });
  h.addSession('sess_a');
  h.addModel('sess_a', { ttft: 10, dur: 110, out: 11 });
  const db = h.open();
  const s = computeStats(db, 'sess_a', { dataDir: null });
  assert.equal(s.error, undefined);
  assert.deepEqual(s.turnsDetail, []);
  assert.deepEqual(s.toolsTop, []);
  assert.deepEqual(s.todos, []);
  assert.equal(s.steps, 1);
  db.close();
});

test('subagent recursion via parent_id and task link, cycle-safe', () => {
  const h = makeDb();
  h.addSession('sess_a', { title: 'main' });
  h.addSession('sess_subagent_1', { parent: 'sess_a', updated: 5000 });
  h.addSession('sess_subagent_2', { parent: 'sess_subagent_1', updated: 6000 }); // grandchild
  h.addSession('sess_linked', { updated: 7000, title: 'linked' }); // no parent_id, only task link
  h.addSession('sess_dwf-9', { parent: 'sess_a', updated: 8000 });
  h.w.prepare("INSERT INTO session_task_link (parent_session_id, child_session_id, model) VALUES ('sess_a','sess_linked','m-link')").run();
  h.w.prepare("INSERT INTO session_task_link (parent_session_id, child_session_id) VALUES ('sess_subagent_2','sess_a')").run(); // cycle
  h.addModel('sess_a', { in: 100, out: 0, total: 100 });
  h.addModel('sess_subagent_1', { in: 10, out: 0, total: 10, model: 'sub' });
  h.addModel('sess_subagent_2', { in: 20, out: 0, total: 20, model: 'sub' });
  h.addModel('sess_dwf-9', { in: 30, out: 0, total: 30, model: 'wf' });
  const db = h.open();
  const s = computeStats(db, 'sess_a', { dataDir: null });
  assert.equal(s.steps, 1);
  assert.equal(s.tokens.total, 100);
  assert.equal(s.subagents.count, 4);
  assert.equal(s.subagents.steps, 3);
  assert.equal(s.subagents.tokens.total, 60);
  assert.equal(s.grandTotal, 160);
  assert.equal(s.subagents.items[0].id, 'sess_dwf-9');
  assert.equal(s.subagents.items[0].kind, 'workflow');
  assert.equal(s.subagents.items.find((i) => i.id === 'sess_linked').kind, 'fork');
  assert.equal(s.subagents.items.find((i) => i.id === 'sess_linked').model, 'm-link');
  assert.equal(s.models.find((m) => m.id === 'sub').calls, 2);
  db.close();
});

test('window resolution: config, observed rounding, default', () => {
  const h = makeDb();
  h.addSession('sess_a');
  h.addModel('sess_a', { in: 300000, out: 10000, total: 310000 }); // max 310000 -> 400000
  h.addSession('sess_b');
  h.addModel('sess_b', { in: 150000, out: 0, total: 150000, start: 10, end: 20 }); // older/other
  const db = h.open();
  const saved = { a: process.env.SS_CONTEXT_WINDOW, b: process.env.ZCODE_CONTEXT_WINDOW, h: process.env.ZCODE_HOME };
  delete process.env.SS_CONTEXT_WINDOW; delete process.env.ZCODE_CONTEXT_WINDOW;
  process.env.ZCODE_HOME = tmp(); // no model catalog here
  try {
    let s = computeStats(db, 'sess_a', { dataDir: null });
    assert.equal(s.context.windowTokens, 400000);
    assert.equal(s.context.windowSource, 'observed');
    assert.equal(s.context.percent, 77.5);

    s = computeStats(db, 'sess_a', { dataDir: null, windowTokens: 1000 });
    assert.equal(s.context.windowSource, 'config');
    assert.ok(s.context.percent > 100);

    process.env.SS_CONTEXT_WINDOW = '0';
    s = computeStats(db, 'sess_a', { dataDir: null });
    assert.equal(s.context.windowSource, 'observed');
    process.env.SS_CONTEXT_WINDOW = '256000';
    s = computeStats(db, 'sess_a', { dataDir: null });
    assert.equal(s.context.windowTokens, 256000);
    assert.equal(s.context.windowSource, 'config');
    delete process.env.SS_CONTEXT_WINDOW;

    h.addSession('sess_empty');
    s = computeStats(db, 'sess_empty', { dataDir: null });
    assert.equal(s.context.windowTokens, 200000);
    assert.equal(s.context.windowSource, 'default');
  } finally {
    if (saved.a !== undefined) process.env.SS_CONTEXT_WINDOW = saved.a;
    if (saved.b !== undefined) process.env.ZCODE_CONTEXT_WINDOW = saved.b;
    if (saved.h !== undefined) process.env.ZCODE_HOME = saved.h; else delete process.env.ZCODE_HOME;
  }
  db.close();
});

test('live: active, turns+1 when turn not in db, stale after 30 min', () => {
  const h = makeDb();
  const dataDir = tmp();
  fs.mkdirSync(path.join(dataDir, 'live'));
  h.addSession('sess_a');
  h.addModel('sess_a', { turn: 't1', start: 1000, end: 2000 });
  const db = h.open();
  const now = Date.now();
  const write = (o) => fs.writeFileSync(path.join(dataDir, 'live', 'sess_a.json'), JSON.stringify({ v: 1, sessionId: 'sess_a', ...o }));

  write({ lastEvent: 'PreToolUse', lastEventAt: now - 1000, turn: { active: true, startedAt: now - 5000, toolCalls: 2, toolErrors: 1,
    currentTools: [{ id: 'x', name: 'Bash', startedAt: now - 3000 }] } });
  let s = computeStats(db, 'sess_a', { dataDir });
  assert.equal(s.hooksInstalled, true);
  assert.equal(s.live.active, true);
  assert.equal(s.live.stale, false);
  assert.equal(s.turns, 2); // live turn not in db yet
  assert.equal(s.live.currentTools[0].name, 'Bash');
  assert.ok(s.live.currentTools[0].elapsedMs >= 3000);
  assert.ok(s.live.turnElapsedMs >= 5000);
  assert.equal(s.live.toolErrors, 1);

  // turn already has a model row in db -> no +1
  h.w.exec(`INSERT INTO model_usage (session_id,turn_id,query_source,model_id,status,started_at,completed_at) VALUES ('sess_a','t9','main_turn','glm','completed',${now - 4000},${now - 3500})`);
  s = computeStats(db, 'sess_a', { dataDir });
  assert.equal(s.turns, 2);

  // stale
  write({ lastEvent: 'PreToolUse', lastEventAt: now - 31 * 60 * 1000, turn: { active: true, startedAt: now - 40 * 60 * 1000, toolCalls: 0, toolErrors: 0, currentTools: [] } });
  s = computeStats(db, 'sess_a', { dataDir });
  assert.equal(s.live.stale, true);
  assert.equal(s.live.active, false);

  // no hook file
  const s2 = computeStats(db, 'sess_a', { dataDir: tmp() });
  assert.equal(s2.live, null);
  assert.equal(s2.hooksInstalled, false);
  db.close();
});

test('tools and turn detail from optional tables; fallback to model tool_call_count', () => {
  const h = makeDb();
  h.addSession('sess_a');
  h.addModel('sess_a');
  h.w.exec(`UPDATE model_usage SET tool_call_count = 7`);
  let db = h.open();
  assert.equal(computeStats(db, 'sess_a', { dataDir: null }).toolCalls, 7);
  db.close();
  h.w.exec(`INSERT INTO tool_usage VALUES ('sess_a','t1','Bash','completed',100),('sess_a','t1','Bash','error',300),('sess_a','t1','Read','completed',10)`);
  h.w.exec(`INSERT INTO todo VALUES ('sess_a','b','pending',2),('sess_a','a','completed',1)`);
  h.w.exec(`INSERT INTO turn_usage VALUES ('sess_a','t1','completed',1000,500,50,2,3,1,100,20,5)`);
  db = h.open();
  const s = computeStats(db, 'sess_a', { dataDir: null });
  assert.equal(s.toolCalls, 3);
  assert.equal(s.toolErrors, 1);
  assert.deepEqual(s.toolsTop[0], { name: 'Bash', count: 2, errors: 1, totalMs: 400, avgMs: 200 });
  assert.deepEqual(s.todos.map((t) => t.content), ['a', 'b']);
  assert.equal(s.turnsDetail[0].generated, 25);
  db.close();
});

test('getStats explicit/resolved via dbPath; error on unknown session', () => {
  const h = makeDb();
  h.addSession('sess_a');
  h.addModel('sess_a');
  process.env.SS_DATA_DIR = tmp();
  const s = getStats({ dbPath: h.file, workspace: 'C:\\Users\\X\\Proj' });
  assert.equal(s.sessionId, 'sess_a');
  assert.equal(s.resolvedBy, 'db-workspace');
  assert.equal(getStats({ dbPath: h.file, sessionId: 'sess_a' }).resolvedBy, 'explicit');
  assert.ok(getStats({ dbPath: h.file, sessionId: 'nope' }).error);
  assert.ok(getStats({ dbPath: path.join(h.dir, 'missing.sqlite') }).error);
  delete process.env.SS_DATA_DIR;
});

test('catalog window follows ZCode rule layering', async () => {
  const { catalogContextWindow } = await import('../scripts/lib/model-window.mjs');
  const home = tmp();
  const dir = path.join(home, 'v2', 'runtime', 'provider', 'windows-x86_64', '3.2.0', 'endpoint-x');
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(home, 'v2', 'runtime', 'provider', 'windows-x86_64', '3.10.0', 'endpoint-x');
  fs.mkdirSync(old, { recursive: true });
  const cw = (v) => ({ properties: { contextWindow: v } });
  const catalog = { config: {
    providerConfigRules: {
      templateRules: [{ templateId: 'tpl', config: { api: { type: 'openai-chat-completions', baseUrl: 'https://site.example/v1/' } } }],
      providerRules: [{ providerId: 'account:plan', config: { api: { type: 'anthropic-messages', baseUrl: 'https://plan.example/api' } } }],
    },
    modelConfigRules: {
      modelRules: [{ modelMatch: '.*', config: cw(1000000) }, { modelMatch: '.*glm-5.*', config: cw(200000) }, { modelMatch: '.*glm-5\.3.*', config: cw(300000) }],
      modelApiRules: [{ modelMatch: 'glm-5\.3', apiTypeMatch: 'anthropic-messages', config: cw(111000) }],
      providerSiteRules: [{ modelMatch: 'glm-5\.3', baseUrlMatch: 'https://site\.example/v1', apiTypeMatch: 'openai-chat-completions', config: cw(444000) }],
      templateModelRules: [], builtinProviderModelRules: [{ providerId: 'account:plan', modelId: 'GLM-5.2', config: cw(555000) }],
    },
  } };
  fs.writeFileSync(path.join(dir, 'zcode-builtin.json'), JSON.stringify(catalog));
  fs.writeFileSync(path.join(old, 'zcode-builtin.json'), JSON.stringify(catalog)); // 3.10.0 > 3.2.0 numerically
  assert.equal(catalogContextWindow(home, 'tpl', 'glm-5.3').windowTokens, 444000);          // site rule wins (baseUrl trailing slash normalised)
  assert.equal(catalogContextWindow(home, 'account:plan', 'GLM-5.3').windowTokens, 111000); // case-insensitive model + api rule
  assert.equal(catalogContextWindow(home, 'account:plan', 'GLM-5.2').windowTokens, 555000); // exact provider-model rule
  assert.equal(catalogContextWindow(home, 'other', 'glm-5.1').windowTokens, 200000);
  assert.equal(catalogContextWindow(home, 'other', 'gpt-x').windowTokens, 1000000);        // catch-all
  assert.ok(catalogContextWindow(home, 'tpl', 'glm-5.3').catalogPath.includes('3.10.0'));
  fs.mkdirSync(path.join(home, 'v2'), { recursive: true });
  fs.writeFileSync(path.join(home, 'v2', 'provider_config.json'), JSON.stringify({ config: { modelConfigRules: { providerModelRules: [{ providerId: 'tpl', modelId: 'glm-5.3', config: cw(777000) }] } } }));
  assert.equal(catalogContextWindow(home, 'tpl', 'glm-5.3').windowTokens, 777000);          // user override last
  assert.equal(catalogContextWindow(tmp(), 'tpl', 'glm-5.3'), null);                        // no catalog
});

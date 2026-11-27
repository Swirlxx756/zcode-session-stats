import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, '..', 'scripts', 'ui-server.mjs');

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-test-'));
  fs.mkdirSync(path.join(home, 'cli', 'db'), { recursive: true });
  const db = new DatabaseSync(path.join(home, 'cli', 'db', 'db.sqlite'));
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_compacting INTEGER, time_archived INTEGER, time_deleted INTEGER);
    CREATE TABLE model_usage (session_id TEXT, turn_id TEXT, query_source TEXT, model_id TEXT, provider_id TEXT, status TEXT, started_at INTEGER, first_token_at INTEGER, completed_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, tool_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER, retry_count INTEGER, context_exceeded INTEGER);
    CREATE TABLE turn_usage (session_id TEXT, turn_id TEXT, status TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, model_request_count INTEGER, tool_call_count INTEGER, tool_error_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER, cancelled_by_user INTEGER, error_type TEXT);
    CREATE TABLE tool_usage (session_id TEXT, turn_id TEXT, tool_name TEXT, status TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER, exit_code INTEGER, output_bytes INTEGER, error_message TEXT);
    CREATE TABLE todo (session_id TEXT, content TEXT, status TEXT, priority TEXT, position INTEGER);
    CREATE TABLE session_task_link (parent_session_id TEXT, child_session_id TEXT, role TEXT, agent_type TEXT, model TEXT, status TEXT);
  `);
  const ws = path.join(home, 'ws');
  const now = Date.now();
  db.prepare('INSERT INTO session (id,directory,title,time_created,time_updated) VALUES (?,?,?,?,?)').run('sess_test1', ws, 'Test session', now - 60000, now);
  db.prepare(`INSERT INTO model_usage VALUES ('sess_test1','t1','main_turn','glm-x','p','completed',?,?,?,4000,500,1,10000,300,100,0,6000,10400,0,0)`).run(now - 5000, now - 4500, now - 1000);
  db.prepare(`INSERT INTO turn_usage VALUES ('sess_test1','t1','completed',?,?,4000,500,1,1,0,10000,300,100,6000,10400,0,NULL)`).run(now - 5000, now - 1000);
  db.prepare(`INSERT INTO tool_usage VALUES ('sess_test1','t1','Bash','completed',?,?,100,0,10,NULL)`).run(now - 3000, now - 2900);
  db.prepare(`INSERT INTO todo VALUES ('sess_test1','do thing','pending','high',0)`).run();
  db.close();
  return { home, ws };
}

function startServer(env) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, ...env }, cwd: env.SS_WORKSPACE, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    }
  });
  let n = 0;
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++n;
    const t = setTimeout(() => reject(new Error('timeout ' + method)), 15000);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { call, stop: () => child.kill() };
}

test('MCP server over stdio', async (t) => {
  const { home, ws } = makeHome();
  fs.mkdirSync(ws, { recursive: true });
  const srv = startServer({ ZCODE_HOME: home, SS_WORKSPACE: ws, SS_DATA_DIR: path.join(home, 'data') });
  t.after(() => { srv.stop(); try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } });

  const init = await srv.call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.ok(init.result.serverInfo.version);

  const list = await srv.call('tools/list', {});
  const names = list.result.tools.map((x) => x.name).sort();
  assert.deepEqual(names, ['list_sessions', 'open_panel', 'session_stats']);
  const op = list.result.tools.find((x) => x.name === 'open_panel');
  assert.equal(op._meta.ui.resourceUri, 'ui://session-stats/panel.html');
  assert.equal(op._meta.ui.surface, 'session-stats');

  const stats = await srv.call('tools/call', { name: 'session_stats', arguments: { session_id: 'sess_test1' } });
  assert.ok(!stats.error, JSON.stringify(stats.error));
  assert.equal(stats.result.structuredContent.sessionId, 'sess_test1');

  const auto = await srv.call('tools/call', { name: 'session_stats', arguments: {} });
  assert.equal(auto.result.structuredContent.sessionId, 'sess_test1');

  const ls = await srv.call('tools/call', { name: 'list_sessions', arguments: {} });
  assert.ok(Array.isArray(ls.result.structuredContent));

  const opened = await srv.call('tools/call', { name: 'open_panel', arguments: {} });
  assert.equal(opened.result.structuredContent.opened, true);
  assert.equal(opened.result.structuredContent.surface, 'session-stats');

  const res = await srv.call('resources/read', { uri: 'ui://session-stats/panel.html' });
  const c = res.result.contents[0];
  assert.equal(c.mimeType, 'text/html;profile=mcp-app');
  assert.ok(c.text.includes('MCPApp'));
  assert.ok(c.text.includes('sess_test1'));

  const bad = await srv.call('nope/method', {});
  assert.equal(bad.error.code, -32601);
});

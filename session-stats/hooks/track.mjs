// session-stats hook tracker. Never throws, never prints to stdout, always exits 0.
import fs from 'node:fs';
import path from 'node:path';

const MAX_IN = 2 * 1024 * 1024;
const DAY14 = 14 * 24 * 3600 * 1000;

function readStdin() {
  try {
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(65536);
    for (;;) {
      let n;
      try { n = fs.readSync(0, buf, 0, buf.length, null); }
      catch (e) { if (e.code === 'EAGAIN') continue; break; }
      if (!n) break;
      total += n;
      if (total > MAX_IN) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const s = Buffer.concat(chunks).toString('utf8').trim();
    if (!s) return {};
    const j = JSON.parse(s);
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}

function normDir(p) {
  return path.resolve(p).toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
}

function writeAtomic(file, obj) {
  const data = JSON.stringify(obj);
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, data);
    for (let i = 0; i < 3; i++) {
      try { fs.renameSync(tmp, file); return; } catch { /* retry */ }
    }
    fs.writeFileSync(file, data);
  } catch {
    try { fs.writeFileSync(file, data); } catch { /* ignore */ }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isTopLevel(sid, agentType) {
  if (sid.startsWith('sess_subagent_') || sid.startsWith('sess_dwf-')) return false;
  if (agentType && agentType !== 'zcode-agent') return false;
  return true;
}

function gc(liveDir, now) {
  try {
    for (const f of fs.readdirSync(liveDir)) {
      if (f === '_active.json' || !f.endsWith('.json')) continue;
      try {
        const p = path.join(liveDir, f);
        if (now - fs.statSync(p).mtimeMs > DAY14) fs.unlinkSync(p);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function main() {
  const inp = readStdin();
  const rawSid = String(inp.session_id || process.env.ZCODE_SESSION_ID || '');
  const dataDir = process.env.ZCODE_PLUGIN_DATA || process.env.SS_DATA_DIR;
  if (!rawSid || !dataDir) return;
  const sid = rawSid.replace(/[^A-Za-z0-9_.-]/g, '_');
  if (!sid || sid === '.' || sid === '..') return;

  const now = Date.now();
  const ev = String(inp.hook_event_name || '');
  const liveDir = path.join(dataDir, 'live');
  fs.mkdirSync(liveDir, { recursive: true });
  const file = path.join(liveDir, `${sid}.json`);

  const cwd = String(inp.cwd || process.env.ZCODE_PROJECT_DIR || process.cwd());
  const agentType = typeof inp.agent_type === 'string' ? inp.agent_type : '';

  let st = readJson(file);
  if (!st || typeof st !== 'object') {
    st = { v: 1, sessionId: rawSid, cwd, agentType, lastEvent: ev, lastEventAt: now, turn: null, recentTools: [], prompts: 0 };
  }
  st.v = 1; st.sessionId = rawSid; st.cwd = cwd;
  if (agentType) st.agentType = agentType;
  st.lastEvent = ev; st.lastEventAt = now;
  if (!Array.isArray(st.recentTools)) st.recentTools = [];

  const openTurn = () => ({ active: true, startedAt: now, endedAt: null, toolCalls: 0, toolErrors: 0, currentTools: [] });
  const toolId = String(inp.tool_use_id || '');
  const toolName = String(inp.tool_name || 'unknown');

  switch (ev) {
    case 'UserPromptSubmit':
      st.prompts = (st.prompts || 0) + 1;
      st.turn = openTurn();
      break;
    case 'PreToolUse':
      if (!st.turn || !st.turn.active) st.turn = openTurn();
      st.turn.toolCalls++;
      st.turn.currentTools.push({ id: toolId, name: toolName, startedAt: now });
      break;
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      if (!st.turn) st.turn = openTurn();
      const ct = Array.isArray(st.turn.currentTools) ? st.turn.currentTools : (st.turn.currentTools = []);
      let i = toolId ? ct.findIndex((t) => t.id === toolId) : -1;
      if (i < 0) i = ct.findIndex((t) => t.name === toolName);
      let ms = 0, name = toolName;
      if (i >= 0) { ms = Math.max(0, now - ct[i].startedAt); name = ct[i].name || toolName; ct.splice(i, 1); }
      const ok = ev === 'PostToolUse';
      if (!ok) st.turn.toolErrors++;
      st.recentTools.push({ name, ok, ms, at: now });
      if (st.recentTools.length > 30) st.recentTools = st.recentTools.slice(-30);
      break;
    }
    case 'Stop':
      if (st.turn) { st.turn.active = false; st.turn.endedAt = now; st.turn.currentTools = []; }
      break;
    default: break;
  }

  writeAtomic(file, st);
  if (ev === 'SessionStart') gc(liveDir, now);

  if (isTopLevel(rawSid, agentType)) {
    const af = path.join(liveDir, '_active.json');
    let a = readJson(af);
    if (!a || typeof a !== 'object') a = {};
    a.v = 1;
    if (!a.byWorkspace || typeof a.byWorkspace !== 'object') a.byWorkspace = {};
    a.byWorkspace[normDir(cwd)] = { sessionId: rawSid, at: now };
    a.last = { sessionId: rawSid, at: now, cwd };
    writeAtomic(af, a);
  }
}

try { main(); } catch { /* never fail */ }
process.exit(0);

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TRACK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'track.mjs');

function run(dir, input, env = {}) {
  const e = { ...process.env, ZCODE_PLUGIN_DATA: dir };
  delete e.ZCODE_SESSION_ID;
  Object.assign(e, env);
  return spawnSync(process.execPath, [TRACK], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: e,
    encoding: 'utf8',
  });
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ss-track-'));
const rd = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const CWD = 'C:\\Work\\Proj\\';

test('full turn sequence', () => {
  const d = tmp();
  const base = { session_id: 'sess_abc', agent_type: 'zcode-agent', cwd: CWD };
  const evs = [
    { hook_event_name: 'UserPromptSubmit' },
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'secret' } },
    { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 't2' },
    { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_response: 'secret out' },
    { hook_event_name: 'PostToolUseFailure', tool_name: 'Read', tool_use_id: 't2', error: 'x' },
  ];
  for (const e of evs) {
    const r = run(d, { ...base, ...e });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
  let s = rd(path.join(d, 'live', 'sess_abc.json'));
  assert.equal(s.prompts, 1);
  assert.equal(s.turn.active, true);
  assert.equal(s.turn.toolCalls, 2);
  assert.equal(s.turn.toolErrors, 1);
  assert.deepEqual(s.turn.currentTools, []);
  assert.equal(s.recentTools.length, 2);
  assert.equal(s.recentTools[0].name, 'Bash');
  assert.equal(s.recentTools[0].ok, true);
  assert.equal(s.recentTools[1].ok, false);
  assert.ok(!JSON.stringify(s).includes('secret'));
  run(d, { ...base, hook_event_name: 'Stop' });
  s = rd(path.join(d, 'live', 'sess_abc.json'));
  assert.equal(s.turn.active, false);
  assert.ok(s.turn.endedAt > 0);
  const a = rd(path.join(d, 'live', '_active.json'));
  assert.equal(a.byWorkspace['c:/work/proj'].sessionId, 'sess_abc');
  assert.equal(a.last.sessionId, 'sess_abc');
});

test('implicit turn on PreToolUse and in-flight tool', () => {
  const d = tmp();
  run(d, { session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'a', cwd: CWD });
  const s = rd(path.join(d, 'live', 's1.json'));
  assert.equal(s.turn.active, true);
  assert.equal(s.turn.currentTools.length, 1);
});

test('subagent sessions do not update _active', () => {
  const d = tmp();
  run(d, { session_id: 'sess_subagent_1', hook_event_name: 'UserPromptSubmit', cwd: CWD });
  run(d, { session_id: 'sess_dwf-9', hook_event_name: 'UserPromptSubmit', cwd: CWD });
  run(d, { session_id: 'sess_x', agent_type: 'explore', hook_event_name: 'UserPromptSubmit', cwd: CWD });
  assert.ok(fs.existsSync(path.join(d, 'live', 'sess_subagent_1.json')));
  assert.ok(!fs.existsSync(path.join(d, 'live', '_active.json')));
});

test('garbage stdin, missing ids -> exit 0 silent', () => {
  const d = tmp();
  for (const inp of ['', 'not json{{', '[1,2]', 'null']) {
    const r = run(d, inp);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
  const r = run(d, 'garbage', { ZCODE_SESSION_ID: 'sess_env' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.ok(fs.existsSync(path.join(d, 'live', 'sess_env.json')));
  const r2 = spawnSync(process.execPath, [TRACK], {
    input: '{"session_id":"q"}',
    env: { ...process.env, ZCODE_PLUGIN_DATA: '', SS_DATA_DIR: '' },
    encoding: 'utf8',
  });
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout, '');
});

test('sanitizes session id and SessionStart GC keeps counters', () => {
  const d = tmp();
  run(d, { session_id: 'a/b:c', hook_event_name: 'UserPromptSubmit', cwd: CWD });
  assert.ok(fs.existsSync(path.join(d, 'live', 'a_b_c.json')));
  const old = path.join(d, 'live', 'old.json');
  fs.writeFileSync(old, '{}');
  const t = new Date(Date.now() - 20 * 86400000);
  fs.utimesSync(old, t, t);
  run(d, { session_id: 'a/b:c', hook_event_name: 'SessionStart', cwd: CWD });
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(path.join(d, 'live', '_active.json')));
  assert.equal(rd(path.join(d, 'live', 'a_b_c.json')).prompts, 1);
});

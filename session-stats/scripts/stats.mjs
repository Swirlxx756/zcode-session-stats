#!/usr/bin/env node
// session-stats CLI: prints the Stats JSON for the current (or given) session.
//   node stats.mjs [--session id] [--workspace dir] [--window n] [--db path]
// Also reports fragmentPath, the Gen UI fragment location used by /stats.

import fs from 'node:fs';
import path from 'node:path';
import { getStats, zcodeHome } from './lib/core.mjs';

function fail(message) {
  console.log(JSON.stringify({ error: message }));
  process.exit(1);
}

const argv = process.argv.slice(2);
const opts = {};
const flags = { '--session': 'sessionId', '--workspace': 'workspace', '--window': 'windowTokens', '--db': 'dbPath' };
for (let i = 0; i < argv.length; i++) {
  const key = flags[argv[i]];
  if (!key || argv[i + 1] === undefined) fail(`Unknown or incomplete option: ${argv[i]}`);
  opts[key] = argv[++i];
}
if (opts.windowTokens !== undefined) {
  opts.windowTokens = Number(opts.windowTokens);
  if (!Number.isFinite(opts.windowTokens) || opts.windowTokens <= 0) fail('--window must be a positive number');
}

const stats = getStats(opts);
if (stats.error) fail(stats.error);

// The Desktop Gen UI reader only serves files inside <ZCode home>/v2/visualizations.
let fragmentPath = null;
try {
  const vizDir = path.join(zcodeHome(), 'v2', 'visualizations');
  fs.mkdirSync(vizDir, { recursive: true });
  fragmentPath = path.join(vizDir, `session-stats-${stats.sessionId}.html`).replaceAll('\\', '/');
} catch { fragmentPath = null; }

console.log(JSON.stringify({ ...stats, fragmentPath }, null, 2));

// Resolve a model's context window the same way the ZCode runtime does.
//
// ZCode downloads a model-rule catalog and caches it at
//   $ZCODE_HOME/v2/runtime/provider/<platform>/<version>/endpoint-*/zcode-builtin.json
// and keeps user overrides in $ZCODE_HOME/v2/provider_config.json.
// The runtime builds one ordered rule list and overlays every matching rule,
// later rules winning (ModelConfigRules.resolve in the runtime bundle):
//   modelRules        modelMatch (case-insensitive, anchored)
//   modelApiRules     + apiTypeMatch against the provider's api.type
//   providerSiteRules + baseUrlMatch against the provider's api.baseUrl
//   templateModelRules exact templateId + modelId
//   builtinProviderModelRules, then the user's providerModelRules /
//   manualProviderModelRules: exact providerId + modelId
// We only need properties.contextWindow, so we track the last value set.
// Only api.type / api.baseUrl / templateId are read from provider entries;
// credentials are never touched.

import fs from 'node:fs';
import path from 'node:path';

let cache = null; // { key, catalog, user }

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function cmpVersion(a, b) {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

// Newest cached catalog: highest runtime version, then newest file.
export function findCatalogPath(home) {
  const root = path.join(home, 'v2', 'runtime', 'provider');
  let best = null;
  let platforms = [];
  try { platforms = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { return null; }
  for (const plat of platforms) {
    let versions = [];
    try { versions = fs.readdirSync(path.join(root, plat.name), { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { continue; }
    for (const ver of versions) {
      let eps = [];
      try { eps = fs.readdirSync(path.join(root, plat.name, ver.name), { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { continue; }
      for (const ep of eps) {
        const f = path.join(root, plat.name, ver.name, ep.name, 'zcode-builtin.json');
        let st;
        try { st = fs.statSync(f); } catch { continue; }
        const cand = { f, ver: ver.name, mtime: st.mtimeMs };
        if (!best || cmpVersion(cand.ver, best.ver) > 0 || (cmpVersion(cand.ver, best.ver) === 0 && cand.mtime > best.mtime)) best = cand;
      }
    }
  }
  return best ? best.f : null;
}

function load(home) {
  const catPath = findCatalogPath(home);
  const userPath = path.join(home, 'v2', 'provider_config.json');
  const mt = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };
  const key = `${catPath}|${mt(catPath || '')}|${mt(userPath)}`;
  if (cache && cache.key === key) return cache;
  const cat = catPath ? readJson(catPath) : null;
  const user = readJson(userPath);
  cache = { key, catalog: (cat && cat.config) || null, user: (user && user.config) || null };
  return cache;
}

function re(pattern, value, ci) {
  if (pattern == null || value == null) return false;
  try { return new RegExp(`^(?:${pattern})$`, ci ? 'i' : undefined).test(String(value)); } catch { return false; }
}

// Same normalisation as the runtime: drop trailing slashes before any query/hash.
function normalizeUrl(u) {
  if (!u) return undefined;
  try {
    const url = new URL(u);
    const tail = `${url.search}${url.hash}`;
    const s = url.toString();
    return `${(tail.length === 0 ? s : s.slice(0, -tail.length)).replace(/\/+$/, '')}${tail}`;
  } catch { return undefined; }
}

function arr(v) { return Array.isArray(v) ? v : []; }

function resolveProvider(catalog, user, providerId) {
  const builtin = arr(catalog && catalog.providerConfigRules && catalog.providerConfigRules.providerRules);
  const mine = arr(user && user.providerConfigRules && user.providerConfigRules.providerRules);
  const templates = arr(catalog && catalog.providerConfigRules && catalog.providerConfigRules.templateRules);
  const b = builtin.find((p) => p.providerId === providerId) || null;
  const u = mine.find((p) => p.providerId === providerId) || null;
  const templateId = (u && u.templateId) || (b && b.templateId) || (templates.some((t) => t.templateId === providerId) ? providerId : null);
  const tpl = templateId ? templates.find((t) => t.templateId === templateId) : null;
  const api = (u && u.config && u.config.api) || (b && b.config && b.config.api) || (tpl && tpl.config && tpl.config.api) || {};
  return { templateId, apiType: api.type || null, baseUrl: normalizeUrl(api.baseUrl) };
}

function cw(rule) {
  const v = rule && rule.config && rule.config.properties && rule.config.properties.contextWindow;
  return Number.isInteger(v) && v > 0 ? v : null;
}

/**
 * @returns {{ windowTokens: number, catalogPath: string } | null}
 */
export function catalogContextWindow(home, providerId, modelId) {
  if (!modelId) return null;
  const { catalog, user, key } = load(home);
  if (!catalog || !catalog.modelConfigRules) return null;
  const R = catalog.modelConfigRules;
  const prov = resolveProvider(catalog, user, providerId);
  let win = null;
  const take = (rule) => { const v = cw(rule); if (v) win = v; };

  for (const r of arr(R.modelRules)) if (re(r.modelMatch, modelId, true)) take(r);
  for (const r of arr(R.modelApiRules)) {
    if (!re(r.modelMatch, modelId, true)) continue;
    if (r.apiTypeMatch !== undefined && (prov.apiType == null || !re(r.apiTypeMatch, prov.apiType))) continue;
    take(r);
  }
  for (const r of arr(R.providerSiteRules)) {
    if (!re(r.modelMatch, modelId, true)) continue;
    if (r.apiTypeMatch !== undefined && (prov.apiType == null || !re(r.apiTypeMatch, prov.apiType))) continue;
    if (prov.baseUrl === undefined || !re(r.baseUrlMatch, prov.baseUrl)) continue;
    take(r);
  }
  for (const r of arr(R.templateModelRules)) if (prov.templateId && r.templateId === prov.templateId && r.modelId === modelId) take(r);
  for (const r of arr(R.builtinProviderModelRules)) if (r.providerId === providerId && r.modelId === modelId) take(r);
  const U = (user && user.modelConfigRules) || {};
  for (const r of [...arr(U.providerModelRules), ...arr(U.manualProviderModelRules)]) {
    if (r.providerId === providerId && r.modelId === modelId) take(r);
  }
  return win ? { windowTokens: win, catalogPath: key.split('|')[0] } : null;
}

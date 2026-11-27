---
name: session-stats
description: Render the current ZCode conversation's stats as an inline Gen UI status card — turns, steps, tok/s, total tokens, cache hit, TTFT and context share — read from the local model-usage ledger. Use when the user asks for conversation or session statistics, token usage, 上下文占用/用量, 缓存命中率, 对话信息/对话状态, "how many tokens/turns so far", or invokes /stats.
---

# Session stats card

Show what the current conversation has consumed, as one compact status strip
rendered inline — not a wall of numbers and not a file download.

## 1. Collect the stats

Run the bundled script. This SKILL.md lives at
`<plugin-root>/skills/session-stats/`, so the script is
`<plugin-root>/scripts/stats.mjs`:

```bash
node "<plugin-root>/scripts/stats.mjs"
```

Flags, only if the user asks: `--session <sess_id>` (another session),
`--window <tokens>` (context window size), `--db <path>` (relocated ledger).
The script prints one JSON object; on `{"error": ...}` relay the message and
stop.

Field guide (session-stats 1.0):

- `turns` / `steps` / `toolCalls` / `toolErrors` / `retries` — main
  conversation only; subagent work is in `subagents` and `grandTotal`.
- `live` — in-flight turn from the plugin's hooks (elapsed, tools running);
  `null` when hooks have not fired yet for this session.
- `tokens.input` already includes cache-read; `cacheHitPercent` =
  `tokens.cacheRead ÷ tokens.input`. Show `grandTotal` as the headline total.
- `speed.decodeTokPerSec` — generated tokens ÷ (duration − TTFT): the
  headline tok/s. `speed.wallTokPerSec` includes the wait for first token.
- `context.tokens` / `context.windowTokens` / `context.percent` — latest
  request size against the window; `context.windowSource` is `config`
  (plugin setting), `catalog` (ZCode's own model rules — exact), `observed`
  (inferred from history) or `default`.
- `resolvedBy` — how the session was found (`hook-workspace` is exact).

## 2. Render the fragment

Write an HTML fragment to the `fragmentPath` from the JSON (overwrite freely —
each render replaces the previous card's file).

Fragment contract (Gen UI):

- Write to the script's `fragmentPath`: it sits inside
  `<ZCode home>/v2/visualizations`, the only directory the Desktop Gen UI
  reader serves. A fragment placed anywhere else fails inline with
  "Gen UI file is outside the host output directory".
- Fragment only: no `<!doctype>`, `<html>`, `<head>`, `<body>`; under 5 MB.
- Unique root id such as `<div id="session-stats-…">`; select it with
  `document.getElementById(...)`, never `document.currentScript`.
- Theme tokens only (`--foreground`, `--muted-foreground`, `--border`,
  `--primary`, `--viz-series-1`…); never hardcode light or dark palettes.
- Icons via `data-lucide` (e.g. `gauge`, `database`), marked `aria-hidden`.
- `.tabular-nums` on every number; body-size text; no custom font sizes.
- No `fetch`/XHR; all data baked in; well under 1 MB.

Design — a compact horizontal strip of three pill buttons (dsh composer-bar
style), stacking only when narrow. Each pill toggles its own detail panel
below the strip (`aria-expanded`, one open at a time, clicking the open
pill closes it), holding the exact figures behind the reading:

1. **activity** — `N 轮 · N 步 · N tok/s` (decodeTokPerSec) with a gauge icon. Details: tool
   calls, retries, summed LLM time, average TTFT, session span.
2. **usage** — `N.NM tok · 缓存命中 N.NN%` (grandTotal) with a database icon. Details:
   the exact total plus input (incl. cache-read) / output / reasoning /
   cache-write buckets.
3. **context** — a small `role="progressbar"` ring with `aria-valuenow`
   plus `NN.N%`. Details: current context tokens, the window size and
   its source.

Formatting conventions (match dsh):

- Token counts short: exact below 1,000; `K` with one decimal below one
  million; `M` with one decimal from there (`5.3M`); the exact value goes in a
  `data-tooltip`.
- `tok/s` one decimal; cache hit two decimals (`9.24%`).
- Segment labels follow the user's conversation language.

When `models.length > 1`, add one small `.table.table-sm` breakdown under the
strip (model, calls, generated tokens). Skip it for a single model, and add no
cost estimates, filler metrics, or explanatory paragraphs.

## 3. Reply

In the final response, emit the content reference on its own line, never
inside backticks or a code fence, followed by at most one short sentence:

::visualize{"path":"<fragmentPath>","title":"对话状态"}

Copy `fragmentPath` from the script output verbatim — it already uses
forward slashes on Windows exactly so this JSON stays valid. Never hand-
convert it to single backslashes: sequences like `\U`, `\v`, `\.` are
invalid JSON escapes and the whole reference degrades to literal text
instead of a card. If backslashes are somehow unavoidable, escape every
one as `\\`.

If the host does not advertise Gen UI inline rendering, or `fragmentPath` is
null, call this plugin's `open_panel` tool (server `session-stats-ui`) to open
the 对话状态 side panel directly, or fall back to a compact markdown table of
the same fields.

## Accuracy notes (tell the user only if asked)

- The ledger commits a model call only when it finishes; the in-flight call
  shows up under `live` (from hooks) rather than in the token totals.
- When `context.windowSource` is `observed` or `default`, the window is an estimate;
  the user can set it in the plugin's settings (context_window).

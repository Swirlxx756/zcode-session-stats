---
description: 统计当前对话并渲染状态卡（轮数 · 步数 · tok/s · token · 缓存命中 · 上下文）
---

Follow the session-stats skill in this plugin: run its bundled
`scripts/stats.mjs`, render the returned stats as the inline status card the
skill describes, and emit the skill's `::visualize` content reference in your
final reply. Reply in the user's language.

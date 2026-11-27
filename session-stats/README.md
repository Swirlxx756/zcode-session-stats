# session-stats 1.0.4

ZCode 侧栏「对话状态」面板：轮数 · 步数 · tok/s · 累计 token · 缓存命中 · 上下文占比，
外加子代理消耗、每轮明细、工具耗时、待办和模型分布。

## 数据从哪来

| 数据 | 来源 | 说明 |
|---|---|---|
| 当前是哪个会话 | 插件 hook（`hooks/track.mjs`） | 只有 hook 进程能拿到宿主的 `ZCODE_SESSION_ID`；MCP 服务器拿不到。hook 按工作区记录活跃会话，面板据此锁定。 |
| 进行中的轮次 | 插件 hook | 账本只在请求结束后写入，进行中的耗时、正在跑的工具只能靠 hook 事件。 |
| token、速度、缓存 | `~/.zcode/cli/db/db.sqlite` 的 `model_usage` | `input_tokens` 已含缓存读写；tok/s = 生成 token ÷（耗时 − 首 token 延迟）。 |
| 每轮明细 / 工具 / 待办 | `turn_usage` / `tool_usage` / `todo` | |
| 子代理 | `session.parent_id` 递归 + `session_task_link` | 主会话与子代理分开统计，`grandTotal` 为合计。 |
| 上下文窗口 | ZCode 自己的模型配置 | 读 `~/.zcode/v2/runtime/provider/…/zcode-builtin.json`（ZCode 从云端拉的模型规则表）和 `~/.zcode/v2/provider_config.json`，按 ZCode 同样的顺序逐层覆盖（模型 → API 类型 → 服务商地址 → 模板 → 服务商 → 用户自定义），和 ZCode 实际用的窗口一致。插件设置 `context_window` 填了则优先；两者都没有才按历史用量推断。 |

hook 数据存在插件数据目录 `~/.zcode/cli/plugins/data/session-stats@…/live/`，
只记会话 ID、时间、工具名和成败，不记工具输入输出内容。

没有 hook 数据时（刚装、还没重启）会退回到账本：按工作区找最近更新的顶层会话，
面板底部会提示。

## 用法

1. **侧栏面板**：ZCode 侧栏的 activity 图标 →「对话状态」。始终跟随当前会话。
   三行（活动 / 用量 / 上下文）各自点开看明细，可同时展开多行。有轮次在跑时每 2 秒刷新，空闲时每 5 秒。
   打开方式二选一：走启动器（切换面板 → 查看所有插件 → 个人 → 打开），或直接在对话里
   说「打开状态面板」/ 用 `/panel`——`open_panel` 工具声明了 UI，桌面端自动弹出面板（需 ZCode 0.17+）。
2. **`/stats`**：在对话里插入一张状态卡（Gen UI）。
3. **`session_stats` 工具**：对话里直接调用，返回完整 JSON。

更新插件后需要在 ZCode 插件设置里刷新本地市场并重启，hook 才会生效。

## 文件

- `hooks/hooks.json`、`hooks/track.mjs` — 采集会话和实时进度
- `scripts/lib/core.mjs` — 统计核心（会话识别、账本聚合、实时合并）
- `scripts/lib/model-window.mjs` — 按 ZCode 模型规则解析上下文窗口
- `scripts/ui-server.mjs` — MCP 服务器：侧栏面板资源 + 工具
- `scripts/stats.mjs` — 命令行 / `/stats` 用的一次性统计
- `tests/` — `node --test tests/*.test.mjs`

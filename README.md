# ZCode 插件市场

一个本地/远程插件市场，marketplace id：`dev-plugin-155c2d73`。

## 包含的插件

| 插件 | 版本 | 说明 |
|---|---|---|
| [`session-stats`](./session-stats) | 1.0.4 | 侧栏「对话状态卡」：轮数、步数、tok/s、token、缓存命中、上下文、子代理、工具、待办 |

详细数据来源和用法见 [session-stats/README.md](./session-stats/README.md)。

## 安装

命令行：

```bash
zcode plugins marketplace add Swirlxx756/zcode-session-stats
zcode plugins install session-stats@dev-plugin-155c2d73
```

图形界面：设置 → 插件市场 → 市场源 → 添加插件市场，填入 `Swirlxx756/zcode-session-stats`，
然后在市场插件里安装「对话状态卡」。

安装后重启 ZCode，hook 和 MCP 面板才会加载。侧栏 activity 图标 →「对话状态」，
或在对话里用 `/panel` 打开。

## 更新

```bash
zcode plugins marketplace update
zcode plugins update session-stats@dev-plugin-155c2d73
```

图形界面：市场源 → 刷新该市场，重启 ZCode。

## 依赖

- Node.js ≥ 20（hook 与 MCP server 都以 `node` 启动）
- ZCode ≥ 0.17（`ui.surfaces` 侧栏面板）
- Windows / macOS / Linux 均可；数据只读本机 `~/.zcode`

## 目录结构

```
.
├── marketplace.json      # 市场清单（id 即这里的 name）
└── session-stats/        # 插件
    ├── .zcode-plugin/plugin.json
    ├── hooks/            # 会话与实时事件采集
    ├── scripts/          # 统计核心 + MCP 服务器
    ├── skills/ commands/
    └── assets/           # 内置的 ext-apps SDK
```

## License

MIT，见 [LICENSE](./LICENSE)。`session-stats/assets/` 中的 ext-apps SDK 遵循其自带的
[LICENSE](./session-stats/assets/ext-apps-LICENSE)。

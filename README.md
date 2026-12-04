# Compaction Notifier (`compaction-notifier`)

轻量级 Antigravity `PreInvocation` Hook 插件：在每次模型调用前零侵扰监测真实上下文水位、TTFT、缓存命中状态与上下文压缩次数。

## 核心机制
- **首轮零开销**：当 `effectiveTokens = 0` 时直接返回 `{}`，不在首轮请求前增加额外 token 开销。
- **真实 SQLite 遥测与诚实降级**：
  - 优先只读读取 `conversations/<conversationId>.db` 中的 `gen_metadata`（使用 Node.js 内置 `node:sqlite`，推荐 Node.js 22.5+），获取真实 `contextTokens`、`maxContextTokens`、缓存命中率与最近 `TTFT`。
  - 当 SQLite 数据库不可用或当前 Node 版本不支持 `node:sqlite` 时，自动降级扫描 `transcript.jsonl` 并结合保守模型上限表估算；对未知模型诚实输出「窗口上限未知」，不虚构百分比。
  - 同一轮多步工具调用期间仅在 token 变化 `>= 15k`、`>= 3%`、窗口上限变化或缓存转冷（空闲超 5 分钟）时刷新提示，避免刷屏。
- **上下文压缩次数提醒**：检测到 `transcript.jsonl` 中出现 `CHECKPOINT` 后，按累计压缩次数（第 1 次 / 累计第 N 次）在每轮用户新消息时注入提醒，由用户自主决定是否换窗交接。

## 安装方式
1. 将本仓库完整复制到 Antigravity 插件真实目录（请勿使用符号链接）：
   - macOS / Linux：`~/.gemini/config/plugins/compaction-notifier`
   - Windows：`%USERPROFILE%\.gemini\config\plugins\compaction-notifier`
2. 重启 Antigravity，并在 **Plugins Manager（插件管理）** 中确认已启用 `compaction-notifier`。

## 卸载方式
在 Plugins Manager 中停用插件，或删除上述 `compaction-notifier` 目录后重启 Antigravity 即可。

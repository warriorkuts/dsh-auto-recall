# dsh-auto-recall

跨会话记忆插件（DeepSeek Harness / Cordis），在 **dsh-core-memory**（MIT，上游）基础上改造。

核心区别：上游只靠模型「自觉」调 `memory_write`；本插件在客户端会话里**旁听真实对话**，攒够阈值后
用便宜模型抽出值得长期记住的事实，判重后写进归档——解决「聊了两小时，一句都没存」的问题。
检索侧加了置信度闸：没有真正相关的记忆时明说「没找到」，而不是硬凑 3 条噪声。

> 这是分叉（fork），不是上游的官方新版本。只把它当 `dsh-core-memory` 的升级来装，不要两个同时启用。

## 与上游（dsh-core-memory）的差异

| 能力 | 上游 | 本插件 |
|---|---|---|
| 自动摄取（旁听会话抽事实） | 无 | 有（阈值触发、判重、隐私黑名单、写配额） |
| 检索置信度闸 | 无 | 有（余弦 < 0.55 或概念不匹配时判 weak，只列 3 条并说明） |
| 可逆删除（trash/ + 哈希校验） | 无 | 有 |
| validUntil / factKey 取代链 | 无 | 有 |
| 核心记忆上限 | 3000 字符 | 5000 字符（可环境变量覆盖） |
| 向量检索（可选） | 无 | 有（本机 OpenAI 兼容 Embedding 服务，找不到就退纯 BM25） |

## 安装

需要 DSH ≥ 0.2.0 与 Node 22+。

```bash
# 从本地目录装（开发）
dsh plugin add link:/path/to/dsh-auto-recall

# 或从 npm（发布后）
dsh plugin add dsh-auto-recall
```

**从 dsh-core-memory 切换**：先禁用旧插件，再装本插件。数据目录不变
（`$DSH_HOME/memory/` 或 `~/.dsh/memory/`），原有 `MEMORY.md` / `notes/` / `index.json` 原地复用，
不需要拷贝。**不要两个插件同时启用**：它们会各自注册一套 `memory_*` 工具、各注入一段系统提示。

## 配置自动摄取

文件：`$DSH_HOME/maintenance/ingest-config.json`（不存在则用内置默认值，关掉用 `DSH_INGEST=off` 环境变量）。

```jsonc
{
  "enabled": true,
  "provider": "opencode-go",     // 必填：DSH 里已配置的 LLM provider id
  "model": "deepseek-v4.1-flash",// 必填：便宜模型即可
  "minUserTurns": 3,             // 攒够几条真实用户消息触发一次
  "minChars": 1500,              // 或攒够多少字符
  "idleMs": 900000,              // 或空闲 15 分钟后补一次
  "minConfidence": 0.8,          // 低于此置信度不写
  "minImportance": 3,            // 低于此重要度不写
  "dupSkip": 0.9                 // 与已有记忆相似度 ≥ 此值视为重复
}
```

运行日志：`$DSH_HOME/maintenance/ingest.log`（JSONL，一行一次运行）。
每日写入配额在 `$DSH_HOME/maintenance/memory-write-quota.json`，防止夜间摄取跑飞把库灌满。

## 检索置信度闸

`memory_search` 命中数量不足或分数过低时，返回：

```
没有找到与「xxx」直接相关的记忆（最高余弦 0.42 < 阈值 0.55）
```

阈值可用 `DSH_MEMORY_MIN_COS` 环境变量覆盖。见 `lib/search.js` 的 `assessMatchConfidence()`。

## 安全与边界

- 自动摄取**只旁听**：不改会话历史，任何失败静默记日志，不抛给用户。
- 隐私黑名单命中即丢：不进模型、不进库（密码/token/住址等）。
- 摄取与 `memory_write` 共用同一条串行写入队列，不会并发写坏索引。
- 删除是可逆的：原文进 `memory/trash/`，`memory_restore` 会校验哈希。

## 来源声明

基于 [dsh-core-memory](https://www.npmjs.com/package/dsh-core-memory)（MIT）分叉；原版权归上游
contributors 所有，见 LICENSE。本仓库新增部分同样以 MIT 发布。

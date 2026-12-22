# dsh-auto-recall（AutoRecall）

<!-- handover:start -->
## 接手速读（给下一个接手的 Agent）

> 状态：**现役、启用**（2026-12-16 核对）。版本 0.2.0，**我们自研维护的 fork 包**；上游基线是 `dsh-core-memory` 1.0.1（MIT，作者 jiuling），但现在 profile 里只装本包，不再同时装上游。原 0.1.0 分叉已在 12-16 归档；本 0.2.0 把上游 1.0.1 + 我们 v1~v16 全部本地补丁一次打包成自己的插件。

- **是什么**：跨会话持久记忆插件（名字统一叫 **Auto recall**）。常驻记忆 `MEMORY.md` 每会话注入（硬上限 5000 字符：≤5000 允许写入，>5000 的 append/replace 写前拒绝且不落盘；预警线 4800 字符，≥4800 告警仍允许写入），归档笔记按需 `memory_search` / `memory_read`，后台自动摄取真实对话，检索末尾附会话原文库命中；还有 persona 回复风格设置页。常驻记忆编辑工具自 2026-12-20 起叫 `memory_autorecall`（原 `memory_core`，内部命名统一）；其余 `memory_*` 归档工具名保持不变。
- **真源/安装**：`G:\auto-recall`（独立 git 仓库，origin `warriorkuts/dsh-auto-recall`）。profile 安装名是 `dsh-auto-recall`，入口 `lib\index.js`，前端 `lib\client.js`，bundle 清单 `cordis.patch.yml`。**不要再把 `maintenance\autorecall-local\current\lib` 当权威副本**——那里只是迁移前快照，代码改动应改本仓库并重新安装。
- **怎么验**：改 `lib\` 后先对全部 `.js` 跑 `node --check`；包内单测 `node tests\smoke.mjs`（8 项）与 `node tests\capacity-guard.test.mjs`（15 项，只在临时 DSH_HOME 跑、不读写真实记忆库）；回归在 `G:\dsh-home\maintenance\`：`node test-autorecall.mjs`（主回归 33 项）、`node test-autorecall-v16.mjs`（10 项，不联网不花钱）、`node test-autorecall-v4.mjs`、`node test-autorecall-exposure.mjs`；摄取链路 `test-ingest-shape.mjs`、`test-ingest-write.mjs`、`tests\ingest-backfill-selftest.mjs`。改完装进 profile 并重启 DSH 后才生效。
- **配置与数据**：数据位置**不变**，仍是 `G:\dsh-home\memory\`（`MEMORY.md`、`notes\*.md`、`index.json`、`archive.db`、回收站等）；自动摄取配置 `G:\dsh-home\maintenance\ingest-config.json`，日志 `memory\ingest.log`；`DSH_INGEST=off` 可关摄取。不要改数据目录，不要复制旧数据覆盖。
- **红线/易踩的坑**：
  - **绝不能和 `dsh-core-memory` 同时启用**：会重复注册 `memory_*` 工具和系统提示。上游包已从 profile 移除；若以后 `tools\upgrade-plugins.ps1` 或手工再装上游，要立刻停用/卸载，否则回到双份。
  - 汉化/提示词里的插件名已从 `dsh-core-memory` 换成 `dsh-auto-recall`，HTTP 设置路由 `/dsh-auto-recall/persona` 前后端一起改；常驻记忆工具名已统一为 `memory_autorecall`（2026-12-20），其余 `memory_*` 归档工具名与 SQLite/归档/索引格式**不要改**。
  - 升级上游不能直接覆盖本仓库：要人工比对上游新版本、把新代码合并进来，并重跑回归；本包不跟 npm 自动升级。
  - 本地测试里旧注释/历史文档可能还写 `dsh-core-memory`，那是上游来源说明；运行代码和安装路径已经全部是本包名。
- **来源与命名**：`dsh-auto-recall` 是我们 2026 年底起的名字；0.1.0 是早期分叉，0.2.0 起改为「上游 MIT 基线 + 全部本地补丁」的独立自研维护包。名字沿用 `auto-recall`，属于我们的插件，不再叫第三方 `dsh-core-memory`。
<!-- handover:end -->

## 功能一览

- **Auto recall（常驻记忆）**：`G:\dsh-home\memory\MEMORY.md` 每会话注入，硬上限 5000 字符：≤5000 允许写入，>5000 的 append/replace 在写前拒绝且不落盘（不做任何截断）；预警线 4800 字符：≥4800 写 `maintenance\core-capacity.log` 并在工具返回里告警，仍允许写入 ≤5000 的内容。4000/4500 不是预警线。字符数按 `String.length`（UTF-16 单元），字节数（UTF-8）只记录、不设阈值；2000–3800 只是瘦身目标，不是运行阈值。`memory_autorecall` 可 append / replace / remove 分节；remove 属于缩容，不受上限拦截（结果仍 >5000 时只提示）。
- **归档记忆**：`memory_write`、`memory_search`、`memory_read`、`memory_list`、`memory_delete`、`memory_restore`、`memory_history`、`memory_stats`；支持 factKey 取代链、refs 出处、有效日期、三因子排序、置信度无匹配闸、曝光轮转。
- **自动摄取**（`lib/ingest.js`）：达到阈值或回合结束时，用配置的便宜模型抽取 `{title,text,type,importance,confidence,factKey,tags}`，经门禁、隐私黑名单、判重后写归档；日志 `memory/ingest.log`。
- **会话原文库**（`lib/archive.js`）：`memory/archive.db` 由 `G:\dsh-home\tools\session-archive.mjs` 重建，`memory_search` 末尾附 3 条带 `sid#seq` 坐标的原话。
- **共享记忆**：QQ 侧 SurfCore 记忆卡以只读块注入（按会话冻结）。
- **回复风格**：`persona` 工具 + 设置页，读写 `PERSONA.md`；成人向/性格设定不改写进 Auto recall。
- **只读 QQ 记忆检索桥**（`lib/qq-bridge.js`）：`qq_memory_search` 查 SurfCore 记忆卡，不写回。

## 环境变量

`DSH_MEMORY_MAP=1` / `DSH_MEMORY_RECENT=1` 可把归档地图/最近笔记加回；`DSH_MEMORY_DECAY=0` 关时效；`DSH_MEMORY_VECPROMOTE` 控制向量提权；`DSH_MEMORY_DAILY_WRITES` 每日写入配额；`DSH_INGEST=off` 关摄取；`DSH_INGEST_BACKFILL=dry` 只记启动补扫候选。

## 维护

- 改代码：在 `G:\auto-recall` 改 `lib\` → `node --check` → 跑维护回归 → 重新安装/重启验收。
- 离线恢复：`lib\index.js` 公开导出 `rebuildMemoryIndex()`，供 `G:\dsh-home\tools\memory-backup.mjs restore` 按 notes 重建**完整字段**的索引（含 importance/status/factKey/refs 等，并从备份索引继承 lastAccessAt/lastInjectAt）。不要在备份工具里另写一套简化解析器。
- 迁移来源与每版补丁说明见 `G:\dsh-home\memory\topics\memory-retention.md`；旧补丁目录 `maintenance\patches\` 保留为历史记录，不再需要往 npm 包上重打。
- 许可证：MIT，见 `LICENSE`；上游版权归原作者，本仓库在 MIT 下继续维护。

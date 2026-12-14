---
name: wiki-curator
description: Magic Context (ctx_search) Wiki 策展与索引维护入口：项目建卡/删卡/升降级、三层状态体检、源仓增量同步、分片编译与策展策略调整。当需要管理 MC Wiki 项目、同步 wiki-search.db、重建 Strata Wiki KV 槽或调整策展规则时加载。
---

# Wiki Curator（薄入口）

本 Skill 是**项目级入口**，随仓库 `.agents/skills/` 被 Agent 自动发现，无需任何全局软链。
它只做意图路由；正文规程一律在 `workflows/`，禁止在对话里复述或另立一套。

## 0. 固定入口

所有命令都在**本仓库根目录**（即本文件上三级，`../../../`）执行。接手任务前**先读** [PROGRESS.md](../../../PROGRESS.md)：线上基线、里程碑、显式暂缓事项都在里面；跨任务硬性纪律见 [AGENTS.md](../../../AGENTS.md)。

三层模型（缺一不可）：**L2 本体** `magic-context/assets/wiki` → **Strata KV 槽** → **L1 SQLite** `wiki-search.db`；三者路径全部由 [workspace.json](../../../workspace.json) 指定，禁止在命令里硬编码。

## 1. 意图路由

| 用户意图 | 先跑（只读） | 再读规程 |
| :--- | :--- | :--- |
| 状态体检 / 查漂移 / 「wiki 现在怎么样」 | `bun run ontology -- status`、`bun run index -- status` | 无需，直接汇报 |
| 新建项目 / 删除项目 / 候选项目升级或降级 / 对齐本体与 KV 槽 | `bun run ontology -- status` | [workflows/project.md](../../../workflows/project.md) |
| 日常增量同步 / 单篇增改删 / 重建索引 / 重复排查 | `bun run index -- status`、`bun run dedup` | [workflows/sync.md](../../../workflows/sync.md) |
| 首次初始化 / 调整策展规则（排除、去重、分型、归属） | `bun run probe -- --json` | [workflows/init.md](../../../workflows/init.md) |
| 修改脚本本身（切分、索引、本体编辑器） | `bun test` | [AGENTS.md](../../../AGENTS.md) + 对应 `scripts/lib/*.test.ts` |

常用命令（详细参数见上述规程）：

```bash
bun run ontology -- status|promote <id>|demote <id>|add-card --file <p>|remove-card <id>|sync
bun run index    -- status|sync|upsert <p>|remove --file <p>|reset
bun run dedup ; bun run scan ; bun run probe
```

## 2. 硬性护栏

1. **源仓写权限**：读 `workspace.json` 的 `source_mode`。
   - `external-readonly`（默认，当前生产值）：**严禁新建/修改/删除/提交** `source_repo` 任何文件（它同时服务 `gbrain` 且有分钟级 `git-auto-sync`）。项目增删只动 L2 卡片 + L1 索引。
   - `managed`：源仓由本工作区独占，才允许写源文件（脚本侧 `assertWritableSourceRepo()` 把关）。
2. **构建产物不入公开仓**：SQLite 索引库（`target_index_path` / `active_index_path`）不进任何仓库；分片缓存 `cache/` 被父仓 `.gitignore` 忽略，只由它内部的独立纯本地 Git（**无 remote**）跟踪。切勿 `git add -f cache` 强推父仓，也不要在仓库根目录跑 `git clean -fdx`（会连 `cache/` 一起删）。
3. **先查事实**：脚本能查的一律先查（`probe` / `scan` / `dedup` / `ontology -- status`），不拿问题反问用户。
4. **先 `--dry-run`**：任何写操作先 `--dry-run` 并把差异贴给用户，确认后才真跑；决策类问题按 `grill-me` 分轮走完再落盘。
5. **偏好数据化**：策展偏好只落 `policy.json` / `POLICY.md`，绝不硬编码进脚本。
6. **本地模型单进程**：Strata `:8080`、Embedding `:8084` 串行使用，不并发压测。
7. **密钥零泄露**：不打印也不回显任何 API key / bearer token。
8. **`magic-context` 推送**：只允许显式推 `fork g0-patched`，绝不推上游 `origin`。

## 3. 验收

写操作完成后必跑，并如实汇报：

```bash
bun run ontology -- status   # L2 [in-sync]、Strata resetting=false、L1 Pending 全 0
bun run index -- status      # 文档/分片/向量数与 source_commit 对齐
```

任何一项不达标都不要宣称完成，先报差异。

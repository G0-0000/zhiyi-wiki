---
name: wiki-curator
description: Magic Context (ctx_search) Wiki 策展与索引维护入口：新建/删除/升降级项目、L2 本体编译（cache/ontology）、分片缓存与索引同步（wiki-search.db）、Strata KV 槽重建、策展策略调整。当需要管理 MC Wiki 项目、编译 runtime-context.json、同步索引或调整策展规则时加载。
---

# Wiki Curator（薄入口）

本 Skill 是**项目级入口**，随仓库 `.agents/skills/` 被 Agent 自动发现，无需任何全局软链。
它只做意图路由 + 脚本/产物对照；正文规程一律在 `workflows/`，禁止在对话里复述或另立一套。

## 0. 固定入口

所有命令都在**本仓库根目录**（即本文件上三级，`../../../`）执行。接手任务前**先读** [PROGRESS.md](../../../PROGRESS.md)：线上基线、里程碑、显式暂缓事项都在里面；跨任务硬性纪律见 [AGENTS.md](../../../AGENTS.md)。

三层模型（缺一不可）：**L2 本体** `cache/ontology/`（`workspace.json` 的 `ontology_dir`，与 `~/.config/cortexkit/magic-context.jsonc` 的 `wiki.asset_dir` 一致）→ **Strata KV 槽**（`wiki.slot`）→ **L1 SQLite** `wiki-search.db`；三者路径全部由 [workspace.json](../../../workspace.json) 指定，禁止在命令里硬编码。

## 1. 意图路由

| 用户意图 | 先跑（只读） | 再读规程 |
| :--- | :--- | :--- |
| 状态体检 / 查漂移 / 「wiki 现在怎么样」 | `bun run ontology -- status`、`bun run index -- status` | 无需，直接汇报 |
| 新建项目 / 删除项目 / 候选升级或降级 / 对齐本体与 KV 槽 | `bun run ontology -- status` | [workflows/project.md](../../../workflows/project.md) |
| 日常增量同步 / 单篇增改删 / 重建索引 / 重复排查 | `bun run index -- status`、`bun run dedup` | [workflows/sync.md](../../../workflows/sync.md) |
| 首次初始化 / 调整策展规则（排除、去重、分型、归属） | `bun run probe -- --json` | [workflows/init.md](../../../workflows/init.md) |
| 修改脚本本身（切分、索引、本体编辑器、本体编译器） | `bun test` | [AGENTS.md](../../../AGENTS.md) + 对应 `scripts/lib/*.test.ts` |

```bash
bun run ontology -- status | new-project <id> | promote <id> | demote <id> | add-card --file <p> | remove-card <id> | sync
bun run index    -- status | sync | upsert <p> | remove --file <p> | reset
bun run dedup ; bun run scan ; bun run probe
```

## 2. 功能 ↔ 规程 ↔ 脚本 ↔ 中间产物

| 功能 | 规程 | 脚本（本仓 `scripts/`） | 中间产物 / 输出 |
| :--- | :--- | :--- | :--- |
| **状态体检** | 本文件（只读） | `ontology-sync.ts`（`status`）、`index.ts`（`status`） | 只读汇总 `cache/ontology/`、`cache/shards/`、Strata 槽健康、`wiki-search.db` |
| **项目生命周期**（新建 / 删卡 / 升降级） | [project.md](../../../workflows/project.md) | `ontology-sync.ts`（`new-project` / `promote` / `demote` / `add-card` / `remove-card` / `sync`）、`lib/ontology.ts`（卡片渲染、源目录约定、`managed` 模式 scaffold）、`lib/workspace.ts` | `cache/ontology/PROJECT-CARDS.md` → `cache/ontology/runtime-context.json` → Strata KV 槽 → `wiki-search.db` 归属字段 |
| **本体编译**（`runtime-context.json`） | 同上 | `lib/build-wiki-runtime-context.ts` ← 已内迁本仓；`magic-context/packages/plugin/scripts/build-wiki-runtime-context.ts` 仅是**临时符号链接**，移除前需先改 MC 侧引用 | 写入 `cache/ontology/runtime-context.json` |
| **索引同步 / 分片编译** | [sync.md](../../../workflows/sync.md) | `index.ts`、`lumberchunker.py`、`lib/chunker.ts`、`lib/index-db.ts`、`lib/runtime-bridge.ts` | `cache/shards/lumberchunker-v1/*.jsonl`（内容寻址、含原文）→ `wiki-search.db`（不进 Git） |
| **重复排查** | [sync.md](../../../workflows/sync.md) | `dedup.ts`、`lib/dedup.ts`、`lib/classify.ts` | 终端报告（不落盘） |
| **初始化 / 策略调整** | [init.md](../../../workflows/init.md) | `probe.ts`、`scan.ts`、`lib/policy.ts`、`lib/classify.ts` | `policy.json`、`POLICY.md`、`plans/` 只读预览 |
| **脚本 / 本体编译器改造** | [AGENTS.md](../../../AGENTS.md) | 任一 `scripts/**` 与其 `*.test.ts` | `bun test`；改编译器时另跑 `magic-context/packages/plugin` 的 `bun test scripts/build-wiki-runtime-context.test.ts` 与 `bunx tsc -p tsconfig.scripts.json` |

> **产物归属**：`cache/` 下两类**中间产物**（`shards/` 与 `ontology/`）都由父仓 `.gitignore` 忽略，仅由 `cache/.git`（纯本地、无 remote）跟踪；写命令完成后脚本自动打本地快照（`[L2] Cache Snap:` / `Cache Snap:`）。L1 索引库 `wiki-search.db` 不进任何 Git。

## 3. 硬性护栏

1. **源仓写权限**：读 `workspace.json` 的 `source_mode`。
   - `external-readonly`（默认，当前生产值）：**严禁新建/修改/删除/提交** `source_repo` 任何文件（它同时服务 `gbrain` 且有分钟级 `git-auto-sync`）。项目增删只动 L2 卡片 + L1 索引；`new-project --scaffold/--from` 会直接被 `assertWritableSourceRepo()` 拒绝。
   - `managed`：源仓由本工作区独占，才允许写源文件并本地提交（永不 push）。
2. **构建产物不入公开仓**：L1 索引库（`target_index_path` / `active_index_path`）不进任何仓库；`cache/shards/` 与 `cache/ontology/` 被父仓 `.gitignore` 忽略，只由 `cache/` 内部独立纯本地 Git（**无 remote**）跟踪。切勿 `git add -f cache` 强推父仓，也不要在仓库根目录跑 `git clean -fdx`（会连 `cache/` 一起删）。
3. **本体只在 `cache/ontology/`**：`magic-context/assets/wiki/` 已还原为**冻结测试样本**，日常策展永不再改它；生产本体以 `workspace.json` 的 `ontology_dir` 为唯一权威。
4. **先查事实**：脚本能查的一律先查（`probe` / `scan` / `dedup` / `ontology -- status`），不拿问题反问用户。
5. **先 `--dry-run`**：任何写操作先 `--dry-run` 并把差异贴给用户，确认后才真跑；决策类问题按 `grill-me` 分轮走完再落盘。
6. **偏好数据化**：策展偏好只落 `policy.json` / `POLICY.md`，绝不硬编码进脚本。
7. **本地模型单进程**：Strata `:8080`、Embedding `:8084` 串行使用，不并发压测。
8. **密钥零泄露**：不打印也不回显任何 API key / bearer token。
9. **`magic-context` 推送**：只允许显式推 `fork g0-patched`，绝不推上游 `origin`。

## 4. 验收

写操作完成后必跑，并如实汇报：

```bash
bun run ontology -- status   # L2 [in-sync]、Strata resetting=false、L1 Pending 全 0、Cache Snap 已提交
bun run index -- status      # 文档/分片/向量数与 source_commit 对齐
```

任何一项不达标都不要宣称完成，先报差异。

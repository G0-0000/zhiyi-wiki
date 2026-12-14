# zhiyi-wiki Curation Agent Guidelines

本工作区是 `ctx_search` Wiki 的**生产策展与编译工作区**：负责 source 文档的策展、分片、索引、压缩，以及 `ctx_search` 检索所依赖的 L2 本体。

> **接手新任务前，先读 [PROGRESS.md](./PROGRESS.md)** 了解当前线上基线、已完成里程碑、后续里程碑（M5–M7）与显式暂缓事项。

## 生产拓扑（两个独立 Git 仓库 + 本机构建产物）

生产落地固定为「**源文档仓**」与「**策展/编译工作区**」两个互相独立的 Git 仓库，外加不进 Git 的本机构建产物：

| 层 | 实体 | 位置 | Git |
| :--- | :--- | :--- | :--- |
| **L0 源文档** | Wiki 源 Markdown | `workspace.json` 的 `source_repo`（当前 `/home/g0/wiki-sources`） | 独立仓；本工作区在 `external-readonly` 下只读 |
| **本工作区** | Skill、脚本、workflow、策略 | 本目录 `/home/g0/zhiyi-wiki` | 独立仓（公开），只放工具代码与策略 |
| **L2 本体** | `PROJECT-CARDS.md`、`runtime-context.json` 与 11 个 Planner/本体资源 | 本目录 `cache/ontology/`（`workspace.json` 的 `ontology_dir`） | 父仓忽略；`cache/` 内部纯本地 Git |
| **L1 索引** | `wiki-search.db`、`wiki-search-v2.db` | `target_index_path` / `active_index_path` | **不进任何 Git**（本机构建产物） |
| **分片缓存** | `cache/shards/lumberchunker-v1/**/*.jsonl` | 本目录 `cache/`（`workspace.json` 的 `cache_dir`） | 父仓 `.gitignore` 忽略；内部独立**纯本地** Git（**无 remote**） |

用户直接在本目录管理 Wiki，skill 由本目录 `.agents/` 自动发现，**不需要任何全局软链**。本目录先作为独立生产管理仓演进；待 M5/M7 边界稳定后，再评估是否把稳定的代码子集并入 `magic-context`。

## 架构边界

### 1. L0 源仓库（`source_repo` + `source_mode`）

- `source_mode: "external-readonly"`（默认）时**绝对禁止**写入、修改、删除或提交 `source_repo`：当前 `/home/g0/wiki-sources` 同时服务 `gbrain` 且有分钟级 `git-auto-sync` cron，两边同时写必然互相覆盖。
- `source_mode: "managed"` 仅用于本工作区独占的源仓；任何源仓写路径必须先过 `assertWritableSourceRepo()`（`scripts/lib/workspace.ts`）。
- 无论哪种模式，索引读取一律基于 Git snapshot（`git ls-tree` / `git show` / `git cat-file --batch` / `git diff`），不读工作区脏文件。

### 2. L2 本体目录与 `magic-context` 仓库

- `ontology_dir` 指向本目录 `cache/ontology/`，与 `wiki.asset_dir`（`~/.config/cortexkit/magic-context.jsonc`）必须一致；`PROJECT-CARDS.md` 的 `source_roots` 是项目归属的**唯一权威来源**。
- `cache/ontology/` 需同时存放 `magic-context` 运行时整套读取的 **11 个文件**：`SCHEMA.md`、`CATEGORIES.md`、`PROJECT-CARDS.md`、`PROJECT-RELATIONSHIPS.md`、`COVERAGE.md`、`ACCEPTANCE.md`、`GENERATION-PLAN.md`、`runtime-context.json`、`wiki-recall-planner.prompt.json`、`wiki-recall-plan.schema.json`、`wiki-recall-repair.txt`（缺一即检索失败；`WIKI_ONTOLOGY_FILES` 顺序写死在 `wiki-hybrid-planner.ts`）。
- 增删项目或改项目边界，禁止手改三个层，必须经 `scripts/ontology-sync.ts` 联动：重算 `runtime-context.json` → 重建 Strata KV 槽 → 同步 L1。`--dry-run` 先行，改完复核 `ontology -- status`。
- `runtime-context.json` 的编译脚本已归本仓 `scripts/lib/build-wiki-runtime-context.ts`（原在 `magic-context`，那边留符号链接供其单测）；本体写完后 `ontology-sync.ts` 会自动在 `cache/` 纯本地 Git 打快照（`ontology/` 子目录）。
- `/home/g0/magic-context/magic-context/assets/wiki/` 只是**冻结的测试样本**（供插件单测），不再存放生产本体；`magic-context` 若是代码仓改动，**绝不推 `origin`（上游）**，只能显式推 `fork g0-patched`。

### 3. L1 派生索引库与分片缓存

- `target_index_path`（`wiki-search.db`）是线上现役库；`active_index_path`（`wiki-search-v2.db`）是冻结的切流前基线与回滚备份。两者都是本机运行时产物，不进仓库。
- 分片缓存落在本目录 `cache/`（`cache_dir`），是内容寻址的 `.jsonl`，**每个文件含源文档正文原文**。父仓通过 `.gitignore` 的 `cache/` 完全忽略它，**绝不提交父仓、绝不打包进公开发布物**；它自带一个独立纯本地 Git 仓（`git -C cache`，**无 remote**）做本地快照与回滚，`write.lock` 等运行时文件在 `cache/.gitignore` 内。
- `scripts/index.ts` 的 `sync` / `reset` / `upsert` / `seed-runs` 在写完分片后会自动调用 `snapshotLocalCacheRepo()`，只在 `cache/.git` 存在且 `shards/` 有变动时提交一条本地快照（干净则跳过、失败仅告警、**永不 push**）；`ontology-sync.ts` 对 `cache/ontology/` 用同一函数（`subdir="ontology"`）。
- **切勿在工作区根目录执行 `git clean -fdx`**：`-x` 会连被忽略的 `cache/` 一起删除（15 MB 切分成果）。同理，不要用 `git add -f cache` 强推父仓。
- 任何 SQLite 写入都必须经 `scripts/index.ts`：临时副本事务内 `verifyIndexDb` 校验后原子替换（`PRAGMA journal_mode=DELETE` + `renameSync`），避免阻塞无 `busy_timeout` 的只读查询进程。

## 硬性纪律

- **偏好数据化**：绝不在脚本中硬编码个人策展偏好（语言优先级、排除目录、文档分型动作、字节上限）。一切偏好必须由 `grill-me` 访谈产出并落盘到 `policy.json` 与 `POLICY.md`。
- **先查事实再提问**：凡是脚本或只读工具能从源仓或本体查出的事实，绝不反问用户；先跑 `bun run probe` / `bun run scan` / `bun run dedup`，带着真实数字和推荐选项发问。
- **按设计树分轮决策**：初始化或调整策略时，严格遵循 `workflows/init.md`（`grill-me` 风格：每轮抛出当前 frontier 问题 `❓ Qx ...` + `➡️ 推荐方案`，未拍板前绝不擅自写 `policy.json` 或改库）。
- **本地模型单进程纪律**：分片使用本地 Strata `:8080`（`qwen3.8-flash-next-nvfp4`），**必须后台单进程串行执行**，禁止并发多个分片任务争抢本地模型；Embedding `:8084`（`qwen3-embedding-4b`）上下文上限 `n_ctx = 4096`，`scripts/lumberchunker.py` 已内置 `HARD_MAX_SHARD_TOKENS = 3072` 两级兜底。
- **密钥零泄露**：读取 `~/.config/cortexkit/magic-context.jsonc` 或 `STRATA_API_KEY` 时，绝不在日志、终端或回复中打印任何 API key / bearer token。

## 常用验证命令

```bash
bun test                                          # TypeScript 单元测试
python3 -B -m unittest scripts/test_lumberchunker.py  # Python 分片/重切单元测试
bun run index -- status                           # 源码 HEAD、缓存与索引库状态
bun run ontology -- status                        # L2 本体 + Strata KV 槽 + L1 三层体检
```

# zhiyi-wiki Curation Agent Guidelines

本工作区管理 `ctx_search` Wiki 索引的**人机交互策展、分型摘要与确定性构建**。

> **接手新任务前，先读 [PROGRESS.md](./PROGRESS.md)** 了解当前线上基线、已完成模块、后续里程碑（M4–M6）与暂缓事项。

## 架构边界（三层联动）

1. **L0 源仓库（只读）**：`/home/g0/wiki-sources`（见 `workspace.json` 的 `source_repo`）。
   - **绝对禁止**在本工作区流程中写入、修改、删除或提交 `/home/g0/wiki-sources`（该仓库同时服务 `gbrain` 且有分钟级 `git-auto-sync` cron）。
   - 所有读取必须基于 Git snapshot（`git ls-tree` / `git show` / `git cat-file --batch` / `git diff`）。
2. **L2 本体目录与 `magic-context` 仓库**：`/home/g0/magic-context/magic-context/assets/wiki`（`plugin_repo` 为 `/home/g0/magic-context/magic-context`，指向主仓库）。
   - `PROJECT-CARDS.md` 的 `source_roots` 是项目归属的唯一权威来源。
   - 增删项目或改项目边界时，须联动重算 `runtime-context.json` 并重建 Strata KV 槽（M4）。
   - 如需在 `magic-context` 仓库执行 `git push`，**绝不推 `origin`（上游）**，只能显式推 `fork g0-patched`。
3. **L1 派生索引库**：SQLite（路径见 `workspace.json`）。
   - `target_index_path`（`wiki-search.db`）已是线上现役库（`~/.config/cortexkit/magic-context.jsonc` 已切流）；`active_index_path`（`wiki-search-v2.db`）保留作冻结的切流前基线与回滚备份。
   - 任何写入都必须经由确定性脚本（`scripts/index.ts`），在临时副本事务内完成 `verifyIndexDb` 校验并原子替换（`PRAGMA journal_mode=DELETE` + `renameSync`，避免阻塞无 `busy_timeout` 的只读查询进程）。

## 硬性纪律

- **偏好数据化**：绝不在脚本中硬编码个人策展偏好（语言优先级、排除目录、文档分型动作、字节上限）。一切偏好必须由 `grill-me` 访谈产出并落盘到 `policy.json` 与 `POLICY.md`。
- **先查事实再提问**：凡是脚本或只读工具能从 `/home/g0/wiki-sources` 或本体查出的事实，绝不反问用户；先跑 `bun run probe` / `bun run scan` / `bun run dedup`，带着真实数字和推荐选项发问。
- **按设计树分轮决策**：初始化或调整策略时，严格遵循 `workflows/init.md`（`grill-me` 风格：每轮抛出当前 frontier 问题 `❓ Qx ...` + `➡️ 推荐方案`，未拍板前绝不擅自写 `policy.json` 或改库）。
- **本地模型单进程纪律**：分片使用本地 Strata `:8080`（`qwen3.8-flash-next-nvfp4`），**必须后台单进程串行执行**，禁止并发多个分片任务争抢本地模型；Embedding `:8084`（`qwen3-embedding-4b`）上下文上限 `n_ctx = 4096`，`scripts/lumberchunker.py` 已内置 `HARD_MAX_SHARD_TOKENS = 3072` 两级兜底。
- **密钥零泄露**：读取 `~/.config/cortexkit/magic-context.jsonc` 或 `STRATA_API_KEY` 时，绝不在日志、终端或回复中打印任何 API key / bearer token。

## 常用验证命令

```bash
bun test                                          # TypeScript 单元测试
python3 -B -m unittest scripts/test_lumberchunker.py  # Python 分片/重切单元测试
bun run index -- status                           # 查看源码 HEAD、缓存与索引库状态
```

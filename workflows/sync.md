# Workflow: `sync` — 日常 Wiki 索引增量同步与单文件维护

当 `/home/g0/wiki-sources` 有新文档提交、改删文档，或刚调整完 [policy.json](../policy.json) 后，按本流程同步派生 SQLite 索引。

> **中间产物**：切分结果落在 `cache/shards/lumberchunker-v1/*.jsonl`（内容寻址、含源文档原文），由父仓 `.gitignore` 忽略、仅 `cache/.git`（纯本地、无 remote）跟踪；`sync` / `upsert` / `reset` / `seed-runs` 写完后会自动提交一条本地快照。索引库 `wiki-search.db` 不进任何 Git。要把某项目**永久**下线（删卡 + 排除路径），走 [project.md](./project.md)，不要只在本流程里 `remove`。

## 1. 先预览变化（纯只读）

```bash
bun run index -- status
bun run dedup
bun run scan -- --since <last_source_commit>
bun run index -- sync --dry-run
```

检查：
- `dedup` 是否检出新的重复文件或误分类文档；
- `sync --dry-run` 中的 `upsert` / `reattribute` / `delete` 清单是否符合预期。

## 2. 执行确认后的变更

- **常规全量增量对齐**（自动处理增/改/删/规则变更/项目归属迁移，带 `.bak` 备份）：
  ```bash
  bun run index -- sync --backup
  ```
- **仅增补或更新单篇文档**（默认从 Git `HEAD` 读取；若刚修改还没等到 `git-auto-sync` 提交，可加 `--working-tree`）：
  ```bash
  bun run index -- upsert <relative/path.md> [--working-tree] [--backup]
  ```
- **从索引库删除单文件或整项目**（只删 SQLite 派生库，不删 `/home/g0/wiki-sources` 源文件；若是规则级长期排除，请同时写入 `policy.json`）：
  ```bash
  bun run index -- remove --file <relative/path.md> [--backup]
  bun run index -- remove --project <project-id> [--backup]
  ```
- **全量重置 / 首次建库**（优先复用已有分片缓存与同模型向量；若有历史分段目录，可先用 `seed-runs` 导入并对超过阈值的单段做局部重切）：
  ```bash
  bun run index -- seed-runs --dry-run
  bun run index -- seed-runs
  bun run index -- reset --dry-run
  bun run index -- reset --backup
  ```

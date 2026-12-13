# zhiyi-wiki Progress & Handoff

> 最后更新：2026-12-13（`<80t` 小碎片局部重切 + 15 篇 vLLM 空壳排除 + `lumberchunker.py` 解析/切分内核升级完成并已重建切流）

## 1. 当前线上基线

- **线上现役索引库**：`/home/g0/.local/share/cortexkit/magic-context/wiki-search.db`（`136.3 MB`，`schema=1`，`lexical_version=unicode61-cjk-bigram-v1`）
  - 规模：**958 篇 `index_full` 文档 / 8,544 条分片 / 8,544 条 2560 维向量 / 37 个项目**
  - 源码对齐：`HEAD 95af4ed75fa0`（`/home/g0/wiki-sources`），策略指纹 `policy=baf8d197e331`
  - 分片质量体检（2026-12-13）：字节连续性 0 异常、向量 0 NaN/零范数、多片 `<80t` 碎片 **0 个**（仅保留 2 篇单片段极短技术文 `modal.md` `66t` 与 `fastsafetensor.md` `78t`）；Token 分布 `min=66`、`p50=320`、`p90=535`、`p99=907`、`max=3068`（`≤500t` 占 87.63%，`≤1000t` 占 99.52%，`>3072t` 为 0）
- **切流配置与回滚备份**：
  - 现役配置：`~/.config/cortexkit/magic-context.jsonc`（`wiki.index_path` 已指向 `wiki-search.db`）
  - 重建备份：`/home/g0/.local/share/cortexkit/magic-context/wiki-search.db.bak`（`139.8 MB`，本次 `reset --backup` 自动备份）
  - 配置备份：`~/.config/cortexkit/magic-context.jsonc.bak.20261212-150500`
  - 旧库备份：`/home/g0/.local/share/cortexkit/magic-context/wiki-search-v2.db`（404 篇 / 5,907 片 / 13 项目，原样保留）
- **分片缓存**：`/home/g0/.local/share/cortexkit/magic-context/wiki-index-cache/shards/lumberchunker-v1/`（1,048 个内容寻址 `.jsonl` 文件）
- **本地运行时服务**：
  - Strata `:8080`：`qwen3.8-flash-next-nvfp4`（slot `mc-wiki-ontology-pilot.bin`）
  - Embedding `:8084`：`qwen3-embedding-4b`（`n_ctx=4096`，`2560`-dim）
  - Workbench `:10000`：`POST /api/memory-cache/rebuild-wiki`

## 2. 已完成里程碑

- **M1（工作区与访谈框架）**：`AGENTS.md`、`workspace.json`、`workflows/init.md`（`grill-me` 协议）、`scripts/probe.ts`
- **M2（声明式策略、分诊与两级去重）**：
  - `scripts/lib/policy.ts`、`scripts/lib/classify.ts`（大小写冲突 `prefer_uppercase`、多语言去重含 `_CN`/`_ZH`/`_zh`、`candidate_mode`、文档分型）
  - `scripts/lib/dedup.ts`（L1 规范化精确去重 + L2 SimHash / 5-gram Shingle Jaccard & Containment 容错去重）
  - `scripts/scan.ts`、`scripts/dedup.ts`、用户确认的 `policy.json` 与 `POLICY.md`
- **M3 + 方案 A（索引内核、历史复用与正式切流）**：
  - `scripts/lib/index-db.ts`（SQLite schema / CJK bigram FTS5 / CRUD / 校验 / PID 锁 / 临时副本原子切换 / 复用读取）
  - `scripts/lib/runtime-bridge.ts`（无密钥泄露加载 `magic-context` 配置与 embedding provider，沿用配置中的 `wiki.embedding_model_id`）
  - `scripts/lumberchunker.py`（单次加载 GGUF tokenizer、`--batch-jsonl`、`--dry-run-count`、`--resplit-jsonl` + `--max-span-tokens` / `--min-span-tokens` 局部窗口重切、Markdown 结构单元绑定 + 引用围栏/GFM 短表格分隔符修复 + `MIN_SHARD_TOKENS = 80` 防孤片护栏 + 均衡 `HARD_MAX_SHARD_TOKENS = 800` 硬上限 + 越界边界夹紧兜底）
  - `scripts/lib/chunker.ts`（内容寻址缓存、`seedShardCacheFromDb`、`discoverRunsMatches`、`inspectResplitBatch`、`resplitSeedBatch`）
  - `scripts/index.ts`（`status` / `reset` / `sync` / `upsert` / `remove` / `seed-runs`）与 `workflows/sync.md`
  - **2026-12-13 质量专项清理**：排除 15 篇 vLLM `<80t` 空壳/社区/模板文档（`973 → 958`），并对 281 篇含 `<80t` 多片文档完成局部窗口重切与重建（复用 7,752 个向量，仅重嵌 792 个变动分片），多片 `<80t` 碎片归零。
- **当前测试基线**：`bun test` **32/32 通过**；`python3 -B -m unittest scripts/test_lumberchunker.py` **23/23 通过**。

## 3. 待建设里程碑（按需推进）

### M4：增删项目闭环（本体 + Strata KV 槽 + 索引联动）
- **目标**：支持交互式新增/升级（`candidate` → 独立项目）/删除项目，打通 L2 本体 → Strata KV 槽 → L1 SQLite 索引全链路。
- **关键坑位**：
  - `magic-context/packages/plugin/scripts/build-wiki-runtime-context.ts:88-93` 硬编码了 `CURRENT_COUNTS = { projects: 50, terms: 28 }`，必须在 M4 中改为从 `PROJECT-CARDS.md` 动态推导。
  - 需联动更新 `PROJECT-CARDS.md` → 运行 `build-wiki-runtime-context.ts` → 触发 Workbench `/api/memory-cache/rebuild-wiki`（或 `resetWikiCache()`）→ 跑 `bun run index -- sync --backup`。
- **计划产出**：`scripts/ontology-sync.ts`、`workflows/project.md`、`magic-context` 去硬编码修复。

### M5：非技术文档结构化摘要卡（`digests/`）与检索头标
- **目标**：为当前 `scan` 分流到 `digest` 桶的 **148 篇**非技术文档（`benchmark`、`experiment`、`decision`、`research`、`upgrade`，含 223 KB 的 `backend/strata/docs/DETAILS.md`）建立结构化摘要卡模板与生成流程，使其与技术文档区分检索、保留日期/关键参数与原始文档锚点。
- **扩展点**：`wiki_shards` 可选扩展 `doc_type` / `doc_date` / `raw_source_path` 元数据，并在 `magic-context` 的 `wiki-hybrid-search.ts` 片段头标中展示文档类型与日期。
- **计划产出**：`digests/` 模板规范、`workflows/digest.md`、增量入库支持。

### M6：薄 Skill 入口与低频巡检（可选）
- **目标**：在 `~/.pi/agent/skills/wiki-curator/SKILL.md` 提供薄包装入口，并按需支持低频检测 `/home/g0/wiki-sources` 相对 `source_commit` 的漂移提醒。

## 4. 已知小瑕疵与显式暂缓事项（勿擅自提前动）

- **暂缓（待 Wiki 全部模块做完后再统一清理）**：
  - `magic-context` 内遗留的 `wiki.source_root` / FFF 旧测试与配置清理（`search-wiki.test.ts`、`build-schema.test.ts`、config 测试、`wiki-section.ts`、`configuration.md`）。
- **暂缓（已明确后置）**：
  - 无索引/库外项目得分阈值（`#12b` LocalAI 问题）。
  - `magic-context` `wiki-hybrid-search.ts:321-324` 的 `selectCoreResults` 轻微置顶偏差（`0.03` core 命中可能排在 `0.80` 融合命中前）。
- **可选微调（不阻断使用）**：
  - `<20t` / `<80t` 多片小碎片已清零；15 篇 vLLM 空壳/模板文档已由 `policy.json` 排除。
  - 全库尚余 **29 篇**文档含 **41 个** `1001–3068t` 历史大块（或按 `800t` 口径为 140 篇 189 块），均已由新版 `lumberchunker.py`（`HARD_MAX_SHARD_TOKENS = 800`）在代码层面根治；若需存量也统一收紧，可按 `--resplit-jsonl --max-span-tokens 800` 补跑这批存量文档。

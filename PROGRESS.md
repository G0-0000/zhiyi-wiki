# zhiyi-wiki Progress & Handoff

> 最后更新：2026-12-15（L2 本体迁入 `cache/ontology/` 与 `wiki.asset_dir` 切流完成；`new-project` 建项目闭环 + Antigravity 实测入库；现役库 968 篇 / 38 项目）

## 1. 当前线上基线

- **线上现役索引库**：`/home/g0/.local/share/cortexkit/magic-context/wiki-search.db`（`136.3 MB`，`schema=1`，`lexical_version=unicode61-cjk-bigram-v1`）
  - 规模：**968 篇 `index_full` 文档 / 8,515 条分片 / 8,515 条 2560 维向量 / 38 个项目**
  - 源码对齐：`HEAD 950567715678`（`/home/g0/wiki-sources`，含 `agent/antigravity/` 12 篇），策略指纹 `policy=baf8d197e331`
  - 分片质量体检：字节连续性 0 异常、向量 0 NaN/零范数、多片 `<80t` 碎片 **0 个**（仅保留 2 篇单片段极短技术文 `modal.md` `66t` 与 `fastsafetensor.md` `78t`）；Token 分布 `min=66`、`p50=320`、`p90=535`、`p99=907`、`max=3068`（`≤500t` 占 87.63%，`≤1000t` 占 99.52%，`>3072t` 为 0）
- **切流配置与回滚备份**：
  - 现役配置：`~/.config/cortexkit/magic-context.jsonc`（`wiki.index_path` 已指向 `wiki-search.db`）
  - 重建备份：`/home/g0/.local/share/cortexkit/magic-context/wiki-search.db.bak`
  - 配置备份：`~/.config/cortexkit/magic-context.jsonc.bak.20261212-150500`
  - 旧库备份：`/home/g0/.local/share/cortexkit/magic-context/wiki-search-v2.db`（404 篇 / 5,907 片 / 13 项目，原样保留）
- **分片缓存**：`/home/g0/zhiyi-wiki/cache/shards/lumberchunker-v1/`（1,060 个内容寻址 `.jsonl` 文件）——父仓 `.gitignore` 忽略，内部为独立纯本地 Git（无 remote），本地快照 `3e329e8`
- **L2 本体（生产）**：`/home/g0/zhiyi-wiki/cache/ontology/`（11 个文件：7 个本体文档 + `runtime-context.json` + 3 个 Planner 协议文件）——父仓忽略、`cache/` 纯本地 Git 快照 `e0a61ab`；`~/.config/cortexkit/magic-context.jsonc` 的 `wiki.asset_dir` 已切到此目录（备份 `magic-context.jsonc.bak.20261215-012005`）
- **本地运行时服务**：
  - Strata `:8080`：`qwen3.8-flash-next-nvfp4`（slot `mc-wiki-ontology-pilot.bin`）
  - Embedding `:8084`：`qwen3-embedding-4b`（`n_ctx=4096`，`2560`-dim）
  - Workbench `:10000`：`POST /api/memory-cache/rebuild-wiki`

## 2. 已完成里程碑

- **M1（工作区与访谈框架）**：`AGENTS.md`、`workspace.json`、`workflows/init.md`（`grill-me` 协议）、`scripts/probe.ts`
- **M2（声明式策略、分诊与两级去重）**：
  - `scripts/lib/policy.ts`、`scripts/lib/classify.ts`（大小写冲突 `prefer_uppercase`、多语言去重含 `_CN`/`_ZH`/`_zh`/通用 `xx-YY`、`candidate_mode`、文档分型）
  - `scripts/lib/dedup.ts`（L1 规范化精确去重 + L2 SimHash / 5-gram Shingle Jaccard & Containment 容错去重）
  - `scripts/scan.ts`、`scripts/dedup.ts`、用户确认的 `policy.json` 与 `POLICY.md`
- **M3 + 方案 A（索引内核、历史复用与正式切流）**：
  - `scripts/lib/index-db.ts`（SQLite schema / CJK bigram FTS5 / CRUD / 校验 / PID 锁 / 临时副本原子切换 / 复用读取）
  - `scripts/lib/runtime-bridge.ts`（无密钥泄露加载 `magic-context` 配置与 embedding provider，沿用配置中的 `wiki.embedding_model_id`）
  - `scripts/lumberchunker.py`（单次加载 GGUF tokenizer、`--batch-jsonl`、`--dry-run-count`、`--resplit-jsonl` + `--max-span-tokens` / `--min-span-tokens` 局部窗口重切、Markdown 结构单元绑定 + 引用围栏/GFM 短表格分隔符修复 + `MIN_SHARD_TOKENS = 80` 防孤片护栏 + 均衡 `HARD_MAX_SHARD_TOKENS = 800` 硬上限 + 越界边界夹紧兜底）
  - `scripts/lib/chunker.ts`（内容寻址缓存、`seedShardCacheFromDb`、`discoverRunsMatches`、`inspectResplitBatch`、`resplitSeedBatch`）
  - `scripts/index.ts`（`status` / `reset` / `sync` / `upsert` / `remove` / `seed-runs`）与 `workflows/sync.md`
  - **2026-12-13 质量专项清理**：排除 15 篇 vLLM `<80t` 空壳/社区/模板文档（`973 → 958`），并对 281 篇含 `<80t` 多片文档完成局部窗口重切与重建（复用 7,752 个向量，仅重嵌 792 个变动分片），多片 `<80t` 碎片归零。
- **M3 补丁（2026-12-14 BCP-47 语言标签修复）**：
  - `scripts/lib/classify.ts` 新增 `ISO_REGION_SUBTAGS` 与导出的 `resolveLocaleTag()`，`parseLanguageInfo` 的点后缀 / 下划线后缀 / 目录段三条分支统一走它；`UNDERSCORE_LOCALE_RE` 放宽为接受通用 `xx[-_]YY`，同时保留裸两字母下划线标签白名单，避免把 `user_id.md` 误判为语言。
  - 修复实测漏网：`infra/9router/i18n/README.id-ID.md`（印尼语）、`README.ja-JP.md`（日语）此前被当成 `unmarked` 入库；`sync --backup` 后 **958 → 956 篇 / 8,544 → 8,476 片**，仅 `delete=2`、零重嵌。
- **M4（增删项目闭环：本体 + Strata KV 槽 + 索引联动）**：
  - `magic-context/packages/plugin/scripts/build-wiki-runtime-context.ts`：移除硬编码 `CURRENT_COUNTS = { projects: 50, terms: 28 }`，改为 `deriveExpectedCounts(cardsMarkdown)` 从 `PROJECT-CARDS.md` 动态推导（跳过 `status: excluded`），`loadCurrentCounts()` / `CURRENT_COUNTS` 在模块加载时派生；`main()` 用同一推导做信封校验。`bun scripts/build-wiki-runtime-context.ts --force` 后 `assets/wiki/runtime-context.json` **字节级不变**。
  - `scripts/lib/ontology.ts`：纯函数本体编辑器 —— `parseCardSections`（遇未闭合 YAML 围栏或撞到下一 `## ` 标题即报错）、`setCardStatusInMarkdown`（锚定行首 `^status:`，绝不触碰 `terms[].status` 的缩进行）、`appendCardSectionToMarkdown`（校验 `## 标题` + 单个 yaml 围栏 + 无重复 `id` + 非 `excluded`）、`findRelationshipReferences` / `removeCardSectionFromMarkdown`（`PROJECT-RELATIONSHIPS.md` 仍引用时拒绝删除）、`countSourceRootMatches`、`promoteInPolicy` / `demoteInPolicy` / `cleanProjectFromPolicy`（均经 `validatePolicy` 复验）、`atomicWriteText`（`randomUUID` 同级临时文件 + rename）、`loadPluginOntologyBridge`（动态导入插件自身的构建器与 `wiki-cache-health`，零重复实现 schema 解析或 Strata HTTP 调用，绝不读取或打印密钥）。
  - `scripts/ontology-sync.ts`（`bun run ontology -- ...`）：`status [--json]` 三层只读体检（L2 卡/term/投影漂移/空壳卡/`project_conflict`/候选卡文档量与去向/未覆盖目录 + Strata 槽健康 + L1 待办）、`promote <id> [--verify]`、`demote <id>`、`add-card --file <path>`、`remove-card <id> [--exclude-roots]`、`sync [--force-slot]`；每步支持 `--dry-run`，并自动串联 `index.ts sync`（`--backup` 除非 `--no-backup`）。
  - `workflows/project.md`：项目生命周期 `grill-me` 访谈剧本（Q1 操作类型 / Q2 候选升级方式（默认 `promoted_candidates`，0 重嵌且免刷槽）/ Q3 新卡字段契约 / Q4 删除时文档去向）。
- **M6（项目级薄 Skill 入口 + `source_mode` 源仓写护栏 + `new-project` 建项目闭环）**：
  - `.agents/skills/wiki-curator/SKILL.md`：项目级薄入口（状态体检 / 项目生命周期 / 增量同步 / 策略调整 / 脚本改造），由 Antigravity、Pi 等直接扫描本目录 `.agents/skills/*/SKILL.md` 自动发现，**不建任何全局软链**；正文一律指向 `workflows/*.md`，不复制规程以避免双份漂移。
  - `workspace.json` 新增 `source_mode`（`external-readonly` | `managed`，缺省即 `external-readonly`，本机现为 `external-readonly`）；`scripts/lib/workspace.ts` 导出 `SourceMode`、`assertWritableSourceRepo()` 供源仓写路径把关，`ontology -- status` 会在 `Source repo` 行显示当前模式。
  - 生产拓扑定稿（记录于 `AGENTS.md`）：**L0 源文档仓**与**本策展/编译工作区**为两个独立 Git 仓；L1 SQLite 库为本机构建产物不进仓库；分片缓存 `cache/` 归口本目录、被父仓 `.gitignore` 忽略，内部以独立纯本地 Git（无 remote）做本地快照，`index -- sync/reset/upsert/seed-runs` 写完后自动提交。
  - **`new-project` 建项目闭环（2026-12-14）**：`scripts/lib/ontology.ts` 新增 `CATEGORY_ROOT_DIRS`（`agents→agent/`、`models→models/`、`inference→backend/`、`services→infra/`、`extensions→plugin/`）、`defaultSourceRootForProject()`、`renderProjectCardMarkdown()`（YAML 引号安全 + 渲染后往返解析自检）、`scaffoldManagedProjectSource()`（先过 `assertWritableSourceRepo()`，拒绝路径逃逸/非空目录/无 `.md`，只 stage 目标目录、`commit.gpgsign=false`、**永不 push**）；`scripts/ontology-sync.ts` 新增 `new-project` 子命令（`--name/--category/--summary/--status/--alias/--root/--scaffold/--from/--promote`，或 `--file <reviewed-card.md>`），并把追加卡逻辑抽为 `applyAppendedCard()` 供 `add-card` 共用。
  - **Antigravity 实测入库**：12 篇官方离线文档落在 `/home/g0/wiki-sources/agent/antigravity/`（`guide.md`、`references/{app,cli,ide,sdk}.md`、`customizations.md`、`customizations/{hooks,json_configs,mcp_servers,plugins,rules,skills}.md`），由 `git-auto-sync` 提交为 `9505677`；`new-project antigravity --file` 建 `status: verified` 卡（`category: agents`，`aliases: [AGY, Google Antigravity]`，4 个 term：`agy` / `settings.json` / `mcp_config.json` / `hooks.json`），L1 结果 `upsert=12`、**39 片 / 39 向量**、`delete=0`、KV 槽已重建。
  - **L2 本体迁出 `magic-context`（2026-12-15）**：11 个生产本体/Planner 文件从 `magic-context/assets/wiki/` 迁入本目录 `cache/ontology/`（`diff -rq` 逐字节一致，`cache/` 本地快照 `e0a61ab`），`workspace.json` 的 `ontology_dir` 与 `magic-context.jsonc` 的 `wiki.asset_dir` 一并切到新目录，KV 槽已按新 `asset_dir` 重建；`magic-context/assets/wiki/` 还原为冻结测试样本，源码仓不再被生产本体改动弄脏。
  - **`runtime-context.json` 编译脚本内迁**：`build-wiki-runtime-context.ts` 迁入本仓 `scripts/lib/`，`DEFAULT_RECORD_DIR` 按 `WIKI_ONTOLOGY_DIR` → plugin 冻结样本 → `cache/ontology` 三级解析，`CURRENT_COUNTS` 在缺卡时降级为 0；`magic-context/packages/plugin/scripts/build-wiki-runtime-context.ts` 暂留符号链接（其 38 项单测与 `tsc -p tsconfig.scripts.json` 均通过）。
  - **`cache/ontology/` 自动快照**：`snapshotLocalCacheRepo(cacheDir, message, subdir = "shards")` 支持子目录，`ontology-sync.ts` 在本体变更（`promote` / `demote` / `add-card` / `new-project` / `remove-card` / `sync` 改投影）后自动提交 `ontology/` 本地快照，`--dry-run` 不触发；`write.lock` 等瞬时文件仍不入 Git。
- **当前测试基线**：
  - `bun test` **75/75 通过**（7 文件；含 `workspace.test.ts` 6 项与 `cache-snapshot.test.ts` 6 项）
  - `python3 -B -m unittest scripts/test_lumberchunker.py` **23/23 通过**
  - `magic-context` `bun test scripts/build-wiki-runtime-context.test.ts` **38/38 通过**，`tsc -p tsconfig.scripts.json` 无输出

## 3. 待建设里程碑（按需推进）

### M5：非技术文档结构化摘要卡（`digests/`）与检索头标
- **目标**：为当前 `scan` 分流到 `digest` 桶的 **148 篇**非技术文档（`benchmark`、`experiment`、`decision`、`research`、`upgrade`，含 223 KB 的 `backend/strata/docs/DETAILS.md`）建立结构化摘要卡模板与生成流程，使其与技术文档区分检索、保留日期/关键参数与原始文档锚点。
- **扩展点**：`wiki_shards` 可选扩展 `doc_type` / `doc_date` / `raw_source_path` 元数据，并在 `magic-context` 的 `wiki-hybrid-search.ts` 片段头标中展示文档类型与日期。
- **计划产出**：`digests/` 模板规范、`workflows/digest.md`、增量入库支持。

### M6：薄 Skill 入口 + 建项目闭环（已完成主体）与低频巡检（可选）
- **已完成**：`.agents/skills/wiki-curator/SKILL.md` 项目级薄路由入口（本目录自动发现，无全局软链）；`workspace.json` 的 `source_mode` 与 `assertWritableSourceRepo()` 源仓写护栏；生产双仓拓扑（源文档仓 / 本工作区 / 不进 Git 的 L1 与分片缓存）已写入 `AGENTS.md`；`ontology -- new-project` 一键建项目（category→目录约定、卡片渲染、`managed` 模式 `--scaffold`/`--from` 导入并本地提交），已用 Antigravity 12 篇实测跑通全链路。
- **剩余可选**：低频检测 `/home/g0/wiki-sources` 相对 `source_commit` 的漂移提醒；`new-project` 对 `managed` 模式的真实端到端验收（目前仅临时仓单测覆盖）。

### M7：分片级语义与文字近似去重压缩（Shard-Level Dedup & Compression）
- **目标**：找出**语义相近**（`wiki_embeddings` 2560 维向量余弦高相似）与**文字近似**（5-gram Shingle Jaccard / Containment）的分片簇，做去重与高密度压缩，减少近似内容重复占满检索结果与 Context Token。
- **实测基线（2026-12-14，956 篇 / 8,476 片）**：
  - 精确重复（`content_sha256`）：2 组（多 2 片，0.02%），剥除 frontmatter + 归一化后仍是这 2 组；
  - 5-gram 近似（`Jaccard ≥ 0.80` 或 `Containment ≥ 0.90`）：28 对（约 0.3%），**跨项目 0 对**；其中 7 对来自已修复的 `xx-YY` 译文漏网，其余多为同项目 `README` 与 `docs/usage.md` 的正常子集呼应；
  - 存储结构：向量 BLOB 占 86.8 MB / 136.3 MB（64%），分片正文仅 10.4 MB —— 压文本不省空间，压向量需联动改 `dimensions*4` 校验。
- **设计约束（不可破坏）**：`wiki_shards` 必须保持单文档 `[0..len)` 零缝隙 UTF-8 字节连续（`jsonl_reassembled`）与 `path + bytes` 可追溯锚点；向量数必须等于分片数（`verifyIndexDb` / `searchWikiHybrid` 均强校验）。因此**不得在入库层删除分片**。
- **分步路径**：
  1. **双通道相似簇探查（只读）**：向量余弦近邻 + 字面 Shingle 联合聚类，输出簇内相似度分布、冗余 Token 占比与代表片候选；带 `grill-me` 确认阈值与压缩粒度后再动任何写路径。
  2. **落地位置二选一/组合**：①派生压缩视图层（簇代表片 + 多源 `path:bytes` 锚点映射表）；②检索召回出口折叠（相似簇折叠 / MMR / Token 预算截断）。两者都不改动 L1 原文不变量。
  3. **推进时机**：排在 **M5** 之后，使技术分片与 `digests/` 摘要分片统一纳入跨源聚类。

## 4. 已知小瑕疵与显式暂缓事项（勿擅自提前动）

- **暂缓（待 Wiki 全部模块做完后再统一清理）**：
  - `magic-context` 内遗留的 `wiki.source_root` / FFF 旧测试与配置清理（`search-wiki.test.ts`、`build-schema.test.ts`、config 测试、`wiki-section.ts`、`configuration.md`）。
- **暂缓（已明确后置）**：
  - 无索引/库外项目得分阈值（`#12b` LocalAI 问题）。
  - `magic-context` `wiki-hybrid-search.ts:321-324` 的 `selectCoreResults` 轻微置顶偏差（`0.03` core 命中可能排在 `0.80` 融合命中前）。
- **可选微调（不阻断使用）**：
  - `<20t` / `<80t` 多片小碎片已清零；17 篇 vLLM 空壳/模板与 2 篇非中英译文已由 `policy.json` / 语言识别修复排除。
  - 全库尚余 **29 篇**文档含 **41 个** `1001–3068t` 历史大块（或按 `800t` 口径为 140 篇 189 块），均已由新版 `lumberchunker.py`（`HARD_MAX_SHARD_TOKENS = 800`）在代码层面根治；若需存量也统一收紧，可按 `--resplit-jsonl --max-span-tokens 800` 补跑这批存量文档。
  - 未覆盖目录以 `concepts/`（393 篇）最大，其次 `plugin/`（39）、`ideas/`（24）；若要纳入需按 M4 建卡或扩 `general_dirs`，勿直接放宽 `unmapped_action`。

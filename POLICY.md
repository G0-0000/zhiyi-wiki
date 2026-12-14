# Wiki Curation Policy (`zhiyi-wiki`)

生效时间：`2026-12-12T22:32:00Z`（由 `grill-me` Round 1 + Round 2 访谈及复核纠偏确立，后续增量补充排除项，机器可读版见 [policy.json](./policy.json)）。

## 已确认决策（Q1–Q8）

| 编号 | 决策项 | 确认选择 | 原因与备注 |
|---|---|---|---|
| **Q1** | 多语言重复文档 | 英文优先，无英文留中文，其余丢弃（`priority_fallback: ["en", "zh"]`） | 保留英文权威文档与无英文的中文文档（如 `backend/strata/README.zh-CN.md`、独立 `.zh.md` / `_CN.md`），剔除大量冗余小语种翻译 |
| **Q2** | 大小写重名碰撞 | 忽略大小写仅留 1 份，优先保留大写（`prefer_uppercase`） | 源仓存在 149 组非排除碰撞，抽查小写副本多为早年截断抓取且带错误 frontmatter |
| **Q3** | 噪声排除与大文档防线 | 排除 7 个已知废弃目录 + 上游 `changelog` + `infra/gbrain/` 误放的 13 篇 Magic Context 副本（保留 `put-page.md`）+ 5 篇较早重复副本 + `KEY_FILES.md`；单篇 > `150,000` bytes 进 `review` | 避免废弃项目、数 MB changelog、误分类副本与超大文件清单稀释召回；`agent/pi/docs/extensions.md` (121 KB) 直接放行 `index_full` |
| **Q4** | 索引纳入边界 | `PROJECT-CARDS.md` 项目 + `bench/`、`exp/`、`decision/`、`articles/` 入 `_general` | `atoms/` 与未建卡零星目录暂不纳入，减少噪音并保留未来按需建卡空间 |
| **Q5** | 非技术文档分型 | `benchmark`/`experiment`/`decision`/`research`/`upgrade` 走 `digest`（含 `backend/strata/docs/DETAILS.md`）；已匹配项目的 `ideas/`/`concepts/` 主文档维持 `tech` | 避免压测表格/否决猜想/升级流水账与技术文档混切，同时不误伤已建卡项目主文档；`DETAILS.md` 后续在 M5 做摘要卡时同步保留关键 CLI/开关索引 |
| **Q6** | 候选/不常用项目归属 | `candidate_mode: "general"`（常规/深入研究项目才建独立项目，其余候选项目暂归 `_general`） | 若后续某个候选项目变成常用重点，仅需把其 `id` 加入 `promoted_candidates` 即可独立成项目 |
| **Q7** | 历史临时库资产复用 | `import_existing_temp_cache: true`（供后续 M3 使用） | 对 `source_sha256` 完全一致且通过校验的已切分/向量化文档直接复用 |
| **Q8** | 两级内容去重 | 剥 frontmatter 归一精确去重（同项目自动去重、跨项目 `review`）+ SimHash/Jaccard/Containment 近似候选一律 `review`；15 对 `llama.cpp/docs/multimodal/minicpm*.md` 写入 `ignore_pairs` 白名单 | 抓出仅差 YAML 头信息的跨目录重复，且绝不自动误删同模板但参数不同的技术文档 |

## 日常微调方法

- **把某个不常用项目升级为独立项目**：将该项目 `id` 添加到 `policy.json` 的 `project_scope.promoted_candidates`。
- **补收某未归类目录**：在 `project_scope.general_dirs` 增加目录前缀（如 `"models/"`），或用 `bun run ontology -- new-project <id>`（或 `add-card --file`）在 `cache/ontology/PROJECT-CARDS.md` 新建正式项目卡并联动三层。
- **处置 `dedup` 报告的重复项**：确认要丢弃的误归档副本，把精确相对路径加入 `exclude_paths`；确认只是共用模板、内容独立的正当文档对，把 `[pathA, pathB]` 加入 `content_dedup.ignore_pairs`。
- **验证修改**：改完 `policy.json` 后运行 `bun run dedup` 与 `bun run scan` 查看分桶预览。

## 策略变更记录

- `2026-12-12`：追加排除 15 篇 `<80t` vLLM 空壳/社区/模板文档（11 篇 MkDocs `--8<--` CLI argparse 空桩：`backend/vllm/cli/bench/sweep/`、`latency.md`、`serve.md`、`throughput.md`、`chat.md`、`complete.md`、`run-batch.md`、`cli/serve.md`；3 篇 `backend/vllm/community/` 社区页；1 篇 `**/*.template.md` 命中 `device.template.md`），保留唯一技术信息文档 `backend/vllm/models/extensions/fastsafetensor.md` 与 `backend/vllm/deployment/frameworks/modal.md`。

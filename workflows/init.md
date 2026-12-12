# Workflow: `init` — Wiki 索引策展初始化（`grill-me` 访谈剧本）

当用户首次初始化 `policy.json`、或提出“重新调整索引规则 / 调优策略”时，严格按本流程执行。

## Step 0：先查事实（不给用户留查证负担）

首先在工作区根目录运行只读探查：

```bash
bun scripts/probe.ts --json
```

汇总以下实时事实后再进入分轮提问：
- 源仓 `HEAD` 与总 `.md` 篇数、总字节；
- 已知排除目录（如 `backend/localai/`、`infra/milvus/`、`extracts/` 等）现存文件数；
- 大小写重名碰撞组数（区分 `sameBlob` 与 `diffBlob`）及非排除目录样本；
- 多语言簇数、各语言标签分布、无英文对照的纯中文文档数、无英中对照的小语种数；
- 项目卡匹配数、未归属目录（`bench/`、`exp/`、`decision/`、`articles/`、`concepts/`、`ideas/`、`atoms/`）各自篇数；
- 启发式文档类型计数与 Top 超大文件（bytes + 估算 tokens）。

## 设计树与分轮原则

参考 `grilling` 技能规范：
1. 每轮只问当前前置条件已满足的 **frontier** 问题；依赖上一轮结论的问题留到下一轮。
2. 每个问题固定格式：
   - `❓ **Q<N>** - **<标题>**: <基于真实数字的现状说明与备选方案>`
   - `➡️ <默认推荐答案（使“确认/是”即可直接采纳）>`
3. 用户回复一轮后，重算下一轮 frontier；全部枝叶走完才允许落盘。

## Round 1：范围与去噪基础（Scope & Denoising Frontier）

- **Q1 多语言文档去重策略**：基于 `probe` 实查出的多语言簇与语言分布，给出方案：
  - A（推荐）：英文优先，无英文时保留中文，其余语种丢弃（`mode: "priority_fallback", priority: ["en", "zh"], drop_others: true, keep_unmarked: true`）
  - B：中英双留，其余语种丢弃（`mode: "keep_listed", priority: ["en", "zh"], drop_others: true, keep_unmarked: true`）
  - C：全部保留（`mode: "keep_all"`）
  - D：自定义优先级列表
- **Q2 大小写重名文件去重**：基于 `probe` 实查出的碰撞组数与样例，给出方案：
  - A（推荐）：同路径忽略大小写仅留 1 份，优先保留大写文件名如 `README.md`（`prefer_uppercase`）
  - B：优先保留较大文件（`prefer_larger`）
  - C：优先保留小写文件名（`prefer_lowercase`）
  - D：全部保留（`keep_all`）
- **Q3 噪声排除清单与超大文档防线**：基于 `probe` 实查到的废弃项目、上游 `changelog/`、以及 Top 超大文件，给出方案：
  - A（推荐）：排除已确认废弃/噪音目录（`backend/localai/`、`infra/milvus/`、`infra/headroom/`、`infra/orca/`、`plugin/oh-my-opencode-slim/`、`plugin/pi-cache-optimizer/`、`extracts/` 等）、排除上游 `changelog/` 与 `**/CHANGELOG.md`，并设置单文档体积上限守卫（如 `120000` bytes 进 `review`）
  - B：仅排除已知废弃目录，不设 `changelog` 和大小守卫
  - C：自定义排除 glob 与阈值
- **Q4 索引纳入边界（项目范围）**：基于 `probe` 实查的项目卡命中数与非项目目录篇数，给出方案：
  - A（推荐）：`PROJECT-CARDS.md` 项目 + 精选非项目知识目录（`bench/`、`exp/`、`decision/`、`articles/`）入 `_general`，`concepts/`/`ideas/`（未建卡部分）与 `atoms/` 暂不纳入
  - B：严格仅纳入 `PROJECT-CARDS.md` 覆盖的项目
  - C：全量纳入（含 `concepts/`、`atoms/`）

## Round 2：下游细节（基于 Round 1 答案展开）

- **Q5 非技术文档处理方式**（当 Round 1 纳入了 `bench/`/`exp/`/`decision/`/`articles/`/`upgrade` 时触发）：
  - 对 `benchmark`、`experiment`、`decision`、`research`、`upgrade` 分别选择 `digest`（推荐：仅索引人机审校的结构化摘要卡）、`index_full`（全文切分）、`review`（进人工待审）、`exclude`（排除）。
- **Q6 候选项目（`candidate`）处理**：
  - 针对 `PROJECT-CARDS.md` 中 `status: candidate` 的项目卡，决定如何归属：
    - `general`（推荐，适合“常用项目才建独立项目”原则）：保留入库，但统一归入 `_general`；日后若某项目变成高频重点，可加入 `promoted_candidates` 独立出来
    - `project`：所有候选项目都保留各自独立 `project` ID
    - `exclude`：不纳入候选项目（除非在 `promoted_candidates` 中显式列出）
- **Q7 历史临时库资产复用提示**（记录于 `reuse_hint` 供 M3 使用）：
  - 首次正式建库时，是否允许复用 `/home/g0/wiki-segmentation-tmp/` 与当前临时库中未变化文件的分片/向量缓存（推荐：仅复用 `source_sha256` 完全一致且通过校验的分片与向量，其余重算；不推荐：彻底从零全量重算）。
- **Q8 两级内容去重策略（`content_dedup`）**：
  - 剥除 YAML frontmatter 与空白差异后：同项目正文完全一致是直接 `auto_dedup` 还是进 `review`？跨项目一致是否进 `review`？SimHash + Jaccard/Containment 近似匹配阈值（如 Jaccard ≥ `0.80` 或 Containment ≥ `0.90`）是否开启 `review`？

## 落盘与即时验收

全部问题拍板后：
1. 生成 `/home/g0/zhiyi-wiki/policy.json`（严格符合 `scripts/lib/policy.ts` 的 `validatePolicy` 契约）。
2. 生成人类可读的 `/home/g0/zhiyi-wiki/POLICY.md`，逐条记录每个决策的选择、理由与生效时间。
3. 立即执行预览扫描与容错去重检查（不改任何索引库）：
   ```bash
   bun run dedup
   bun run scan
   ```
4. 向用户汇报 `scan` 的真实分桶数量、按项目分布、`dedup` 检出的重复候选对与各排除原因抽样，请用户核对边界是否符合预期。

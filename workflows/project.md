# Workflow: `project` — 项目生命周期增删闭环（`grill-me` 访谈剧本）

当用户提出「新增项目 / 升级候选项目 / 调整项目归属 / 删除或排除项目」时，严格按本流程执行。

本流程联动三层（缺一不可）：**L2 本体（`workspace.json` 的 `ontology_dir`，现为 `cache/ontology/`）→ Strata KV 槽（`wiki.slot`）→ L1 SQLite 派生索引（`wiki-search.db`）**。三者由 `scripts/ontology-sync.ts` 统一驱动，禁止手工分别修改。

## Step 0：先查事实（不给用户留查证负担）

```bash
bun run ontology -- status          # 人读报告
bun run ontology -- status --json   # 机器可读
```

必须先汇总以下实时事实，再进入分轮提问：
- L2：项目卡总数（`verified` / `candidate` 各多少）、term 总数、`runtime-context.json` 是否 `[in-sync]`；
- 哪些卡片 `source_roots` 实际匹配 **0** 篇源文档（空壳卡，必须先修）；
- 是否存在 `project_conflict`（多张卡同等特异度命中同一路径）；
- 每个 `candidate` 卡当前的实际文档量（`index_full` / `digest`）与去向（`_general` 还是已 `[promoted]`）；
- 未被任何卡覆盖的目录前缀及其篇数（新卡的候选来源）；
- Strata KV 槽 `status` / `slot` / `resetting`；
- L1 索引待办：`unchanged` / `upsert` / `reattribute` / `delete`。

## 设计树与分轮原则（沿用 `grill-me` 规范）

1. 每轮只问当前前置条件已满足的 **frontier** 问题；依赖上一轮结论的留到下一轮。
2. 每个问题固定格式：
   - `❓ **Q<N>** - **<标题>**: <基于真实数字的现状说明与备选方案>`
   - `➡️ <默认推荐答案（使「确认/是」即可直接采纳）>`
3. 用户回复一轮后，重算下一轮 frontier；全部枝叶走完才允许执行写操作。
4. 任何写操作前，**先跑 `--dry-run` 并把计划差异贴给用户确认**。

## Round 1：操作类型与证据纪律

- **Q1 本次要做哪类操作？**（由 Step 0 的真实数字给出候选）
  - A（推荐，当某 candidate 文档量已足够）：`promote <id>` —— 让候选项目独立成 `project`（不再是 `_general`）；
  - B：`new-project` —— 一次性建**新项目**（源目录/文档 + 项目卡 + 三层联动）；已有手写卡时退回 `add-card --file <path>`；
  - C：修改某卡的 `source_roots`（走 `add-card` 同源校验或直接编辑后 `sync`）；
  - D：`remove-card <id>` —— 删除项目卡并按需排除其文档；
  - E：仅 `sync` —— 本体改过、只需重新对齐 KV 槽与索引。
- **Q2 `candidate` 如何升级？**（仅当 Q1=A）
  - A（推荐）：**只写 `policy.json` 的 `promoted_candidates`**，卡片 `status` 保持 `candidate`。理由：`SCHEMA.md` §5 要求 `verified` 必须有来源证据，而 `promoted_candidates` 只表达「路由上独立」，不需要重刷 KV 槽（投影字段未变），且 L1 仅 `reattribute`、**0 次重新嵌入**。
  - B：`promote <id> --verify` —— 同时把卡片 `status` 改为 `verified`。**仅在已人工补齐 identity/alias/category 证据锚点后**使用；会改动本体投影因此需要重建 KV 槽。
  - C：放弃升级，维持 `_general`。

## Round 2：字段与去向细节（依赖 Round 1）

- **Q3 新增项目卡的字段契约**（仅当 Q1=B）：
  - `id`：小写、无空格、稳定标识；`name`：规范显示名；
  - `category`：必须是 `agents` / `models` / `inference` / `services` / `extensions` 之一；
  - `summary`：一句话说明「是什么、用来做什么」，禁止营销语与运行时可用性断言；
  - `source_roots`：**实际存在的** Wiki 相对目录（以 `/` 结尾）或文件路径；`add-card` 会报告匹配到的 `.md` 篇数，**0 篇即告警**；
  - `aliases`：仅收录已确立的官方别名/旧名/观测到的写法，不要罗列拼写错误；
  - `terms`：只在有真实检索价值时添加（配置键、命令、路由等），并附 `evidence` 行号锚点；
  - `status`：新卡默认 `candidate`；有来源证据才写 `verified`；`excluded` 不可新增。
  - ➡️ 推荐：先以 `candidate` 建卡，等证据补齐后再 `promote --verify`。
- **Q4 删除项目时文档怎么办？**（仅当 Q1=D）
  - A（推荐，项目已废弃）：`remove-card <id> --exclude-roots` —— 卡片的 `source_roots` 同时写入 `policy.json` 的 `exclude_paths`，文档彻底不再入库；
  - B（项目降级但内容仍有价值）：`remove-card <id>` —— 不加 `--exclude-roots`，文档回落到 `unmapped_action` / `_general` 路由；
  - C：暂不删除。注意：若 `PROJECT-RELATIONSHIPS.md` 仍引用该卡，命令会**直接拒绝**并列出关联行；必须先人工清理这些 `plugin_of` 等直接关系行（本体不维护成对兼容矩阵，`SCHEMA.md` §3.3）。

## 执行与验收

写操作统一走以下命令（先 `--dry-run`）：

```bash
# 新建项目：源目录/文档 + 项目卡 + 三层联动（幂等入口）
#   external-readonly（默认，源仓与他人共享）：只建卡并同步三层，禁止写源仓
#   managed（源仓归本工作区独占）：可 --scaffold 建空目录，或 --from <dir> 导入 Markdown 并本地提交
bun run ontology -- new-project <id> --name "<显示名>" --category agents|models|inference|services|extensions \
  --summary "<一句话>" [--status verified] [--alias <别名>...] [--root <source_root>...] \
  [--scaffold | --from <dir>] [--promote] --dry-run
bun run ontology -- new-project <id> --file <reviewed-card.md>   # 已写好卡片：只走 L2/L1/KV

# 候选项目独立成 project（推荐路径，0 重嵌、不刷 KV）
bun run ontology -- promote <id> --dry-run
bun run ontology -- promote <id>

# 候选项目证据补齐后正式 verified（会重建 KV 槽）
bun run ontology -- promote <id> --verify --dry-run
bun run ontology -- promote <id> --verify

# 撤销独立（回到 _general）
bun run ontology -- demote <id>

# 已有手写卡：追加 / 删除项目卡
bun run ontology -- add-card --file <draft.md>
bun run ontology -- remove-card <id> [--exclude-roots]

# 仅对齐三层（本体改过之后）
bun run ontology -- sync [--force-slot]
```

`new-project` 的 `category` 决定源目录约定（`agents→agent/<id>/`、`models→models/<id>/`、`inference→backend/<id>/`、`services→infra/<id>/`、`extensions→plugin/<id>/`）。

执行后必须复核：

```bash
bun run ontology -- status            # 三层均应 [in-sync]，Pending 全 0
bun run index -- status               # Target DB 文档/分片/向量数与源码 HEAD 对齐
```

- **L2 检查**：`runtime-context.json` 为 `[in-sync]`；卡数、term 数与预期一致；无 `No sources`、无 `Conflicts`。本体改动已自动在 `cache/` 纯本地 Git 打快照（`[L2] Cache Snap: committed ...`）。
- **Strata 检查**：`resetting: false`，且本次确实调用了 `resetWikiCache`（输出出现 `[L2] slot saved: ...`）。若本体投影未变且非 `--force-slot`，脚本会跳过重刷并明确提示——这是预期行为。
- **L1 检查**：`Pending: unchanged=<全量>, upsert=0, reattribute=0, delete=0`。
- **回滚**：L1 有 `.bak` 备份。本体改动回滚用 `git -C cache log --oneline -- ontology` 找到上一快照后 `git -C cache checkout <sha> -- ontology`（`magic-context/assets/wiki/` 已只是冻结测试样本，不参与生产回滚）。`scripts/lib/build-wiki-runtime-context.ts` 负责把 `CATEGORIES.md` + `PROJECT-CARDS.md` 编译成 `runtime-context.json`（`magic-context` 仓里的同名文件是临时符号链接，其单测在 `magic-context/packages/plugin` 跑）。

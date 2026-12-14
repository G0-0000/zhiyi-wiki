# zhiyi-wiki

Interactive human-in-the-loop curation workspace for `ctx_search` Wiki indexes — the production place where Wiki sources are curated, compiled, indexed and compressed.

Two independent Git repositories make up a deployment: the **source document repo** (`workspace.json` → `source_repo`, read-only while `source_mode` is `external-readonly`) and **this curation workspace** (skills, scripts, workflows, policy). Derived artifacts — the SQLite index and the `cache/` shard files, which contain full source text — never enter either repo: the index lives outside, `cache/` is gitignored here and tracked only by its own nested local-only Git repo (no remote). L2 ontology — the 11 production records and planner resources (`PROJECT-CARDS.md`, `runtime-context.json`, `wiki-recall-*.json/txt`, …) — lives in `cache/ontology/`, is read by `magic-context` through `wiki.asset_dir`, and is only changed through `scripts/ontology-sync.ts`; `magic-context/assets/wiki` keeps frozen test fixtures only.

## Layout

- `AGENTS.md` — Human + LLM collaboration rules & `grill-me` decision boundary
- `PROGRESS.md` — Live production baseline, completed milestones, and M5–M7 roadmap
- `workspace.json` — External repo, ontology, DB, cache, and Strata slot paths
- `policy.json` / `POLICY.md` — Curation decisions produced by `workflows/init.md`
- `cache/` — Gitignored build artifacts (~15 MB of full-text shards plus 11 production ontology & planner files), tracked only by its own local-only Git (no remote): `cache/shards/lumberchunker-v1/*.jsonl` (content-addressed source text) and `cache/ontology/` (`PROJECT-CARDS.md`, `runtime-context.json`, `wiki-recall-*`, `SCHEMA/CATEGORIES/COVERAGE/ACCEPTANCE/GENERATION-PLAN.md`)
- `workflows/` — Interactive curation workflows (`init.md`, `sync.md`, `project.md`; future `digest.md`)
- `digests/` — Structured digest cards for non-technical documents (M5)
- `plans/` — Read-only `scan` preview manifests
- `scripts/` — Deterministic Bun & Python tooling (`probe.ts`, `scan.ts`, `dedup.ts`, `index.ts`, `ontology-sync.ts`, `lumberchunker.py`, `lib/*.ts` incl. the self-hosted `build-wiki-runtime-context.ts`)
- `.agents/skills/wiki-curator/` — Project-local Agent Skill entrypoint (auto-discovered from this directory; no global symlinks)

## Commands

```bash
bun run probe   # Read-only fact audit of source_repo & ontology
bun run scan    # Evaluate policy.json against source_repo and emit plan preview
bun run dedup   # Run two-level normalized + fuzzy duplicate detection
bun run index -- status   # Inspect active/target DB and cache status
bun run ontology -- status # Audit L2 ontology, Strata KV slot, and L1 index alignment
bun run ontology -- new-project <id> --name "<name>" --category agents|models|inference|services|extensions --summary "<one line>"
bun test                  # Run TypeScript unit tests under scripts/
python3 -B -m unittest scripts/test_lumberchunker.py  # Run Python splitter unit tests
```

## Module Roadmap

- **M1**: Workspace skeleton, `AGENTS.md`, `workflows/init.md`, `probe.ts`
- **M2**: Declarative `policy.ts`, classification/dedup/attribution engine `classify.ts`, `scan.ts`, unit tests
- **M3**: Index executor (`reset` / `upsert` / `remove` / `sync`)
- **M4**: Project lifecycle closed loop — `bun run ontology -- status|new-project|promote|demote|add-card|remove-card|sync` (`scripts/lib/ontology.ts`, `scripts/ontology-sync.ts`, `workflows/project.md`)
- **M5**: Non-tech digest cards & metadata headers
- **M6**: Project-local thin Skill entrypoint (`.agents/skills/wiki-curator/`, auto-discovered, no global symlinks) + `source_mode` source-repo write guardrail + `new-project` one-shot onboarding + production ontology/compiler relocated into `cache/ontology/` and `scripts/lib/build-wiki-runtime-context.ts`
- **M7**: Shard-level semantic + lexical near-duplicate detection, deduplication, and compression

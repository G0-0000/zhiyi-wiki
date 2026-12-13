# zhiyi-wiki

Interactive human-in-the-loop curation workspace for `ctx_search` Wiki indexes.
Reads `/home/g0/wiki-sources` and `/home/g0/magic-context/magic-context/assets/wiki` strictly read-only.

## Layout

- `AGENTS.md` — Human + LLM collaboration rules & `grill-me` decision boundary
- `PROGRESS.md` — Live production baseline, completed milestones, and M4–M6 roadmap
- `workspace.json` — External repo, ontology, DB, cache, and Strata slot paths
- `policy.json` / `POLICY.md` — Curation decisions produced by `workflows/init.md`
- `workflows/` — Interactive curation workflows (`init.md`, `sync.md`, `project.md`; future `digest.md`)
- `digests/` — Structured digest cards for non-technical documents (M5)
- `plans/` — Read-only `scan` preview manifests
- `scripts/` — Deterministic Bun & Python tooling (`probe.ts`, `scan.ts`, `dedup.ts`, `index.ts`, `ontology-sync.ts`, `lumberchunker.py`, `lib/*.ts`)

## Commands

```bash
bun run probe   # Read-only fact audit of source_repo & ontology
bun run scan    # Evaluate policy.json against source_repo and emit plan preview
bun run dedup   # Run two-level normalized + fuzzy duplicate detection
bun run index -- status   # Inspect active/target DB and cache status
bun run ontology -- status # Audit L2 ontology, Strata KV slot, and L1 index alignment
bun test                  # Run TypeScript unit tests under scripts/
python3 -B -m unittest scripts/test_lumberchunker.py  # Run Python splitter unit tests
```

## Module Roadmap

- **M1**: Workspace skeleton, `AGENTS.md`, `workflows/init.md`, `probe.ts`
- **M2**: Declarative `policy.ts`, classification/dedup/attribution engine `classify.ts`, `scan.ts`, unit tests
- **M3**: Index executor (`reset` / `upsert` / `remove` / `sync`)
- **M4**: Project lifecycle closed loop — `bun run ontology -- status|promote|demote|add-card|remove-card|sync` (`scripts/lib/ontology.ts`, `scripts/ontology-sync.ts`, `workflows/project.md`)
- **M5**: Non-tech digest cards & metadata headers
- **M6**: Thin Skill entrypoint & low-frequency drift check
- **M7**: Shard-level semantic + lexical near-duplicate detection, deduplication, and compression

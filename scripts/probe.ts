import {
  inferContentLanguage,
  matchesAny,
  matchProject,
  parseLanguageInfo,
  resolveCaseCollisions,
} from "./lib/classify";
import {
  getHeadCommit,
  isDirty,
  listMarkdownBlobs,
  loadActiveIndexSummary,
  loadProjectCards,
  loadWorkspace,
  readBlobsPrefix,
  WORKSPACE_ROOT,
  type GitEntry,
} from "./lib/workspace";

const KNOWN_EXCLUDED_DIRS = [
  "backend/localai/",
  "infra/milvus/",
  "infra/headroom/",
  "infra/orca/",
  "plugin/oh-my-opencode-slim/",
  "plugin/pi-cache-optimizer/",
  "extracts/",
];

function heuristicDocType(relPath: string): string {
  const lower = relPath.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  if (lower.includes("/changelog/") || base === "changelog.md") return "changelog";
  if (base.includes("upgrade") || base.includes("release")) return "upgrade";
  if (lower.startsWith("bench/")) return "benchmark";
  if (lower.startsWith("exp/")) return "experiment";
  if (lower.startsWith("decision/")) return "decision";
  if (
    lower.startsWith("articles/") ||
    lower.startsWith("concepts/") ||
    lower.startsWith("ideas/")
  ) {
    return "research";
  }
  if (lower.startsWith("atoms/")) return "atom";
  return "tech";
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function main() {
  const args = new Set(Bun.argv.slice(2));
  const jsonOut = args.has("--json");

  const ws = loadWorkspace(WORKSPACE_ROOT);
  const head = getHeadCommit(ws.source_repo);
  const dirty = isDirty(ws.source_repo);
  const entries = listMarkdownBlobs(ws.source_repo, head);
  const cards = loadProjectCards(ws.ontology_dir);
  const activeDb = loadActiveIndexSummary(ws.active_index_path);

  const totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  const topDirStats = new Map<string, { count: number; bytes: number }>();
  for (const e of entries) {
    const slash = e.path.indexOf("/");
    const top = slash === -1 ? "(root)" : `${e.path.slice(0, slash)}/`;
    const cur = topDirStats.get(top) ?? { count: 0, bytes: 0 };
    cur.count++;
    cur.bytes += e.bytes;
    topDirStats.set(top, cur);
  }

  // Known exclusions census
  const knownExcluded: Array<{ prefix: string; count: number; bytes: number }> = [];
  for (const prefix of KNOWN_EXCLUDED_DIRS) {
    let count = 0;
    let bytes = 0;
    for (const e of entries) {
      if (e.path.startsWith(prefix)) {
        count++;
        bytes += e.bytes;
      }
    }
    if (count > 0) knownExcluded.push({ prefix, count, bytes });
  }

  // Project card attribution across all non-excluded-prefix entries (and raw all entries)
  let verifiedMatched = 0;
  let candidateMatched = 0;
  let unmappedNonExcluded = 0;
  let conflicts = 0;
  const unmappedByTopDir = new Map<string, number>();
  const conflictSamples: Array<{ path: string; candidates: string[] }> = [];
  const matchedProjects = new Set<string>();

  for (const e of entries) {
    if (matchesAny(e.path, KNOWN_EXCLUDED_DIRS)) continue;
    const m = matchProject(e.path, cards, "project");
    if (m.status === "matched") {
      matchedProjects.add(m.project);
      if (m.cardStatus === "verified") verifiedMatched++;
      else candidateMatched++;
    } else if (m.status === "conflict") {
      conflicts++;
      if (conflictSamples.length < 10) {
        conflictSamples.push({
          path: e.path,
          candidates: m.candidates.map((c) => `${c.project}(${c.root})`),
        });
      }
    } else {
      unmappedNonExcluded++;
      const slash = e.path.indexOf("/");
      const top = slash === -1 ? "(root)" : `${e.path.slice(0, slash)}/`;
      unmappedByTopDir.set(top, (unmappedByTopDir.get(top) ?? 0) + 1);
    }
  }

  // Case collisions
  const caseAll = resolveCaseCollisions(entries, "prefer_uppercase");
  const activeEntries = entries.filter((e) => !matchesAny(e.path, KNOWN_EXCLUDED_DIRS));
  const caseActive = resolveCaseCollisions(activeEntries, "prefer_uppercase");

  const splitCaseGroups = (groups: typeof caseAll.groups) => ({
    totalGroups: groups.length,
    sameBlobGroups: groups.filter((g) => g.allSameBlob).length,
    diffBlobGroups: groups.filter((g) => !g.allSameBlob).length,
    samples: groups.slice(0, 10).map((g) => ({
      winner: g.winner.path,
      losers: g.losers.map((l) => l.path),
      sameBlob: g.allSameBlob,
    })),
  });

  // Multilingual census (using case-collapsed active entries + full entries)
  const langClustersMap = new Map<string, Array<{ entry: GitEntry; info: ReturnType<typeof parseLanguageInfo> }>>();
  const taggedHistogram = new Map<string, number>();
  for (const entry of caseAll.kept) {
    const info = parseLanguageInfo(entry.path);
    if (info.lang) {
      taggedHistogram.set(info.lang, (taggedHistogram.get(info.lang) ?? 0) + 1);
    }
    const list = langClustersMap.get(info.clusterKey);
    if (list) list.push({ entry, info });
    else langClustersMap.set(info.clusterKey, [{ entry, info }]);
  }

  const unmarkedInClusters: GitEntry[] = [];
  for (const members of langClustersMap.values()) {
    if (members.length <= 1) continue;
    for (const m of members) {
      if (m.info.lang === null) unmarkedInClusters.push(m.entry);
    }
  }
  const prefixes = readBlobsPrefix(
    ws.source_repo,
    unmarkedInClusters.map((e) => e.oid),
    4096,
  );

  const multiClusters: Array<{
    clusterKey: string;
    excludedDir: boolean;
    members: Array<{ path: string; lang: string; pattern: string }>;
  }> = [];
  const soloNonEnZh: Array<{ path: string; lang: string; excludedDir: boolean }> = [];
  const soloZh: Array<{ path: string; excludedDir: boolean }> = [];

  for (const [clusterKey, members] of langClustersMap) {
    const excludedDir = members.every((m) => matchesAny(m.entry.path, KNOWN_EXCLUDED_DIRS));
    if (members.length === 1) {
      const m = members[0]!;
      if (m.info.lang === "zh") {
        soloZh.push({ path: m.entry.path, excludedDir });
      } else if (m.info.lang && m.info.lang !== "en") {
        soloNonEnZh.push({ path: m.entry.path, lang: m.info.lang, excludedDir });
      }
      continue;
    }
    multiClusters.push({
      clusterKey,
      excludedDir,
      members: members.map((m) => {
        let lang = m.info.lang;
        if (!lang) {
          const buf = prefixes.get(m.entry.oid);
          lang = buf ? inferContentLanguage(buf) : "en";
        }
        return { path: m.entry.path, lang, pattern: m.info.pattern };
      }),
    });
  }

  // Doc-type heuristic census (on case-collapsed non-excluded entries)
  const docTypeCounts = new Map<string, { count: number; bytes: number }>();
  for (const e of caseActive.kept) {
    const dt = heuristicDocType(e.path);
    const cur = docTypeCounts.get(dt) ?? { count: 0, bytes: 0 };
    cur.count++;
    cur.bytes += e.bytes;
    docTypeCounts.set(dt, cur);
  }

  // Largest files (exclude known-excluded dirs + full)
  const topLargestAll = [...entries]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 20)
    .map((e) => ({
      path: e.path,
      bytes: e.bytes,
      approxTokens: Math.ceil(e.bytes / 3.5),
      excludedDir: matchesAny(e.path, KNOWN_EXCLUDED_DIRS),
    }));

  const report = {
    source_repo: ws.source_repo,
    head,
    dirty,
    total_md_files: entries.length,
    total_md_bytes: totalBytes,
    top_dirs: [...topDirStats.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([dir, stats]) => ({ dir, ...stats })),
    active_index: activeDb,
    project_cards: {
      total_cards: cards.length,
      verified_cards: cards.filter((c) => c.status === "verified").length,
      candidate_cards: cards.filter((c) => c.status === "candidate").length,
      matched_projects_in_repo: matchedProjects.size,
      docs_matched_verified: verifiedMatched,
      docs_matched_candidate: candidateMatched,
      docs_unmapped_non_excluded: unmappedNonExcluded,
      conflicts,
      conflictSamples,
      unmapped_by_top_dir: [...unmappedByTopDir.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([dir, count]) => ({ dir, count })),
    },
    known_excluded_dirs: {
      total_docs: knownExcluded.reduce((s, d) => s + d.count, 0),
      dirs: knownExcluded,
    },
    case_collisions: {
      all_repo: splitCaseGroups(caseAll.groups),
      non_excluded: splitCaseGroups(caseActive.groups),
    },
    multilingual: {
      tagged_lang_histogram: Object.fromEntries(
        [...taggedHistogram.entries()].sort((a, b) => b[1] - a[1]),
      ),
      multi_clusters_total: multiClusters.length,
      multi_clusters_non_excluded: multiClusters.filter((c) => !c.excludedDir).length,
      multi_cluster_docs_non_excluded: multiClusters
        .filter((c) => !c.excludedDir)
        .reduce((s, c) => s + c.members.length, 0),
      solo_zh_non_excluded: soloZh.filter((x) => !x.excludedDir).length,
      solo_zh_samples: soloZh.filter((x) => !x.excludedDir).slice(0, 10).map((x) => x.path),
      solo_non_en_zh_non_excluded: soloNonEnZh.filter((x) => !x.excludedDir).length,
      solo_non_en_zh_samples: soloNonEnZh.filter((x) => !x.excludedDir).slice(0, 10),
      cluster_samples_non_excluded: multiClusters.filter((c) => !c.excludedDir).slice(0, 10),
    },
    doc_types_non_excluded_case_collapsed: [...docTypeCounts.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([type, stats]) => ({ type, ...stats })),
    largest_files_top20: topLargestAll,
  };

  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`=== zhiyi-wiki probe ===`);
  console.log(`Source: ${report.source_repo} @ ${report.head.slice(0, 12)} (dirty=${String(dirty.dirty)})`);
  console.log(`Total .md blobs: ${report.total_md_files} (${fmtBytes(report.total_md_bytes)})`);
  if (activeDb) {
    console.log(
      `Active DB (${activeDb.path}): ${activeDb.docs} docs, ${activeDb.shards} shards, ${activeDb.projects} projects`,
    );
  } else {
    console.log(`Active DB: (none at ${ws.active_index_path})`);
  }

  console.log(`\n[1] Known Excluded Dirs (${report.known_excluded_dirs.total_docs} docs):`);
  for (const d of report.known_excluded_dirs.dirs) {
    console.log(`  - ${d.prefix}: ${d.count} docs (${fmtBytes(d.bytes)})`);
  }

  console.log(`\n[2] Project Attribution (after excluding known dirs):`);
  console.log(
    `  - Cards: ${report.project_cards.total_cards} (verified=${report.project_cards.verified_cards}, candidate=${report.project_cards.candidate_cards})`,
  );
  console.log(
    `  - Matched: verified=${verifiedMatched}, candidate=${candidateMatched}, conflicts=${conflicts}, unmapped=${unmappedNonExcluded}`,
  );
  for (const u of report.project_cards.unmapped_by_top_dir) {
    console.log(`    * unmapped ${u.dir}: ${u.count}`);
  }

  console.log(`\n[3] Case-Insensitive Collisions:`);
  console.log(
    `  - Whole repo: ${report.case_collisions.all_repo.totalGroups} groups (sameBlob=${report.case_collisions.all_repo.sameBlobGroups}, diffBlob=${report.case_collisions.all_repo.diffBlobGroups})`,
  );
  console.log(
    `  - Non-excluded: ${report.case_collisions.non_excluded.totalGroups} groups (sameBlob=${report.case_collisions.non_excluded.sameBlobGroups}, diffBlob=${report.case_collisions.non_excluded.diffBlobGroups})`,
  );
  for (const s of report.case_collisions.non_excluded.samples.slice(0, 5)) {
    console.log(`    * keep ${s.winner} | drop ${s.losers.join(", ")} (sameBlob=${String(s.sameBlob)})`);
  }

  console.log(`\n[4] Multilingual Census (case-collapsed):`);
  console.log(
    `  - Tagged files by lang: ${Object.entries(report.multilingual.tagged_lang_histogram)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")}`,
  );
  console.log(
    `  - Multi-lang clusters (non-excluded): ${report.multilingual.multi_clusters_non_excluded} clusters (${report.multilingual.multi_cluster_docs_non_excluded} files)`,
  );
  console.log(`  - Solo zh files (no English sibling, non-excluded): ${report.multilingual.solo_zh_non_excluded}`);
  console.log(
    `  - Solo non-en/zh tagged files (non-excluded): ${report.multilingual.solo_non_en_zh_non_excluded}`,
  );
  for (const c of report.multilingual.cluster_samples_non_excluded.slice(0, 5)) {
    console.log(
      `    * cluster ${c.clusterKey}: ${c.members.map((m) => `${m.lang}:${m.path}`).join(" | ")}`,
    );
  }

  console.log(`\n[5] Document-Type Census (non-excluded, case-collapsed):`);
  for (const row of report.doc_types_non_excluded_case_collapsed) {
    console.log(`  - ${row.type}: ${row.count} docs (${fmtBytes(row.bytes)})`);
  }

  console.log(`\n[6] Top-10 Largest Files:`);
  for (const f of report.largest_files_top20.slice(0, 10)) {
    console.log(
      `  - ${fmtBytes(f.bytes)} (~${f.approxTokens} tok) ${f.path}${f.excludedDir ? " [excluded-dir]" : ""}`,
    );
  }
}

main();

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  evaluateCorpus,
  inferContentLanguage,
  matchesAny,
  parseLanguageInfo,
  resolveCaseCollisions,
  summarizeDecisions,
  type EvaluatedDoc,
} from "./lib/classify";
import { findContentDuplicates, type ContentDedupResult } from "./lib/dedup";
import { loadPolicy, type ContentDedupPolicy, type CuratorPolicy } from "./lib/policy";
import {
  diffMarkdownSince,
  getHeadCommit,
  listMarkdownBlobs,
  loadProjectCards,
  loadWorkspace,
  readBlobsPrefix,
  WORKSPACE_ROOT,
  type GitDiffItem,
  type GitEntry,
  type WorkspaceConfig,
} from "./lib/workspace";

export const DEFAULT_DEDUP_CFG: ContentDedupPolicy = {
  enabled: true,
  strip_frontmatter: true,
  exact_same_project_action: "auto_dedup",
  exact_cross_project_action: "review",
  fuzzy_enabled: true,
  min_norm_bytes: 300,
  simhash_max_hamming: 10,
  jaccard_threshold: 0.8,
  containment_threshold: 0.9,
  fuzzy_action: "review",
  ignore_pairs: [],
};

export function analyzeFullRepo(
  ws: WorkspaceConfig,
  policy: CuratorPolicy,
  options: { forceDedup?: boolean } = {},
) {
  const head = getHeadCommit(ws.source_repo);
  const entries = listMarkdownBlobs(ws.source_repo, head);
  const cards = loadProjectCards(ws.ontology_dir);

  const nonExcluded = entries.filter((e) => !matchesAny(e.path, policy.exclude_paths));
  const caseRes = resolveCaseCollisions(nonExcluded, policy.case_collision.mode);
  const byCluster = new Map<string, Array<{ entry: GitEntry; lang: string | null }>>();
  for (const e of caseRes.kept) {
    const info = parseLanguageInfo(e.path);
    const list = byCluster.get(info.clusterKey);
    if (list) list.push({ entry: e, lang: info.lang });
    else byCluster.set(info.clusterKey, [{ entry: e, lang: info.lang }]);
  }
  const needLangPrefix: GitEntry[] = [];
  for (const members of byCluster.values()) {
    if (members.length <= 1) continue;
    for (const m of members) {
      if (m.lang === null) needLangPrefix.push(m.entry);
    }
  }
  const prefixes = readBlobsPrefix(
    ws.source_repo,
    needLangPrefix.map((e) => e.oid),
    4096,
  );
  const langCache = new Map<string, "zh" | "en">();
  const contentLangLookup = (entry: GitEntry): "zh" | "en" => {
    const cached = langCache.get(entry.oid);
    if (cached) return cached;
    const buf = prefixes.get(entry.oid);
    const inferred = buf ? inferContentLanguage(buf) : "en";
    langCache.set(entry.oid, inferred);
    return inferred;
  };

  const fullEval = evaluateCorpus({
    entries,
    policy,
    cards,
    contentLangLookup,
  });

  let dedupRes: ContentDedupResult | null = null;
  let activeScanned = 0;
  const dedupCfg = policy.content_dedup ?? (options.forceDedup ? DEFAULT_DEDUP_CFG : undefined);
  if (dedupCfg && (dedupCfg.enabled || options.forceDedup)) {
    const effectiveCfg = options.forceDedup ? { ...dedupCfg, enabled: true } : dedupCfg;
    const active = fullEval.decisions.filter(
      (d) => d.bucket === "index_full" || d.bucket === "digest" || d.bucket === "review",
    );
    activeScanned = active.length;
    const bodyPrefixes = readBlobsPrefix(
      ws.source_repo,
      active.map((d) => d.oid),
      65536,
    );
    const decoder = new TextDecoder("utf-8", { fatal: false });
    dedupRes = findContentDuplicates(
      active.map((d) => ({
        path: d.path,
        oid: d.oid,
        bytes: d.bytes,
        project: d.project,
        text: decoder.decode(bodyPrefixes.get(d.oid) ?? new Uint8Array()),
      })),
      effectiveCfg,
    );

    if (dedupRes.autoDropped.size > 0) {
      fullEval.decisions = fullEval.decisions.map((d) => {
        const drop = dedupRes!.autoDropped.get(d.path);
        if (!drop) return d;
        return {
          ...d,
          bucket: "exclude",
          reason: "content_dedup_exact",
          detail: `winner=${drop.winner} normSha=${drop.normSha.slice(0, 12)}`,
        };
      });
      fullEval.counts = summarizeDecisions(fullEval.decisions);
    }
  }

  return { head, fullEval, dedupRes, activeScanned };
}

interface CliArgs {
  policyPath: string;
  since?: string;
  outPath?: string;
  json: boolean;
  noWrite: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let policyPath = join(WORKSPACE_ROOT, "policy.json");
  let since: string | undefined;
  let outPath: string | undefined;
  let json = false;
  let noWrite = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--policy") {
      const v = argv[++i];
      if (!v) throw new Error("--policy requires a path");
      policyPath = resolve(v);
    } else if (arg === "--since") {
      const v = argv[++i];
      if (!v) throw new Error("--since requires a commit");
      since = v;
    } else if (arg === "--out") {
      const v = argv[++i];
      if (!v) throw new Error("--out requires a path");
      outPath = resolve(v);
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--no-write") {
      noWrite = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { policyPath, since, outPath, json, noWrite };
}

function formatStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function main() {
  const args = parseArgs(Bun.argv.slice(2));
  const ws = loadWorkspace(WORKSPACE_ROOT);
  const policy = loadPolicy(args.policyPath);
  const policySha256 = createHash("sha256").update(readFileSync(args.policyPath)).digest("hex");

  const { head, fullEval, dedupRes } = analyzeFullRepo(ws, policy);
  const decisionByPath = new Map<string, EvaluatedDoc>(
    fullEval.decisions.map((d) => [d.path, d]),
  );

  let diffItems: GitDiffItem[] | null = null;
  let scopedDecisions = fullEval.decisions;
  let deletedPaths: string[] = [];
  let renamedPaths: Array<{ oldPath: string; newPath: string; decision?: EvaluatedDoc }> = [];

  if (args.since) {
    diffItems = diffMarkdownSince(ws.source_repo, args.since, head);
    const changedTargets = new Set<string>();
    for (const item of diffItems) {
      if (item.status === "D") {
        deletedPaths.push(item.path);
      } else if (item.status === "R" && item.oldPath) {
        renamedPaths.push({
          oldPath: item.oldPath,
          newPath: item.path,
          decision: decisionByPath.get(item.path),
        });
        changedTargets.add(item.path);
      } else {
        changedTargets.add(item.path);
      }
    }
    scopedDecisions = fullEval.decisions.filter((d) => changedTargets.has(d.path));
  }

  const buckets = {
    index_full: scopedDecisions.filter((d) => d.bucket === "index_full"),
    digest: scopedDecisions.filter((d) => d.bucket === "digest"),
    review: scopedDecisions.filter((d) => d.bucket === "review"),
    exclude: scopedDecisions.filter((d) => d.bucket === "exclude"),
  };

  const plan = {
    schemaVersion: 1,
    generated_at: new Date().toISOString(),
    source_repo: ws.source_repo,
    commit: head,
    since: args.since ?? null,
    policy_path: args.policyPath,
    policy_sha256: policySha256,
    full_summary: fullEval.counts,
    scoped_summary: args.since
      ? {
          diff_items: diffItems!.length,
          deleted: deletedPaths.length,
          renamed: renamedPaths.length,
          index_full: buckets.index_full.length,
          digest: buckets.digest.length,
          review: buckets.review.length,
          exclude: buckets.exclude.length,
        }
      : null,
    dedup_review: dedupRes
      ? {
          exact_groups: dedupRes.reviewExactGroups,
          fuzzy_pairs: dedupRes.fuzzyPairs,
        }
      : null,
    actions: {
      index_full: buckets.index_full,
      digest: buckets.digest,
      review: buckets.review,
      exclude: buckets.exclude,
      delete: deletedPaths,
      rename: renamedPaths,
    },
  };

  let writtenPath: string | null = null;
  if (!args.noWrite) {
    const tag = args.since ? `since-${head.slice(0, 7)}` : "full";
    const dest = args.outPath ?? join(WORKSPACE_ROOT, "plans", `${formatStamp()}-${tag}.json`);
    mkdirSync(join(WORKSPACE_ROOT, "plans"), { recursive: true });
    writeFileSync(dest, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
    writtenPath = dest;
  }

  if (args.json) {
    console.log(JSON.stringify({ written_plan: writtenPath, ...plan }, null, 2));
    return;
  }

  console.log(`=== zhiyi-wiki scan ===`);
  console.log(`Commit: ${head.slice(0, 12)}${args.since ? ` (since ${args.since})` : " (full tree)"}`);
  console.log(`Policy: ${args.policyPath} (sha256=${policySha256.slice(0, 12)})`);
  if (writtenPath) console.log(`Plan saved: ${writtenPath}`);

  const c = fullEval.counts;
  console.log(
    `\nFull Tree Summary (total=${c.total}): index_full=${c.index_full}, digest=${c.digest}, review=${c.review}, exclude=${c.exclude}`,
  );
  if (plan.scoped_summary) {
    const s = plan.scoped_summary;
    console.log(
      `Incremental Scope (${s.diff_items} diff items): index_full=${s.index_full}, digest=${s.digest}, review=${s.review}, exclude=${s.exclude}, delete=${s.deleted}, rename=${s.renamed}`,
    );
  }

  console.log(`\nBy DocType (after case+lang dedup):`);
  for (const [dt, n] of Object.entries(c.byDocType).sort((a, b) => b[1] - a[1])) {
    console.log(`  - ${dt}: ${n}`);
  }

  console.log(`\nBy Project (index_full + digest):`);
  for (const [p, n] of Object.entries(c.byProject).sort((a, b) => b[1] - a[1])) {
    console.log(`  - ${p}: ${n}`);
  }

  console.log(`\nBy Reason (Top-5 samples each):`);
  const byReason = new Map<string, EvaluatedDoc[]>();
  for (const d of scopedDecisions) {
    const list = byReason.get(d.reason);
    if (list) list.push(d);
    else byReason.set(d.reason, [d]);
  }
  for (const [reason, list] of [...byReason.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  - ${reason}: ${list.length}`);
    if (reason === "accepted") continue;
    for (const sample of list.slice(0, 5)) {
      console.log(
        `      * [${sample.bucket}] ${sample.path}${sample.detail ? ` (${sample.detail})` : ""}`,
      );
    }
  }

  if (dedupRes && (dedupRes.reviewExactGroups.length > 0 || dedupRes.fuzzyPairs.length > 0)) {
    console.log(
      `\n[Content Dedup Review] exact_review=${dedupRes.reviewExactGroups.length}, fuzzy_pairs=${dedupRes.fuzzyPairs.length}:`,
    );
    for (const g of dedupRes.reviewExactGroups.slice(0, 5)) {
      console.log(`  * [L1 exact] ${g.members.map((m) => `${m.path} [${m.project ?? "-"}]`).join(" == ")}`);
    }
    for (const p of dedupRes.fuzzyPairs.slice(0, 10)) {
      console.log(
        `  * [L2 fuzzy jac=${(p.jaccard * 100).toFixed(1)}% cont=${(p.containment * 100).toFixed(1)}%] ${p.a} [${p.projectA ?? "-"}] <-> ${p.b} [${p.projectB ?? "-"}]`,
      );
    }
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

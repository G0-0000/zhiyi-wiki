import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { matchProject, matchesAny } from "./lib/classify";
import {
  countTokensBatch,
  discoverRunsMatches,
  inspectResplitBatch,
  loadCachedShards,
  resplitSeedBatch,
  seedShardCacheFromDb,
  segmentBatch,
  shardCachePath,
  snapshotLocalCacheRepo,
  SPLITTER_VERSION,
  type CacheSnapshotResult,
  type ResplitSeedJob,
} from "./lib/chunker";
import {
  deleteDocuments,
  deleteProject,
  insertDocumentShards,
  readDbDocInventory,
  readReusableShardsFromDb,
  readReusableVectorsFromDb,
  sha256Hex,
  stageAndSwapDb,
  updateDocumentProjectMeta,
  updateIndexMetadata,
  type ReusableVectorEntry,
  type ShardRow,
  type VectorRecord,
} from "./lib/index-db";
import { loadPolicy, type CuratorPolicy } from "./lib/policy";
import {
  createWikiEmbedder,
  resolveRuntimeConnections,
  type RuntimeConnections,
} from "./lib/runtime-bridge";
import {
  getHeadCommit,
  gitRun,
  loadActiveIndexSummary,
  loadProjectCards,
  loadWorkspace,
  readBlobsFull,
  WORKSPACE_ROOT,
  type ProjectCardMeta,
  type WorkspaceConfig,
} from "./lib/workspace";
import { analyzeFullRepo } from "./scan";

const DEFAULT_RUNS_DIR = "/home/g0/wiki-segmentation-tmp/runs";
const DEFAULT_MAX_SPAN_TOKENS = 800;

interface ParsedCli {
  subcommand: string;
  dbPath?: string;
  policyPath: string;
  runsDir: string;
  maxSpanTokens: number;
  project?: string;
  files: string[];
  positionals: string[];
  limit?: number;
  dryRun: boolean;
  force: boolean;
  noReuse: boolean;
  workingTree: boolean;
  backup: boolean;
  allowActive: boolean;
  json: boolean;
}

function parseCli(argv: string[]): ParsedCli {
  const subcommand = argv[0];
  if (!subcommand) {
    throw new Error(
      "Usage: bun scripts/index.ts <status|reset|sync|upsert|remove|seed-runs> [options]",
    );
  }
  const res: ParsedCli = {
    subcommand,
    policyPath: join(WORKSPACE_ROOT, "policy.json"),
    runsDir: DEFAULT_RUNS_DIR,
    maxSpanTokens: DEFAULT_MAX_SPAN_TOKENS,
    files: [],
    positionals: [],
    dryRun: false,
    force: false,
    noReuse: false,
    workingTree: false,
    backup: false,
    allowActive: false,
    json: false,
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--db") {
      const v = argv[++i];
      if (!v) throw new Error("--db requires a path");
      res.dbPath = resolve(v);
    } else if (arg === "--policy") {
      const v = argv[++i];
      if (!v) throw new Error("--policy requires a path");
      res.policyPath = resolve(v);
    } else if (arg === "--runs-dir") {
      const v = argv[++i];
      if (!v) throw new Error("--runs-dir requires a directory path");
      res.runsDir = resolve(v);
    } else if (arg === "--max-span-tokens") {
      const v = argv[++i];
      const n = v ? Number.parseInt(v, 10) : Number.NaN;
      if (!Number.isSafeInteger(n) || n <= 0) {
        throw new Error("--max-span-tokens requires a positive integer");
      }
      res.maxSpanTokens = n;
    } else if (arg === "--project") {
      const v = argv[++i];
      if (!v) throw new Error("--project requires a project ID");
      res.project = v;
    } else if (arg === "--file") {
      const v = argv[++i];
      if (!v) throw new Error("--file requires a relative path");
      res.files.push(v);
    } else if (arg === "--limit") {
      const v = argv[++i];
      const n = v ? Number.parseInt(v, 10) : Number.NaN;
      if (!Number.isSafeInteger(n) || n <= 0) {
        throw new Error("--limit requires a positive integer");
      }
      res.limit = n;
    } else if (arg === "--dry-run") {
      res.dryRun = true;
    } else if (arg === "--force") {
      res.force = true;
    } else if (arg === "--no-reuse") {
      res.noReuse = true;
    } else if (arg === "--working-tree") {
      res.workingTree = true;
    } else if (arg === "--backup") {
      res.backup = true;
    } else if (arg === "--allow-active") {
      res.allowActive = true;
    } else if (arg === "--json") {
      res.json = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      res.positionals.push(arg);
    }
  }
  return res;
}

function resolveTargetDbPath(ws: WorkspaceConfig, cli: ParsedCli, isWrite: boolean): string {
  const target = cli.dbPath ?? ws.target_index_path;
  if (isWrite && !cli.allowActive) {
    const norm = (p: string) => (existsSync(p) ? realpathSync(p) : resolve(p));
    if (norm(target) === norm(ws.active_index_path)) {
      throw new Error(
        `Refusing to write directly to active_index_path (${ws.active_index_path}); build to target_index_path or pass --allow-active explicitly`,
      );
    }
  }
  return target;
}

/**
 * Best-effort local-only snapshot of `cache/shards`. Never fatal: a broken or
 * missing cache repo must not fail an index build that already succeeded.
 */
function trySnapshotCache(cacheDir: string, message: string): void {
  try {
    const res = snapshotLocalCacheRepo(cacheDir, message);
    if (res.status === "committed") {
      console.log(`Cache Snap: committed ${res.commit} (${res.changedFiles} file(s))`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Cache Snap: warning (non-fatal): ${msg}`);
  }
}

interface SourceDocInput {
  sourcePath: string;
  project: string;
  category: string | null;
  sourceBytes: Uint8Array;
  sourceSha256: string;
}

interface PreparedDoc extends SourceDocInput {
  rows: ShardRow[];
  jsonlSha256: string;
  vectors: VectorRecord[];
}

interface IngestPrepStats {
  totalInput: number;
  skippedEmpty: number;
  seededFromDbs: number;
  shardCacheHits: number;
  segmentedDocs: number;
  reusedVectors: number;
  embeddedVectors: number;
}

async function prepareDocumentsForIngest(opts: {
  docs: readonly SourceDocInput[];
  ws: WorkspaceConfig;
  conn: RuntimeConnections;
  reuse: boolean;
  reuseDbPaths: readonly string[];
}): Promise<{ prepared: PreparedDoc[]; stats: IngestPrepStats }> {
  const { docs, ws, conn, reuse, reuseDbPaths } = opts;
  const stats: IngestPrepStats = {
    totalInput: docs.length,
    skippedEmpty: 0,
    seededFromDbs: 0,
    shardCacheHits: 0,
    segmentedDocs: 0,
    reusedVectors: 0,
    embeddedVectors: 0,
  };

  const nonEmpty = docs.filter((d) => {
    if (d.sourceBytes.length === 0) {
      stats.skippedEmpty++;
      return false;
    }
    return true;
  });

  if (reuse) {
    const seenDbs = new Set<string>();
    for (const dbPath of reuseDbPaths) {
      if (!dbPath || !existsSync(dbPath) || seenDbs.has(dbPath)) continue;
      seenDbs.add(dbPath);
      const seeded = seedShardCacheFromDb(dbPath, ws.cache_dir);
      stats.seededFromDbs += seeded.imported;
    }
  }

  const uncached: SourceDocInput[] = [];
  const cachedMap = new Map<string, { rows: ShardRow[]; jsonlSha256: string }>();

  for (const doc of nonEmpty) {
    if (reuse) {
      const hit = loadCachedShards(ws.cache_dir, doc.sourceSha256, doc.sourceBytes);
      if (hit) {
        stats.shardCacheHits++;
        cachedMap.set(doc.sourcePath, { rows: hit.rows, jsonlSha256: hit.jsonlSha256 });
        continue;
      }
    }
    uncached.push(doc);
  }

  if (uncached.length > 0) {
    stats.segmentedDocs = uncached.length;
    let done = 0;
    await segmentBatch(
      uncached.map((d) => ({
        sourcePath: d.sourcePath,
        sourceSha256: d.sourceSha256,
        sourceBytes: d.sourceBytes,
      })),
      {
        cacheDir: ws.cache_dir,
        strataBaseUrl: conn.strata.baseUrl,
        strataModel: conn.strata.model,
        strataApiKey: conn.strata.apiKey,
        onProgress: (ev) => {
          done++;
          if (ev.status !== "cached") {
            console.error(
              `[segment ${done}/${uncached.length}] ${ev.status} ${ev.source_path} (shards=${ev.shards ?? 0}, llm=${ev.llm_calls ?? 0})`,
            );
          }
        },
      },
    );

    for (const doc of uncached) {
      const loaded = loadCachedShards(ws.cache_dir, doc.sourceSha256, doc.sourceBytes);
      if (!loaded) {
        throw new Error(`Missing cached shards after segmentation for ${doc.sourcePath}`);
      }
      cachedMap.set(doc.sourcePath, { rows: loaded.rows, jsonlSha256: loaded.jsonlSha256 });
    }
  }

  // Load reusable vectors by content_sha256
  const reusableVecs = new Map<string, ReusableVectorEntry>();
  if (reuse) {
    const seenDbs = new Set<string>();
    for (const dbPath of reuseDbPaths) {
      if (!dbPath || !existsSync(dbPath) || seenDbs.has(dbPath)) continue;
      seenDbs.add(dbPath);
      const dbVecs = readReusableVectorsFromDb(dbPath, conn.embedding.embeddingModelId);
      for (const [sha, entry] of dbVecs) {
        if (!reusableVecs.has(sha)) reusableVecs.set(sha, entry);
      }
    }
  }

  const missingTexts = new Map<string, string>();
  for (const doc of nonEmpty) {
    const seg = cachedMap.get(doc.sourcePath)!;
    for (const row of seg.rows) {
      const csha = sha256Hex(row.text);
      if (!reusableVecs.has(csha) && !missingTexts.has(csha)) {
        missingTexts.set(csha, row.text);
      }
    }
  }

  const freshVecs = new Map<
    string,
    { vector: Float32Array; dimensions: number; inputMetadata: string }
  >();
  if (missingTexts.size > 0) {
    const entries = [...missingTexts.entries()];
    const embedder = await createWikiEmbedder(ws, conn);
    await embedder.start();
    try {
      const BATCH_DOCS = 64;
      for (let i = 0; i < entries.length; i += BATCH_DOCS) {
        const chunk = entries.slice(i, i + BATCH_DOCS);
        const embedded = await embedder.embedPassages(
          chunk.map(([, text]) => text),
          16,
        );
        for (let j = 0; j < chunk.length; j++) {
          freshVecs.set(chunk[j]![0], embedded[j]!);
        }
        console.error(
          `[embed ${Math.min(i + chunk.length, entries.length)}/${entries.length}] unique shards embedded`,
        );
      }
    } finally {
      await embedder.close();
    }
  }

  const prepared: PreparedDoc[] = [];
  for (const doc of nonEmpty) {
    const seg = cachedMap.get(doc.sourcePath)!;
    const vectors: VectorRecord[] = seg.rows.map((row) => {
      const csha = sha256Hex(row.text);
      const reused = reusableVecs.get(csha);
      if (reused) {
        stats.reusedVectors++;
        return {
          rawBytes: reused.embedding,
          dimensions: reused.dimensions,
          inputMetadata: reused.inputMetadata,
        };
      }
      const fresh = freshVecs.get(csha)!;
      stats.embeddedVectors++;
      return {
        vector: fresh.vector,
        dimensions: fresh.dimensions,
        inputMetadata: fresh.inputMetadata,
      };
    });
    prepared.push({
      ...doc,
      rows: seg.rows,
      jsonlSha256: seg.jsonlSha256,
      vectors,
    });
  }

  return { prepared, stats };
}

function countCachedShardFiles(cacheDir: string): number {
  const dir = join(cacheDir, "shards", SPLITTER_VERSION);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).length;
}

async function cmdStatus(ws: WorkspaceConfig, cli: ParsedCli) {
  const targetPath = cli.dbPath ?? ws.target_index_path;
  const active = loadActiveIndexSummary(ws.active_index_path);
  const target = loadActiveIndexSummary(targetPath);
  const head = getHeadCommit(ws.source_repo);
  const policySha = existsSync(cli.policyPath)
    ? createHash("sha256").update(readFileSync(cli.policyPath)).digest("hex")
    : null;
  const cachedShards = countCachedShardFiles(ws.cache_dir);

  const payload = {
    source_repo: ws.source_repo,
    source_head: head,
    policy_path: cli.policyPath,
    policy_sha256: policySha,
    cache_dir: ws.cache_dir,
    cached_shard_files: cachedShards,
    active_index: active,
    target_index: target ?? { exists: false, path: targetPath },
  };

  if (cli.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log("=== zhiyi-wiki index status ===");
  console.log(`Source HEAD : ${head.slice(0, 12)} (${ws.source_repo})`);
  console.log(`Policy SHA  : ${policySha ? policySha.slice(0, 12) : "(missing)"}`);
  console.log(`Shard Cache : ${cachedShards} files (${join(ws.cache_dir, "shards", SPLITTER_VERSION)})`);
  const printDb = (label: string, s: ReturnType<typeof loadActiveIndexSummary>, p: string) => {
    if (!s) {
      console.log(`${label} : (not created) ${p}`);
      return;
    }
    const sc = s.metadata.source_commit;
    const ps = s.metadata.policy_sha256;
    console.log(
      `${label} : ${s.docs} docs, ${s.shards} shards, ${s.projects} projects (${s.path})`,
    );
    console.log(
      `  metadata  : schema=${s.metadata.schema_version ?? "-"} commit=${sc ? sc.slice(0, 12) : "(unset)"}${sc ? (sc === head ? " [in-sync]" : " [behind HEAD]") : ""} policy=${ps ? ps.slice(0, 12) : "(unset)"}`,
    );
  };
  printDb("Active DB  ", active, ws.active_index_path);
  printDb("Target DB  ", target, targetPath);
}

async function cmdReset(ws: WorkspaceConfig, cli: ParsedCli) {
  const targetPath = resolveTargetDbPath(ws, cli, !cli.dryRun);
  const policy = loadPolicy(cli.policyPath);
  const policySha = createHash("sha256").update(readFileSync(cli.policyPath)).digest("hex");
  const conn = await resolveRuntimeConnections(ws);
  const reuse = !cli.noReuse && (policy.reuse_hint?.import_existing_temp_cache ?? true);

  const { head, fullEval } = analyzeFullRepo(ws, policy);
  let selected = fullEval.decisions.filter((d) => d.bucket === "index_full");
  if (cli.limit !== undefined) selected = selected.slice(0, cli.limit);

  const blobMap = readBlobsFull(
    ws.source_repo,
    selected.map((d) => d.oid),
  );

  const docs: SourceDocInput[] = selected.map((d) => {
    const bytes = blobMap.get(d.oid);
    if (!bytes) throw new Error(`Missing git blob ${d.oid} for ${d.path}`);
    return {
      sourcePath: d.path,
      project: d.project ?? policy.project_scope.general_project_id,
      category: d.category ?? null,
      sourceBytes: bytes,
      sourceSha256: sha256Hex(bytes),
    };
  });

  if (cli.dryRun) {
    const dbShards = reuse ? readReusableShardsFromDb(ws.active_index_path) : new Map();
    const targetDbShards =
      reuse && existsSync(targetPath) && targetPath !== ws.active_index_path
        ? readReusableShardsFromDb(targetPath)
        : new Map();
    const reusableVecs = reuse
      ? readReusableVectorsFromDb(ws.active_index_path, conn.embedding.embeddingModelId)
      : new Map();
    if (reuse && existsSync(targetPath) && targetPath !== ws.active_index_path) {
      for (const [k, v] of readReusableVectorsFromDb(targetPath, conn.embedding.embeddingModelId)) {
        if (!reusableVecs.has(k)) reusableVecs.set(k, v);
      }
    }

    let emptyDocs = 0;
    let cacheHits = 0;
    let activeDbShardHits = 0;
    let reusableVectors = 0;
    let shardsNeedingEmbedOnCached = 0;
    const uncachedJobs: Array<{ sourcePath: string; sourceBytes: Uint8Array }> = [];

    for (const d of docs) {
      if (d.sourceBytes.length === 0) {
        emptyDocs++;
        continue;
      }
      const dirHit = reuse ? loadCachedShards(ws.cache_dir, d.sourceSha256, d.sourceBytes) : null;
      const dbHit = !dirHit && reuse ? (dbShards.get(d.sourceSha256) ?? targetDbShards.get(d.sourceSha256)) : null;
      if (dirHit) {
        cacheHits++;
        for (const row of dirHit.rows) {
          if (reusableVecs.has(sha256Hex(row.text))) reusableVectors++;
          else shardsNeedingEmbedOnCached++;
        }
      } else if (dbHit) {
        activeDbShardHits++;
        const rows = JSON.parse(
          `[${Buffer.from(dbHit.jsonlBytes).toString("utf8").trim().split("\n").join(",")}]`,
        ) as ShardRow[];
        for (const row of rows) {
          if (reusableVecs.has(sha256Hex(row.text))) reusableVectors++;
          else shardsNeedingEmbedOnCached++;
        }
      } else {
        uncachedJobs.push({ sourcePath: d.sourcePath, sourceBytes: d.sourceBytes });
      }
    }

    const tokenCounts = countTokensBatch(uncachedJobs);
    const uncachedLe500 = tokenCounts.filter((t) => !t.empty && !t.needsLlm);
    const uncachedGt500 = tokenCounts.filter((t) => t.needsLlm);
    const totalTokensNeedingLlm = uncachedGt500.reduce((s, t) => s + t.tokens, 0);

    const summary = {
      dryRun: true,
      targetPath,
      commit: head,
      embeddingModelId: conn.embedding.embeddingModelId,
      modelIdAdoptedFromConfig: conn.embedding.modelIdAdoptedFromConfig,
      totalSelected: docs.length,
      emptyDocs,
      shardCacheHits: cacheHits,
      reusableFromActiveDb: activeDbShardHits,
      uncachedLe500NoLlm: uncachedLe500.length,
      uncachedGt500NeedsLlm: uncachedGt500.length,
      totalTokensNeedingLlm,
      reusableVectorsOnCached: reusableVectors,
      newVectorsOnCached: shardsNeedingEmbedOnCached,
    };

    if (cli.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    console.log("=== zhiyi-wiki index reset --dry-run ===");
    console.log(`Target DB   : ${targetPath}`);
    console.log(`Source HEAD : ${head.slice(0, 12)}`);
    console.log(
      `Model ID    : ${conn.embedding.embeddingModelId} (${conn.embedding.modelIdAdoptedFromConfig ? "adopted from config" : "recipe hash"})`,
    );
    console.log(`Selected    : ${docs.length} index_full docs (empty=${emptyDocs})`);
    console.log(`Reuse shards: cache_dir=${cacheHits}, active_db=${activeDbShardHits}`);
    console.log(
      `New docs    : <=500 tok (0 LLM)=${uncachedLe500.length}, >500 tok (needs LumberChunker)=${uncachedGt500.length} (total ~${totalTokensNeedingLlm} tokens)`,
    );
    console.log(
      `Vectors     : reusable on cached=${reusableVectors}, missing on cached=${shardsNeedingEmbedOnCached} (+ new shards from ${uncachedLe500.length + uncachedGt500.length} docs)`,
    );
    return;
  }

  const { prepared, stats } = await prepareDocumentsForIngest({
    docs,
    ws,
    conn,
    reuse,
    reuseDbPaths: [targetPath, ws.active_index_path],
  });

  const { stats: dbStats } = stageAndSwapDb({
    targetPath,
    mode: "create",
    expectedModelId: conn.embedding.embeddingModelId,
    backup: cli.backup,
    lockDir: ws.cache_dir,
    mutate: (db) => {
      for (const doc of prepared) {
        insertDocumentShards(db, doc, conn.embedding.embeddingModelId, doc.vectors);
      }
      updateIndexMetadata(db, {
        sourceCommit: cli.limit ? undefined : head,
        sourceRoot: ws.source_repo,
        policySha256: policySha,
        updatedAt: new Date().toISOString(),
      });
    },
  });

  trySnapshotCache(
    ws.cache_dir,
    `cache: reset ${head.slice(0, 12)} (segmented=${stats.segmentedDocs}, seeded=${stats.seededFromDbs})`,
  );

  console.log("=== zhiyi-wiki index reset complete ===");
  console.log(`Target DB : ${targetPath}`);
  console.log(`DB Stats  : ${dbStats.docs} docs, ${dbStats.shards} shards, ${dbStats.vectors} vectors`);
  console.log(
    `Work      : cacheHits=${stats.shardCacheHits}, segmented=${stats.segmentedDocs}, reusedVecs=${stats.reusedVectors}, embeddedVecs=${stats.embeddedVectors}, seeded=${stats.seededFromDbs}`,
  );
}

async function cmdSync(ws: WorkspaceConfig, cli: ParsedCli) {
  const targetPath = resolveTargetDbPath(ws, cli, !cli.dryRun);
  if (!existsSync(targetPath)) {
    throw new Error(`Target DB does not exist (${targetPath}); run reset first`);
  }
  const policy = loadPolicy(cli.policyPath);
  const policySha = createHash("sha256").update(readFileSync(cli.policyPath)).digest("hex");
  const conn = await resolveRuntimeConnections(ws);
  const reuse = !cli.noReuse && (policy.reuse_hint?.import_existing_temp_cache ?? true);

  const inventory = readDbDocInventory(targetPath);
  const { head, fullEval } = analyzeFullRepo(ws, policy);
  const wanted = fullEval.decisions.filter((d) => d.bucket === "index_full");
  const wantedPaths = new Set(wanted.map((d) => d.path));

  const toDelete = [...inventory.keys()].filter((p) => !wantedPaths.has(p)).sort();

  const blobMap = readBlobsFull(
    ws.source_repo,
    wanted.map((d) => d.oid),
  );
  const toUpsert: SourceDocInput[] = [];
  const toReattribute: Array<{ sourcePath: string; project: string; category: string | null }> = [];
  let unchanged = 0;

  for (const d of wanted) {
    const bytes = blobMap.get(d.oid);
    if (!bytes) throw new Error(`Missing git blob ${d.oid} for ${d.path}`);
    const sourceSha256 = sha256Hex(bytes);
    const project = d.project ?? policy.project_scope.general_project_id;
    const category = d.category ?? null;
    const prev = inventory.get(d.path);

    if (!prev || prev.sourceSha256 !== sourceSha256) {
      toUpsert.push({ sourcePath: d.path, project, category, sourceBytes: bytes, sourceSha256 });
    } else if (prev.project !== project || prev.category !== category) {
      toReattribute.push({ sourcePath: d.path, project, category });
    } else {
      unchanged++;
    }
  }

  if (cli.dryRun) {
    console.log("=== zhiyi-wiki index sync --dry-run ===");
    console.log(`Target DB    : ${targetPath}`);
    console.log(`Source HEAD  : ${head.slice(0, 12)}`);
    console.log(
      `Plan         : unchanged=${unchanged}, upsert=${toUpsert.length}, reattribute=${toReattribute.length}, delete=${toDelete.length}`,
    );
    for (const p of toUpsert.slice(0, 5)) console.log(`  + upsert ${p.sourcePath} [${p.project}]`);
    for (const p of toReattribute.slice(0, 5)) console.log(`  ~ reattribute ${p.sourcePath} -> ${p.project}`);
    for (const p of toDelete.slice(0, 5)) console.log(`  - delete ${p}`);
    return;
  }

  const { prepared, stats } =
    toUpsert.length > 0
      ? await prepareDocumentsForIngest({
          docs: toUpsert,
          ws,
          conn,
          reuse,
          reuseDbPaths: [targetPath, ws.active_index_path],
        })
      : {
          prepared: [] as PreparedDoc[],
          stats: {
            totalInput: 0,
            skippedEmpty: 0,
            seededFromDbs: 0,
            shardCacheHits: 0,
            segmentedDocs: 0,
            reusedVectors: 0,
            embeddedVectors: 0,
          },
        };

  const { stats: dbStats } = stageAndSwapDb({
    targetPath,
    mode: "copy",
    expectedModelId: conn.embedding.embeddingModelId,
    backup: cli.backup,
    lockDir: ws.cache_dir,
    mutate: (db) => {
      if (toDelete.length > 0) deleteDocuments(db, toDelete);
      if (toReattribute.length > 0) updateDocumentProjectMeta(db, toReattribute);
      for (const doc of prepared) {
        insertDocumentShards(db, doc, conn.embedding.embeddingModelId, doc.vectors);
      }
      updateIndexMetadata(db, {
        sourceCommit: head,
        sourceRoot: ws.source_repo,
        policySha256: policySha,
        updatedAt: new Date().toISOString(),
      });
    },
  });

  trySnapshotCache(
    ws.cache_dir,
    `cache: sync ${head.slice(0, 12)} (segmented=${stats.segmentedDocs}, seeded=${stats.seededFromDbs})`,
  );

  console.log("=== zhiyi-wiki index sync complete ===");
  console.log(`Target DB : ${targetPath}`);
  console.log(
    `Applied   : unchanged=${unchanged}, upsert=${prepared.length}, reattribute=${toReattribute.length}, delete=${toDelete.length}`,
  );
  console.log(`DB Stats  : ${dbStats.docs} docs, ${dbStats.shards} shards, ${dbStats.vectors} vectors`);
  console.log(
    `Work      : cacheHits=${stats.shardCacheHits}, segmented=${stats.segmentedDocs}, reusedVecs=${stats.reusedVectors}, embeddedVecs=${stats.embeddedVectors}`,
  );
}

function resolveDocAttribution(
  relPath: string,
  policy: CuratorPolicy,
  cards: readonly ProjectCardMeta[],
  explicitProject?: string,
): { project: string; category: string | null } {
  if (explicitProject) {
    if (explicitProject === policy.project_scope.general_project_id) {
      return { project: explicitProject, category: null };
    }
    const card = cards.find((c) => c.id === explicitProject);
    if (!card) {
      throw new Error(`Unknown --project "${explicitProject}" (not in PROJECT-CARDS.md or general_project_id)`);
    }
    return { project: card.id, category: card.category };
  }

  const m = matchProject(
    relPath,
    cards,
    policy.project_scope.candidate_mode,
    policy.project_scope.promoted_candidates,
  );
  if (m.status === "matched") {
    const promoted = new Set(policy.project_scope.promoted_candidates);
    if (
      m.cardStatus === "candidate" &&
      policy.project_scope.candidate_mode === "general" &&
      !promoted.has(m.project)
    ) {
      return { project: policy.project_scope.general_project_id, category: null };
    }
    return { project: m.project, category: m.category };
  }
  if (m.status === "conflict") {
    throw new Error(
      `Project root conflict for ${relPath}: ${m.candidates.map((c) => c.project).join(", ")}`,
    );
  }
  if (
    policy.project_scope.mode === "cards_plus_general" &&
    matchesAny(relPath, policy.project_scope.general_dirs)
  ) {
    return { project: policy.project_scope.general_project_id, category: null };
  }
  throw new Error(`Cannot infer project for ${relPath}; pass --project <id>`);
}

async function cmdUpsert(ws: WorkspaceConfig, cli: ParsedCli) {
  const paths = [...cli.files, ...cli.positionals];
  if (paths.length === 0) {
    throw new Error("upsert requires one or more source-relative Markdown paths");
  }
  const targetPath = resolveTargetDbPath(ws, cli, !cli.dryRun);
  if (!existsSync(targetPath)) {
    throw new Error(`Target DB does not exist (${targetPath}); run reset first`);
  }

  const policy = loadPolicy(cli.policyPath);
  const cards = loadProjectCards(ws.ontology_dir);
  const conn = await resolveRuntimeConnections(ws);
  const head = getHeadCommit(ws.source_repo);
  const inventory = readDbDocInventory(targetPath);

  const docs: SourceDocInput[] = [];
  for (const relPath of paths) {
    const { project, category } = resolveDocAttribution(relPath, policy, cards, cli.project);
    const bytes = cli.workingTree
      ? new Uint8Array(readFileSync(join(ws.source_repo, relPath)))
      : new Uint8Array(gitRun(ws.source_repo, ["show", `${head}:${relPath}`]));
    docs.push({
      sourcePath: relPath,
      project,
      category,
      sourceBytes: bytes,
      sourceSha256: sha256Hex(bytes),
    });
  }

  const toUpsert: SourceDocInput[] = [];
  const toReattribute: Array<{ sourcePath: string; project: string; category: string | null }> = [];
  let unchanged = 0;

  for (const d of docs) {
    const prev = inventory.get(d.sourcePath);
    if (!prev || prev.sourceSha256 !== d.sourceSha256) {
      toUpsert.push(d);
    } else if (prev.project !== d.project || prev.category !== d.category) {
      toReattribute.push({ sourcePath: d.sourcePath, project: d.project, category: d.category });
    } else {
      unchanged++;
    }
  }

  if (cli.dryRun) {
    console.log("=== zhiyi-wiki index upsert --dry-run ===");
    console.log(
      `Docs: unchanged=${unchanged}, upsert=${toUpsert.length}, reattribute=${toReattribute.length}, workingTree=${String(cli.workingTree)}`,
    );
    return;
  }

  const { prepared, stats } =
    toUpsert.length > 0
      ? await prepareDocumentsForIngest({
          docs: toUpsert,
          ws,
          conn,
          reuse: !cli.noReuse,
          reuseDbPaths: [targetPath, ws.active_index_path],
        })
      : {
          prepared: [] as PreparedDoc[],
          stats: {
            totalInput: 0,
            skippedEmpty: 0,
            seededFromDbs: 0,
            shardCacheHits: 0,
            segmentedDocs: 0,
            reusedVectors: 0,
            embeddedVectors: 0,
          },
        };

  if (prepared.length === 0 && toReattribute.length === 0) {
    console.log(`upsert: all ${unchanged} document(s) already up-to-date in ${targetPath}`);
    return;
  }

  const { stats: dbStats } = stageAndSwapDb({
    targetPath,
    mode: "copy",
    expectedModelId: conn.embedding.embeddingModelId,
    backup: cli.backup,
    lockDir: ws.cache_dir,
    mutate: (db) => {
      if (toReattribute.length > 0) updateDocumentProjectMeta(db, toReattribute);
      for (const doc of prepared) {
        insertDocumentShards(db, doc, conn.embedding.embeddingModelId, doc.vectors);
      }
      updateIndexMetadata(db, {
        updatedAt: new Date().toISOString(),
        preserveExistingCommit: true,
      });
    },
  });

  trySnapshotCache(
    ws.cache_dir,
    `cache: upsert ${prepared.length} doc(s) (segmented=${stats.segmentedDocs})`,
  );

  console.log("=== zhiyi-wiki index upsert complete ===");
  console.log(
    `Applied  : upsert=${prepared.length}, reattribute=${toReattribute.length}, unchanged=${unchanged}`,
  );
  console.log(`DB Stats : ${dbStats.docs} docs, ${dbStats.shards} shards, ${dbStats.vectors} vectors`);
  console.log(
    `Work     : cacheHits=${stats.shardCacheHits}, segmented=${stats.segmentedDocs}, reusedVecs=${stats.reusedVectors}, embeddedVecs=${stats.embeddedVectors}`,
  );
}

async function cmdRemove(ws: WorkspaceConfig, cli: ParsedCli) {
  const files = [...cli.files, ...cli.positionals];
  if (files.length === 0 && !cli.project) {
    throw new Error("remove requires --file <path...> or --project <id>");
  }
  const targetPath = resolveTargetDbPath(ws, cli, !cli.dryRun);
  if (!existsSync(targetPath)) {
    throw new Error(`Target DB does not exist (${targetPath})`);
  }

  if (cli.dryRun) {
    const inv = readDbDocInventory(targetPath);
    const matchedFiles = files.filter((f) => inv.has(f));
    const matchedProj = cli.project
      ? [...inv.values()].filter((r) => r.project === cli.project).length
      : 0;
    console.log("=== zhiyi-wiki index remove --dry-run ===");
    console.log(
      `Would remove: files=${matchedFiles.length}/${files.length}, project(${cli.project ?? "-"})=${matchedProj} docs`,
    );
    return;
  }

  let deletedShards = 0;
  const { stats: dbStats } = stageAndSwapDb({
    targetPath,
    mode: "copy",
    backup: cli.backup,
    lockDir: ws.cache_dir,
    mutate: (db) => {
      if (files.length > 0) deletedShards += deleteDocuments(db, files);
      if (cli.project) deletedShards += deleteProject(db, cli.project);
      updateIndexMetadata(db, {
        updatedAt: new Date().toISOString(),
        preserveExistingCommit: true,
      });
    },
  });

  console.log("=== zhiyi-wiki index remove complete ===");
  console.log(`Removed  : ${deletedShards} shard(s)`);
  console.log(`DB Stats : ${dbStats.docs} docs, ${dbStats.shards} shards, ${dbStats.vectors} vectors`);
  if (cli.project) {
    console.log(
      `Note     : If retiring "${cli.project}" permanently, also update magic-context/assets/wiki/PROJECT-CARDS.md, runtime-context.json, and rebuild the Strata KV slot (M4).`,
    );
  }
}

async function cmdSeedRuns(ws: WorkspaceConfig, cli: ParsedCli) {
  if (!existsSync(cli.runsDir)) {
    throw new Error(`--runs-dir does not exist: ${cli.runsDir}`);
  }
  const policy = loadPolicy(cli.policyPath);
  const { head, fullEval } = analyzeFullRepo(ws, policy);
  const selected = fullEval.decisions.filter((d) => d.bucket === "index_full");
  const blobMap = readBlobsFull(
    ws.source_repo,
    selected.map((d) => d.oid),
  );

  const docs = selected.map((d) => {
    const bytes = blobMap.get(d.oid);
    if (!bytes) throw new Error(`Missing git blob ${d.oid} for ${d.path}`);
    return {
      sourcePath: d.path,
      sourceBytes: bytes,
      sourceSha256: sha256Hex(bytes),
    };
  });

  const reuse = !cli.noReuse && !cli.force;
  let seededFromActiveDb = 0;
  if (!cli.dryRun && reuse && existsSync(ws.active_index_path)) {
    seededFromActiveDb = seedShardCacheFromDb(ws.active_index_path, ws.cache_dir).imported;
  }
  const activeDbShards =
    cli.dryRun && reuse ? readReusableShardsFromDb(ws.active_index_path) : new Map();

  let emptyDocs = 0;
  let cacheDirHits = 0;
  let activeDbHits = 0;
  const uncachedDocs: Array<{ sourcePath: string; sourceBytes: Uint8Array; sourceSha256: string }> =
    [];
  const wantedBySha = new Map<string, Uint8Array>();

  for (const d of docs) {
    if (d.sourceBytes.length === 0) {
      emptyDocs++;
      continue;
    }
    if (reuse) {
      if (loadCachedShards(ws.cache_dir, d.sourceSha256, d.sourceBytes)) {
        cacheDirHits++;
        continue;
      }
      if (cli.dryRun && activeDbShards.has(d.sourceSha256)) {
        activeDbHits++;
        continue;
      }
    }
    uncachedDocs.push(d);
    if (!wantedBySha.has(d.sourceSha256)) {
      wantedBySha.set(d.sourceSha256, d.sourceBytes);
    }
  }

  const runsMatches = discoverRunsMatches(cli.runsDir, wantedBySha);
  const allMatchedJobs: ResplitSeedJob[] = [];
  const seenMatchedShas = new Set<string>();
  let matchedDocCount = 0;
  const unmatchedDocs: Array<{ sourcePath: string; sourceBytes: Uint8Array; sourceSha256: string }> =
    [];

  for (const d of uncachedDocs) {
    const cand = runsMatches.get(d.sourceSha256);
    if (cand) {
      matchedDocCount++;
      if (!seenMatchedShas.has(d.sourceSha256)) {
        seenMatchedShas.add(d.sourceSha256);
        allMatchedJobs.push({
          sourcePath: d.sourcePath,
          sourceSha256: d.sourceSha256,
          sourceBytes: d.sourceBytes,
          inputJsonl: cand.jsonlPath,
        });
      }
    } else {
      unmatchedDocs.push(d);
    }
  }

  const matchedJobs = cli.limit !== undefined ? allMatchedJobs.slice(0, cli.limit) : allMatchedJobs;

  if (cli.dryRun) {
    const inspected = inspectResplitBatch(matchedJobs, cli.maxSpanTokens);
    const matchedZeroLlm = inspected.filter((r) => r.status === "ok" && r.overSpans === 0);
    const matchedNeedsResplit = inspected.filter((r) => r.status === "ok" && r.overSpans > 0);
    const totalMatchedShards = inspected.reduce((s, r) => s + r.totalShards, 0);
    const totalOverSpans = matchedNeedsResplit.reduce((s, r) => s + r.overSpans, 0);
    const totalOverTokens = matchedNeedsResplit.reduce((s, r) => s + r.overTokens, 0);
    const maxSpanTokensFound = inspected.reduce((m, r) => Math.max(m, r.maxTokens), 0);

    const unmatchedCounts = countTokensBatch(
      unmatchedDocs.map((d) => ({ sourcePath: d.sourcePath, sourceBytes: d.sourceBytes })),
    );
    const unmatchedLe500 = unmatchedCounts.filter((t) => !t.empty && !t.needsLlm);
    const unmatchedGt500 = unmatchedCounts.filter((t) => t.needsLlm);
    const unmatchedTokensNeedingLlm = unmatchedGt500.reduce((s, t) => s + t.tokens, 0);

    const summary = {
      dryRun: true,
      commit: head,
      runsDir: cli.runsDir,
      maxSpanTokens: cli.maxSpanTokens,
      totalIndexFull: docs.length,
      emptyDocs,
      shardCacheHits: cacheDirHits,
      reusableFromActiveDb: activeDbHits,
      uncachedDocs: uncachedDocs.length,
      matchedInRunsDocs: matchedDocCount,
      matchedInRunsUniqueShas: allMatchedJobs.length,
      selectedMatchedJobs: matchedJobs.length,
      matchedZeroLlmCopies: matchedZeroLlm.length,
      matchedNeedsResplit: matchedNeedsResplit.length,
      matchedTotalShards: totalMatchedShards,
      matchedOverSpans: totalOverSpans,
      matchedOverTokens: totalOverTokens,
      matchedMaxSpanTokens: maxSpanTokensFound,
      unmatchedDocs: unmatchedDocs.length,
      unmatchedLe500NoLlm: unmatchedLe500.length,
      unmatchedGt500NeedsLlm: unmatchedGt500.length,
      unmatchedTokensNeedingLlm,
    };

    if (cli.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    console.log("=== zhiyi-wiki index seed-runs --dry-run ===");
    console.log(`Source HEAD    : ${head.slice(0, 12)}`);
    console.log(`Runs Dir       : ${cli.runsDir}`);
    console.log(`Max Span Toks  : ${cli.maxSpanTokens}`);
    console.log(`Index Full     : ${docs.length} docs (empty=${emptyDocs})`);
    console.log(`Already Cached : cache_dir=${cacheDirHits}, active_db=${activeDbHits}`);
    console.log(
      `Matched runs/  : ${matchedJobs.length}/${allMatchedJobs.length} unique SHAs (${matchedDocCount} docs, ${totalMatchedShards} shards)`,
    );
    console.log(
      `  <= ${cli.maxSpanTokens}t copy : ${matchedZeroLlm.length} docs (0 LLM)`,
    );
    console.log(
      `  > ${cli.maxSpanTokens}t resplit: ${matchedNeedsResplit.length} docs (${totalOverSpans} over_spans, ${totalOverTokens} over_tokens, max=${maxSpanTokensFound}t)`,
    );
    console.log(
      `Unmatched docs : ${unmatchedDocs.length} (<=500t 0 LLM=${unmatchedLe500.length}, >500t full LumberChunker=${unmatchedGt500.length}, ~${unmatchedTokensNeedingLlm} tokens)`,
    );
    return;
  }

  let copied = 0;
  let resplit = 0;
  let cached = 0;
  let empty = 0;
  let resplitSpans = 0;
  let llmCalls = 0;
  let maxTokensBefore = 0;
  let maxTokensAfter = 0;

  if (matchedJobs.length > 0) {
    const conn = await resolveRuntimeConnections(ws);
    let done = 0;
    const events = await resplitSeedBatch(matchedJobs, {
      cacheDir: ws.cache_dir,
      maxSpanTokens: cli.maxSpanTokens,
      force: cli.force,
      strataBaseUrl: conn.strata.baseUrl,
      strataModel: conn.strata.model,
      strataApiKey: conn.strata.apiKey,
      onProgress: (ev) => {
        done++;
        if (ev.status !== "cached") {
          console.error(
            `[seed-runs ${done}/${matchedJobs.length}] ${ev.status} ${ev.source_path} (shards=${ev.shards ?? 0}, resplit_spans=${ev.resplit_spans ?? 0}, llm=${ev.llm_calls ?? 0})`,
          );
        }
      },
    });

    for (const ev of events) {
      if (ev.status === "copied") copied++;
      else if (ev.status === "resplit") resplit++;
      else if (ev.status === "cached") cached++;
      else if (ev.status === "empty") empty++;
      resplitSpans += ev.resplit_spans ?? 0;
      llmCalls += ev.llm_calls ?? 0;
      if (typeof ev.max_tokens_before === "number" && ev.max_tokens_before > maxTokensBefore) {
        maxTokensBefore = ev.max_tokens_before;
      }
      if (typeof ev.max_tokens_after === "number" && ev.max_tokens_after > maxTokensAfter) {
        maxTokensAfter = ev.max_tokens_after;
      }
    }
  }

  let cacheSnapshot: CacheSnapshotResult | null = null;
  try {
    cacheSnapshot = snapshotLocalCacheRepo(
      ws.cache_dir,
      `cache: seed-runs ${head.slice(0, 12)} (resplit=${resplit}, copied=${copied}, cached=${cached})`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Cache Snap: warning (non-fatal): ${msg}`);
  }

  const summary = {
    dryRun: false,
    commit: head,
    runsDir: cli.runsDir,
    maxSpanTokens: cli.maxSpanTokens,
    totalIndexFull: docs.length,
    emptyDocs,
    seededFromActiveDb,
    alreadyCached: cacheDirHits,
    matchedInRunsUniqueShas: allMatchedJobs.length,
    processedJobs: matchedJobs.length,
    copied,
    resplit,
    cached,
    empty,
    resplitSpans,
    llmCalls,
    maxTokensBefore,
    maxTokensAfter,
    remainingUnmatchedDocs: unmatchedDocs.length,
    deferredMatchedByLimit: allMatchedJobs.length - matchedJobs.length,
    cacheSnapshot,
  };

  if (cli.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (cacheSnapshot?.status === "committed") {
    console.log(`Cache Snap  : committed ${cacheSnapshot.commit} (${cacheSnapshot.changedFiles} file(s))`);
  }

  console.log("=== zhiyi-wiki index seed-runs complete ===");
  console.log(`Source HEAD : ${head.slice(0, 12)}`);
  console.log(`Cache Dir   : ${join(ws.cache_dir, "shards", SPLITTER_VERSION)}`);
  console.log(
    `Pre-cached  : ${cacheDirHits} docs (seeded_from_active_db=${seededFromActiveDb}, empty=${emptyDocs})`,
  );
  console.log(
    `Processed   : ${matchedJobs.length}/${allMatchedJobs.length} matched (copied=${copied}, resplit=${resplit}, cached=${cached}, resplit_spans=${resplitSpans}, llm_calls=${llmCalls})`,
  );
  console.log(
    `Remaining   : unmatched=${unmatchedDocs.length} docs${allMatchedJobs.length > matchedJobs.length ? `, deferred_by_limit=${allMatchedJobs.length - matchedJobs.length}` : ""}`,
  );
}

async function main() {
  const cli = parseCli(Bun.argv.slice(2));
  const ws = loadWorkspace(WORKSPACE_ROOT);

  switch (cli.subcommand) {
    case "status":
      await cmdStatus(ws, cli);
      break;
    case "reset":
      await cmdReset(ws, cli);
      break;
    case "sync":
      await cmdSync(ws, cli);
      break;
    case "upsert":
      await cmdUpsert(ws, cli);
      break;
    case "remove":
      await cmdRemove(ws, cli);
      break;
    case "seed-runs":
      await cmdSeedRuns(ws, cli);
      break;
    default:
      throw new Error(
        `Unknown subcommand "${cli.subcommand}"; expected status|reset|sync|upsert|remove|seed-runs`,
      );
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

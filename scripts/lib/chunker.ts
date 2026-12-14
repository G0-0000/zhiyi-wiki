import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  readReusableShardsFromDb,
  sha256Hex,
  validateShardsJsonl,
  type ShardRow,
} from "./index-db";
import { WORKSPACE_ROOT } from "./workspace";

export const SPLITTER_VERSION = "lumberchunker-v1";
const LUMBERCHUNKER_PY = join(WORKSPACE_ROOT, "scripts/lumberchunker.py");

export interface CachedShards {
  rows: ShardRow[];
  jsonlBytes: Uint8Array;
  jsonlSha256: string;
}

export interface TokenCountItem {
  sourcePath: string;
  bytes: number;
  tokens: number;
  needsLlm: boolean;
  empty: boolean;
}

export interface SegmentProgressEvent {
  source_path: string;
  status: "ok" | "cached" | "empty" | "failed";
  shards?: number;
  llm_calls?: number;
  error?: string;
}

export interface RunsCandidate {
  jsonlPath: string;
  sourceSha256: string;
  shardCount: number;
  maxShardBytes: number;
  mtimeMs: number;
}

export interface ResplitInspectJob {
  sourcePath: string;
  sourceBytes: Uint8Array;
  inputJsonl: string;
}

export interface ResplitInspectItem {
  sourcePath: string;
  status: "ok" | "empty" | "invalid";
  totalShards: number;
  overSpans: number;
  maxTokens: number;
  overTokens: number;
  error?: string;
}

export interface ResplitSeedJob {
  sourcePath: string;
  sourceSha256: string;
  sourceBytes: Uint8Array;
  inputJsonl: string;
}

export interface ResplitProgressEvent {
  source_path: string;
  status: "cached" | "copied" | "resplit" | "empty" | "failed";
  shards?: number;
  resplit_spans?: number;
  llm_calls?: number;
  max_tokens_before?: number;
  max_tokens_after?: number;
  error?: string;
}

export function shardCachePath(cacheDir: string, sourceSha256: string): string {
  return join(cacheDir, "shards", SPLITTER_VERSION, `${sourceSha256}.jsonl`);
}

export function loadCachedShards(
  cacheDir: string,
  sourceSha256: string,
  sourceBytes: Uint8Array,
): CachedShards | null {
  const path = shardCachePath(cacheDir, sourceSha256);
  if (!existsSync(path)) return null;
  try {
    const jsonlBytes = new Uint8Array(readFileSync(path));
    const rows = validateShardsJsonl(jsonlBytes, sourceBytes);
    return {
      rows,
      jsonlBytes,
      jsonlSha256: sha256Hex(jsonlBytes),
    };
  } catch {
    return null;
  }
}

export function saveCachedShards(
  cacheDir: string,
  sourceSha256: string,
  jsonlBytes: Uint8Array,
): string {
  const dest = shardCachePath(cacheDir, sourceSha256);
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, jsonlBytes);
    renameSync(tmp, dest);
    return dest;
  } finally {
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        // best effort
      }
    }
  }
}

export function seedShardCacheFromDb(
  dbPath: string,
  cacheDir: string,
): { imported: number; alreadyCached: number } {
  const reusable = readReusableShardsFromDb(dbPath);
  let imported = 0;
  let alreadyCached = 0;
  for (const [sourceSha256, entry] of reusable) {
    const dest = shardCachePath(cacheDir, sourceSha256);
    if (existsSync(dest)) {
      alreadyCached++;
      continue;
    }
    saveCachedShards(cacheDir, sourceSha256, entry.jsonlBytes);
    imported++;
  }
  return { imported, alreadyCached };
}

function buildTempManifest(
  jobs: ReadonlyArray<{
    sourcePath: string;
    sourceSha256?: string;
    sourceBytes: Uint8Array;
    inputJsonl?: string;
  }>,
  cacheDir?: string,
) {
  const tempDir = join("/tmp", `zhiyi-wiki-chunker-${randomUUID()}`);
  mkdirSync(tempDir, { recursive: true });
  const manifestLines: string[] = [];

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!;
    const srcFile = join(tempDir, `${i}.md`);
    writeFileSync(srcFile, job.sourceBytes);
    const entry: Record<string, string> = {
      source_path: job.sourcePath,
      source_file: srcFile,
    };
    if (job.inputJsonl) {
      entry.input_jsonl = job.inputJsonl;
    }
    if (cacheDir && job.sourceSha256) {
      entry.output_file = shardCachePath(cacheDir, job.sourceSha256);
    }
    manifestLines.push(JSON.stringify(entry));
  }

  const manifestPath = join(tempDir, "manifest.jsonl");
  writeFileSync(manifestPath, `${manifestLines.join("\n")}\n`, "utf8");
  return { tempDir, manifestPath };
}

function buildStrataChildEnv(opts: {
  strataBaseUrl: string;
  strataModel: string;
  strataApiKey: string;
}): Record<string, string> {
  const childEnv: Record<string, string | undefined> = { ...process.env };
  delete childEnv.HTTP_PROXY;
  delete childEnv.HTTPS_PROXY;
  delete childEnv.http_proxy;
  delete childEnv.https_proxy;
  childEnv.NO_PROXY = "127.0.0.1,localhost";
  childEnv.no_proxy = "127.0.0.1,localhost";
  childEnv.OPENAI_BASE_URL = opts.strataBaseUrl;
  childEnv.OPENAI_MODEL = opts.strataModel;
  childEnv.OPENAI_API_KEY = opts.strataApiKey;
  return childEnv as Record<string, string>;
}

async function streamNdjson<T>(
  stdout: ReadableStream<Uint8Array>,
  onEvent?: (ev: T) => void,
): Promise<T[]> {
  const events: T[] = [];
  const reader = stdout.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffered = "";

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const ev = JSON.parse(trimmed) as T;
    events.push(ev);
    onEvent?.(ev);
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let nl = buffered.indexOf("\n");
    while (nl !== -1) {
      handleLine(buffered.slice(0, nl));
      buffered = buffered.slice(nl + 1);
      nl = buffered.indexOf("\n");
    }
  }
  buffered += decoder.decode();
  if (buffered.trim()) handleLine(buffered);
  return events;
}

function isBetterRunsCandidate(a: RunsCandidate, b: RunsCandidate): boolean {
  if (a.maxShardBytes !== b.maxShardBytes) return a.maxShardBytes < b.maxShardBytes;
  if (a.shardCount !== b.shardCount) return a.shardCount > b.shardCount;
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs > b.mtimeMs;
  return a.jsonlPath < b.jsonlPath;
}

export function discoverRunsMatches(
  runsDir: string,
  wantedBySha: ReadonlyMap<string, Uint8Array>,
): Map<string, RunsCandidate> {
  const matches = new Map<string, RunsCandidate>();
  if (wantedBySha.size === 0 || !existsSync(runsDir)) return matches;

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const stack: string[] = [runsDir];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.name.endsWith(".jsonl") || (!entry.isFile() && !entry.isSymbolicLink())) {
        continue;
      }

      try {
        const st = statSync(fullPath);
        if (!st.isFile() || st.size === 0) continue;

        const jsonlBytes = new Uint8Array(readFileSync(fullPath));
        const text = decoder.decode(jsonlBytes);
        const lines = text.split(/\r?\n/);
        if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
        if (lines.length === 0) continue;

        const hash = createHash("sha256");
        let cursor = 0;
        let maxShardBytes = 0;
        let ok = true;

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (!line.trim()) {
            ok = false;
            break;
          }
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const byteStart = parsed.byte_start;
          const byteEnd = parsed.byte_end;
          const rowText = parsed.text;
          if (
            typeof byteStart !== "number" ||
            !Number.isSafeInteger(byteStart) ||
            typeof byteEnd !== "number" ||
            !Number.isSafeInteger(byteEnd) ||
            typeof rowText !== "string" ||
            byteStart !== cursor ||
            byteEnd <= byteStart
          ) {
            ok = false;
            break;
          }
          const chunkBuf = Buffer.from(rowText, "utf8");
          if (chunkBuf.length !== byteEnd - byteStart) {
            ok = false;
            break;
          }
          if (chunkBuf.length > maxShardBytes) maxShardBytes = chunkBuf.length;
          hash.update(chunkBuf);
          cursor = byteEnd;
        }

        if (!ok || cursor === 0) continue;

        const sourceSha256 = hash.digest("hex");
        const wantedBytes = wantedBySha.get(sourceSha256);
        if (!wantedBytes) continue;

        validateShardsJsonl(jsonlBytes, wantedBytes);

        const candidate: RunsCandidate = {
          jsonlPath: fullPath,
          sourceSha256,
          shardCount: lines.length,
          maxShardBytes,
          mtimeMs: st.mtimeMs,
        };
        const prev = matches.get(sourceSha256);
        if (!prev || isBetterRunsCandidate(candidate, prev)) {
          matches.set(sourceSha256, candidate);
        }
      } catch {
        // Ignore unreadable, malformed, or mismatched historical files gracefully
      }
    }
  }

  return matches;
}

export function countTokensBatch(
  jobs: ReadonlyArray<{ sourcePath: string; sourceBytes: Uint8Array }>,
): TokenCountItem[] {
  if (jobs.length === 0) return [];
  const { tempDir, manifestPath } = buildTempManifest(jobs);
  try {
    const res = Bun.spawnSync(["python3", "-B", LUMBERCHUNKER_PY, "--dry-run-count", manifestPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      const err = Buffer.from(res.stderr).toString("utf8").trim();
      throw new Error(`lumberchunker --dry-run-count failed (${res.exitCode}): ${err}`);
    }
    const out = Buffer.from(res.stdout).toString("utf8").trim();
    if (!out) return [];
    return out.split(/\r?\n/).map((line) => {
      const row = JSON.parse(line) as {
        source_path: string;
        bytes: number;
        tokens: number;
        needs_llm: boolean;
        status: string;
      };
      return {
        sourcePath: row.source_path,
        bytes: row.bytes,
        tokens: row.tokens,
        needsLlm: row.needs_llm,
        empty: row.status === "empty",
      };
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function inspectResplitBatch(
  jobs: ReadonlyArray<ResplitInspectJob>,
  maxSpanTokens = 800,
): ResplitInspectItem[] {
  if (jobs.length === 0) return [];
  if (!Number.isSafeInteger(maxSpanTokens) || maxSpanTokens <= 0) {
    throw new Error(`maxSpanTokens must be a positive integer (got ${maxSpanTokens})`);
  }
  const { tempDir, manifestPath } = buildTempManifest(jobs);
  try {
    const res = Bun.spawnSync(
      [
        "python3",
        "-B",
        LUMBERCHUNKER_PY,
        "--resplit-jsonl",
        manifestPath,
        "--max-span-tokens",
        String(maxSpanTokens),
        "--dry-run",
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const out = Buffer.from(res.stdout).toString("utf8").trim();
    const err = Buffer.from(res.stderr).toString("utf8").trim();
    let items: ResplitInspectItem[] = [];
    if (out) {
      try {
        items = out.split(/\r?\n/).map((line) => {
          const row = JSON.parse(line) as {
            source_path: string;
            status: "ok" | "empty" | "invalid";
            total_shards: number;
            over_spans: number;
            max_tokens: number;
            over_tokens: number;
            error?: string;
          };
          return {
            sourcePath: row.source_path,
            status: row.status,
            totalShards: row.total_shards,
            overSpans: row.over_spans,
            maxTokens: row.max_tokens,
            overTokens: row.over_tokens,
            ...(row.error !== undefined ? { error: row.error } : {}),
          };
        });
      } catch (parseErr) {
        if (res.exitCode !== 0) {
          throw new Error(
            `lumberchunker --resplit-jsonl --dry-run failed (${res.exitCode}): ${err || out}`,
          );
        }
        throw parseErr;
      }
    }
    const invalid = items.filter((i) => i.status === "invalid");
    if (res.exitCode !== 0 || invalid.length > 0) {
      const sample = invalid
        .slice(0, 3)
        .map((i) => `${i.sourcePath}: ${i.error ?? "invalid"}`)
        .join("; ");
      throw new Error(
        `lumberchunker --resplit-jsonl --dry-run failed (exit=${res.exitCode}, invalid=${invalid.length}): ${sample || err}`,
      );
    }
    return items;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function segmentBatch(
  jobs: ReadonlyArray<{ sourcePath: string; sourceSha256: string; sourceBytes: Uint8Array }>,
  opts: {
    cacheDir: string;
    strataBaseUrl: string;
    strataModel: string;
    strataApiKey: string;
    onProgress?: (ev: SegmentProgressEvent) => void;
  },
): Promise<SegmentProgressEvent[]> {
  if (jobs.length === 0) return [];
  const { tempDir, manifestPath } = buildTempManifest(jobs, opts.cacheDir);
  try {
    const proc = Bun.spawn(
      ["python3", "-B", LUMBERCHUNKER_PY, "--batch-jsonl", manifestPath],
      {
        env: buildStrataChildEnv(opts),
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const events = await streamNdjson<SegmentProgressEvent>(proc.stdout, opts.onProgress);
    const exitCode = await proc.exited;
    const stderrText = await new Response(proc.stderr).text();
    const failed = events.filter((e) => e.status === "failed");
    if (exitCode !== 0 || failed.length > 0) {
      const sampleErr = failed
        .slice(0, 3)
        .map((f) => `${f.source_path}: ${f.error ?? "unknown"}`)
        .join("; ");
      throw new Error(
        `lumberchunker --batch-jsonl failed (exit=${exitCode}, failed=${failed.length}): ${sampleErr || stderrText.trim()}`,
      );
    }

    // Validate every non-empty file produced valid cached JSONL
    for (const job of jobs) {
      if (job.sourceBytes.length === 0) continue;
      const loaded = loadCachedShards(opts.cacheDir, job.sourceSha256, job.sourceBytes);
      if (!loaded) {
        throw new Error(`Post-segmentation shard cache validation failed for ${job.sourcePath}`);
      }
    }

    return events;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function resplitSeedBatch(
  jobs: ReadonlyArray<ResplitSeedJob>,
  opts: {
    cacheDir: string;
    maxSpanTokens?: number;
    force?: boolean;
    strataBaseUrl: string;
    strataModel: string;
    strataApiKey: string;
    onProgress?: (ev: ResplitProgressEvent) => void;
  },
): Promise<ResplitProgressEvent[]> {
  if (jobs.length === 0) return [];
  const maxSpanTokens = opts.maxSpanTokens ?? 800;
  if (!Number.isSafeInteger(maxSpanTokens) || maxSpanTokens <= 0) {
    throw new Error(`maxSpanTokens must be a positive integer (got ${maxSpanTokens})`);
  }
  const { tempDir, manifestPath } = buildTempManifest(jobs, opts.cacheDir);
  try {
    const args = [
      "python3",
      "-B",
      LUMBERCHUNKER_PY,
      "--resplit-jsonl",
      manifestPath,
      "--max-span-tokens",
      String(maxSpanTokens),
    ];
    if (opts.force) args.push("--force");

    const proc = Bun.spawn(args, {
      env: buildStrataChildEnv(opts),
      stdout: "pipe",
      stderr: "pipe",
    });

    const events = await streamNdjson<ResplitProgressEvent>(proc.stdout, opts.onProgress);
    const exitCode = await proc.exited;
    const stderrText = await new Response(proc.stderr).text();
    const failed = events.filter((e) => e.status === "failed");
    if (exitCode !== 0 || failed.length > 0) {
      const sampleErr = failed
        .slice(0, 3)
        .map((f) => `${f.source_path}: ${f.error ?? "unknown"}`)
        .join("; ");
      throw new Error(
        `lumberchunker --resplit-jsonl failed (exit=${exitCode}, failed=${failed.length}): ${sampleErr || stderrText.trim()}`,
      );
    }

    // Validate every non-empty file produced valid cached JSONL
    for (const job of jobs) {
      if (job.sourceBytes.length === 0) continue;
      const loaded = loadCachedShards(opts.cacheDir, job.sourceSha256, job.sourceBytes);
      if (!loaded) {
        throw new Error(`Post-resplit shard cache validation failed for ${job.sourcePath}`);
      }
    }

    return events;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export type CacheSnapshotResult =
  | { status: "skipped"; reason: "not-a-git-repo" }
  | { status: "clean" }
  | { status: "committed"; commit: string; changedFiles: number };

function gitInCache(cacheDir: string, args: string[]): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const result = Bun.spawnSync(["git", "--no-replace-objects", "-C", cacheDir, ...args], {
    env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: Buffer.from(result.stdout).toString("utf8"),
    stderr: Buffer.from(result.stderr).toString("utf8"),
  };
}

/**
 * Commit one subdirectory of the cache directory into its own local-only Git repo.
 *
 * Only ever runs when `cacheDir/.git` exists directly (never lets git walk up
 * into the public parent workspace repo), never pushes, and stages only `subdir`
 * so transient files such as `write.lock` stay out of the history.
 */
export function snapshotLocalCacheRepo(
  cacheDir: string,
  message: string,
  subdir = "shards",
): CacheSnapshotResult {
  if (!existsSync(join(cacheDir, ".git"))) {
    return { status: "skipped", reason: "not-a-git-repo" };
  }
  if (isAbsolute(subdir) || subdir.split(/[\\/]/).includes("..") || subdir.trim() === "") {
    throw new Error(`subdir must be a relative path inside cacheDir: ${subdir}`);
  }
  if (!existsSync(join(cacheDir, subdir))) return { status: "clean" };

  const dirty = gitInCache(cacheDir, ["status", "--porcelain", "--", subdir]);
  if (dirty.exitCode !== 0) {
    throw new Error(`git status failed in ${cacheDir}: ${dirty.stderr.trim()}`);
  }
  const changedFiles = dirty.stdout.split("\n").filter((line) => line.trim() !== "").length;
  if (changedFiles === 0) return { status: "clean" };

  const added = gitInCache(cacheDir, ["add", "-A", "--", subdir]);
  if (added.exitCode !== 0) {
    throw new Error(`git add failed in ${cacheDir}: ${added.stderr.trim()}`);
  }

  const identity: string[] = [];
  if (!gitInCache(cacheDir, ["config", "user.name"]).stdout.trim()) {
    identity.push("-c", "user.name=zhiyi-wiki");
  }
  if (!gitInCache(cacheDir, ["config", "user.email"]).stdout.trim()) {
    identity.push("-c", "user.email=local@zhiyi-wiki");
  }
  const committed = gitInCache(cacheDir, [
    ...identity,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    message,
    "--",
    subdir,
  ]);
  if (committed.exitCode !== 0) {
    throw new Error(`git commit failed in ${cacheDir}: ${committed.stderr.trim()}`);
  }

  const head = gitInCache(cacheDir, ["rev-parse", "--short", "HEAD"]);
  if (head.exitCode !== 0) {
    throw new Error(`git rev-parse failed in ${cacheDir}: ${head.stderr.trim()}`);
  }
  return { status: "committed", commit: head.stdout.trim(), changedFiles };
}

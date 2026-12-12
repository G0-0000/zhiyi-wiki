import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";

export const SCHEMA_VERSION = "1";
export const LEXICAL_VERSION = "unicode61-cjk-bigram-v1";
const WRITE_LOCK_NAME = "write.lock";
const WRITE_LOCK_STALE_MS = 30 * 60_000;

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_RE = /[\p{L}\p{N}\p{M}]/u;

export interface ShardRow {
  byte_start: number;
  byte_end: number;
  text: string;
}

export interface VectorRecord {
  vector?: Float32Array;
  rawBytes?: Uint8Array;
  dimensions: number;
  inputMetadata: string;
}

export interface DocInventoryRow {
  sourcePath: string;
  sourceSha256: string;
  project: string;
  category: string | null;
  shardCount: number;
}

export interface ReusableShardsEntry {
  sourcePath: string;
  sourceSha256: string;
  jsonlBytes: Uint8Array;
  shardCount: number;
}

export interface ReusableVectorEntry {
  dimensions: number;
  embedding: Uint8Array;
  inputMetadata: string;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function shardKey(sourcePath: string, byteStart: number, byteEnd: number): string {
  return JSON.stringify([sourcePath, byteStart, byteEnd]);
}

export function tokenizeLexical(text: string): { lexical: string[]; cjk: string[] } {
  const lexical: string[] = [];
  const bigrams: string[] = [];
  let run: string[] = [];
  let kind: "word" | "cjk" | null = null;
  const flush = () => {
    if (kind === "word") lexical.push(run.join(""));
    if (kind === "cjk") {
      if (run.length === 1) bigrams.push(run[0]!);
      else for (let i = 0; i + 1 < run.length; i++) bigrams.push(run[i]! + run[i + 1]!);
    }
    run = [];
    kind = null;
  };
  for (const ch of text) {
    const next = CJK_RE.test(ch) ? "cjk" : WORD_RE.test(ch) ? "word" : null;
    if (next !== kind) flush();
    if (next) {
      kind = next;
      run.push(ch);
    }
  }
  flush();
  return { lexical, cjk: bigrams };
}

export function validateShardsJsonl(jsonlBytes: Uint8Array, sourceBytes: Uint8Array): ShardRow[] {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const text = decoder.decode(jsonlBytes);
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) {
    throw new Error("Shard JSONL contains no rows");
  }

  const rows: ShardRow[] = [];
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      throw new Error(`Shard JSONL line ${i + 1} is blank`);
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
      typeof rowText !== "string"
    ) {
      throw new Error(`Shard JSONL line ${i + 1} has invalid row fields`);
    }
    if (byteStart !== cursor || byteEnd <= byteStart || byteEnd > sourceBytes.length) {
      throw new Error(
        `Shard JSONL line ${i + 1} invalid byte span [${byteStart}, ${byteEnd}) expected start=${cursor}, sourceLen=${sourceBytes.length}`,
      );
    }
    const encoded = Buffer.from(rowText, "utf8");
    const expectedSlice = sourceBytes.subarray(byteStart, byteEnd);
    if (!encoded.equals(expectedSlice)) {
      throw new Error(`Shard JSONL line ${i + 1} text does not match source UTF-8 bytes`);
    }
    rows.push({ byte_start: byteStart, byte_end: byteEnd, text: rowText });
    cursor = byteEnd;
  }

  if (cursor !== sourceBytes.length) {
    throw new Error(`Shard JSONL ends at ${cursor}, expected ${sourceBytes.length}`);
  }
  return rows;
}

export function openWriteDb(dbPath: string): Database {
  const db = new Database(dbPath, { create: true, readwrite: true });
  db.exec("PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  const fk = db.query("PRAGMA foreign_keys").get() as { foreign_keys: number };
  if (fk.foreign_keys !== 1) {
    db.close();
    throw new Error("Failed to enable SQLite foreign_keys");
  }
  return db;
}

export function createIndexSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS wiki_shards (
      id INTEGER PRIMARY KEY, shard_key TEXT NOT NULL UNIQUE, source_path TEXT NOT NULL,
      byte_start INTEGER NOT NULL, byte_end INTEGER NOT NULL, project TEXT NOT NULL, category TEXT,
      text TEXT NOT NULL, content_sha256 TEXT NOT NULL, source_sha256 TEXT NOT NULL,
      source_hash_kind TEXT NOT NULL DEFAULT 'jsonl_reassembled' CHECK(source_hash_kind='jsonl_reassembled'),
      jsonl_sha256 TEXT NOT NULL, lexical_terms TEXT NOT NULL, cjk_terms TEXT NOT NULL,
      CHECK(byte_start>=0 AND byte_end>byte_start), UNIQUE(source_path,byte_start,byte_end)
    );
    CREATE INDEX IF NOT EXISTS wiki_project_idx ON wiki_shards(project);
    CREATE INDEX IF NOT EXISTS wiki_category_idx ON wiki_shards(category);
    CREATE VIRTUAL TABLE IF NOT EXISTS wiki_fts USING fts5(lexical_terms,cjk_terms,content='wiki_shards',content_rowid='id',tokenize='unicode61');
    CREATE TABLE IF NOT EXISTS wiki_models (model_id TEXT PRIMARY KEY, dimensions INTEGER NOT NULL CHECK(dimensions>0));
    CREATE TABLE IF NOT EXISTS wiki_embeddings (
      shard_id INTEGER NOT NULL REFERENCES wiki_shards(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL REFERENCES wiki_models(model_id), content_sha256 TEXT NOT NULL,
      dimensions INTEGER NOT NULL CHECK(dimensions>0), embedding BLOB NOT NULL,
      input_metadata TEXT NOT NULL, PRIMARY KEY(shard_id,model_id), CHECK(length(embedding)=dimensions*4)
    );
    CREATE TRIGGER IF NOT EXISTS wiki_ai AFTER INSERT ON wiki_shards BEGIN
      INSERT INTO wiki_fts(rowid,lexical_terms,cjk_terms) VALUES(new.id,new.lexical_terms,new.cjk_terms);
    END;
    CREATE TRIGGER IF NOT EXISTS wiki_ad AFTER DELETE ON wiki_shards BEGIN
      INSERT INTO wiki_fts(wiki_fts,rowid,lexical_terms,cjk_terms) VALUES('delete',old.id,old.lexical_terms,old.cjk_terms);
    END;
    CREATE TRIGGER IF NOT EXISTS wiki_au AFTER UPDATE ON wiki_shards BEGIN
      INSERT INTO wiki_fts(wiki_fts,rowid,lexical_terms,cjk_terms) VALUES('delete',old.id,old.lexical_terms,old.cjk_terms);
      INSERT INTO wiki_fts(rowid,lexical_terms,cjk_terms) VALUES(new.id,new.lexical_terms,new.cjk_terms);
      DELETE FROM wiki_embeddings WHERE shard_id=new.id AND old.content_sha256<>new.content_sha256;
    END;
  `);
}

export function ensureModelRow(db: Database, modelId: string, dimensions: number): void {
  db.query("INSERT OR IGNORE INTO wiki_models(model_id, dimensions) VALUES(?, ?)").run(
    modelId,
    dimensions,
  );
  const existing = db
    .query("SELECT dimensions FROM wiki_models WHERE model_id = ?")
    .get(modelId) as { dimensions: number } | null;
  if (!existing || existing.dimensions !== dimensions) {
    throw new Error(
      `Model ${modelId} dimensions mismatch: DB=${existing?.dimensions}, got=${dimensions}`,
    );
  }
}

export function insertDocumentShards(
  db: Database,
  doc: {
    sourcePath: string;
    project: string;
    category: string | null;
    sourceSha256: string;
    jsonlSha256: string;
    rows: readonly ShardRow[];
  },
  modelId: string,
  vectors: readonly VectorRecord[],
): number {
  if (doc.rows.length === 0 || doc.rows.length !== vectors.length) {
    throw new Error(
      `Vector count mismatch for ${doc.sourcePath}: rows=${doc.rows.length}, vectors=${vectors.length}`,
    );
  }

  db.query("DELETE FROM wiki_shards WHERE source_path = ?").run(doc.sourcePath);

  const insertShardStmt = db.query(`
    INSERT INTO wiki_shards(
      shard_key, source_path, byte_start, byte_end, project, category,
      text, content_sha256, source_sha256, jsonl_sha256, lexical_terms, cjk_terms
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertVecStmt = db.query(`
    INSERT INTO wiki_embeddings(shard_id, model_id, content_sha256, dimensions, embedding, input_metadata)
    VALUES(?, ?, ?, ?, ?, ?)
  `);

  for (let i = 0; i < doc.rows.length; i++) {
    const row = doc.rows[i]!;
    const vec = vectors[i]!;
    ensureModelRow(db, modelId, vec.dimensions);

    let blob: Uint8Array;
    if (vec.rawBytes) {
      if (vec.rawBytes.byteLength !== vec.dimensions * 4) {
        throw new Error(`Invalid raw vector byte length for ${doc.sourcePath}`);
      }
      blob = vec.rawBytes;
    } else if (vec.vector) {
      if (vec.vector.length !== vec.dimensions) {
        throw new Error(`Invalid Float32Array length for ${doc.sourcePath}`);
      }
      blob = new Uint8Array(vec.vector.buffer, vec.vector.byteOffset, vec.vector.byteLength);
    } else {
      throw new Error(`Missing vector bytes for ${doc.sourcePath}`);
    }

    const contentSha256 = sha256Hex(row.text);
    const key = shardKey(doc.sourcePath, row.byte_start, row.byte_end);
    const tokens = tokenizeLexical(row.text);

    const shardRes = insertShardStmt.run(
      key,
      doc.sourcePath,
      row.byte_start,
      row.byte_end,
      doc.project,
      doc.category,
      row.text,
      contentSha256,
      doc.sourceSha256,
      doc.jsonlSha256,
      tokens.lexical.join(" "),
      tokens.cjk.join(" "),
    );
    const shardId = Number(shardRes.lastInsertRowid);
    insertVecStmt.run(
      shardId,
      modelId,
      contentSha256,
      vec.dimensions,
      blob,
      vec.inputMetadata,
    );
  }

  return doc.rows.length;
}

export function deleteDocuments(db: Database, sourcePaths: readonly string[]): number {
  const stmt = db.query("DELETE FROM wiki_shards WHERE source_path = ?");
  let deleted = 0;
  for (const p of sourcePaths) {
    const res = stmt.run(p);
    deleted += res.changes;
  }
  return deleted;
}

export function deleteProject(db: Database, projectId: string): number {
  return db.query("DELETE FROM wiki_shards WHERE project = ?").run(projectId).changes;
}

export function updateDocumentProjectMeta(
  db: Database,
  updates: ReadonlyArray<{ sourcePath: string; project: string; category: string | null }>,
): number {
  const stmt = db.query("UPDATE wiki_shards SET project = ?, category = ? WHERE source_path = ?");
  let updated = 0;
  for (const u of updates) {
    updated += stmt.run(u.project, u.category, u.sourcePath).changes;
  }
  return updated;
}

export function updateIndexMetadata(
  db: Database,
  opts: {
    sourceCommit?: string;
    sourceRoot?: string;
    policySha256?: string;
    updatedAt?: string;
    preserveExistingCommit?: boolean;
  } = {},
): string {
  const rows = db
    .query(
      "SELECT shard_key, project, content_sha256, jsonl_sha256 FROM wiki_shards ORDER BY shard_key",
    )
    .all();
  const snapshot = sha256Hex(JSON.stringify(rows));
  const upsert = db.query(
    "INSERT INTO metadata(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  );
  upsert.run("snapshot", snapshot);
  upsert.run("schema_version", SCHEMA_VERSION);
  upsert.run("lexical_version", LEXICAL_VERSION);
  if (opts.updatedAt) upsert.run("updated_at", opts.updatedAt);
  if (opts.sourceCommit && !opts.preserveExistingCommit) {
    upsert.run("source_commit", opts.sourceCommit);
  }
  if (opts.sourceRoot) upsert.run("source_root", opts.sourceRoot);
  if (opts.policySha256) upsert.run("policy_sha256", opts.policySha256);
  return snapshot;
}

export function verifyIndexDb(
  db: Database,
  expectedModelId?: string,
): { shards: number; docs: number; vectors: number } {
  const fk = db.query("PRAGMA foreign_key_check").all();
  if (fk.length !== 0) {
    throw new Error(`verifyIndexDb: foreign key violation (${fk.length} rows)`);
  }
  const qc = db.query("PRAGMA quick_check").get() as { quick_check: string };
  if (qc.quick_check !== "ok") {
    throw new Error(`verifyIndexDb: quick_check returned ${qc.quick_check}`);
  }
  db.query("INSERT INTO wiki_fts(wiki_fts, rank) VALUES('integrity-check', 1)").run();

  const meta = new Map<string, string>();
  for (const row of db.query("SELECT key, value FROM metadata").all() as Array<{
    key: string;
    value: string;
  }>) {
    meta.set(row.key, row.value);
  }
  if (meta.get("schema_version") !== SCHEMA_VERSION) {
    throw new Error(`verifyIndexDb: schema_version=${meta.get("schema_version")}`);
  }
  if (meta.get("lexical_version") !== LEXICAL_VERSION) {
    throw new Error(`verifyIndexDb: lexical_version=${meta.get("lexical_version")}`);
  }
  if (!meta.get("snapshot")) {
    throw new Error("verifyIndexDb: missing snapshot metadata");
  }

  const badEmbeddings = db
    .query(
      `SELECT count(*) AS n FROM wiki_embeddings e
       LEFT JOIN wiki_shards s ON s.id = e.shard_id
       LEFT JOIN wiki_models m ON m.model_id = e.model_id
       WHERE s.id IS NULL OR m.model_id IS NULL
         OR e.content_sha256 <> s.content_sha256
         OR e.dimensions <> m.dimensions
         OR length(e.embedding) <> e.dimensions * 4`,
    )
    .get() as { n: number };
  if (badEmbeddings.n !== 0) {
    throw new Error(`verifyIndexDb: ${badEmbeddings.n} invalid or orphaned embeddings`);
  }

  const shards = (db.query("SELECT count(*) AS n FROM wiki_shards").get() as { n: number }).n;
  const docs = (
    db.query("SELECT count(DISTINCT source_path) AS n FROM wiki_shards").get() as { n: number }
  ).n;

  let vectors = (db.query("SELECT count(*) AS n FROM wiki_embeddings").get() as { n: number }).n;
  if (expectedModelId) {
    if (shards > 0) {
      const modelRow = db
        .query("SELECT dimensions FROM wiki_models WHERE model_id = ?")
        .get(expectedModelId) as { dimensions: number } | null;
      if (!modelRow) {
        throw new Error(`verifyIndexDb: missing wiki_models entry for ${expectedModelId}`);
      }
      vectors = (
        db
          .query("SELECT count(*) AS n FROM wiki_embeddings WHERE model_id = ?")
          .get(expectedModelId) as { n: number }
      ).n;
      if (vectors !== shards) {
        throw new Error(`verifyIndexDb: vectors=${vectors} != shards=${shards} for ${expectedModelId}`);
      }
    }
  } else if (vectors !== shards) {
    throw new Error(`verifyIndexDb: total vectors=${vectors} != shards=${shards}`);
  }

  for (const row of db.query("SELECT shard_key, text, content_sha256 FROM wiki_shards").iterate() as Iterable<{
    shard_key: string;
    text: string;
    content_sha256: string;
  }>) {
    if (sha256Hex(row.text) !== row.content_sha256) {
      throw new Error(`verifyIndexDb: content_sha256 mismatch on ${row.shard_key}`);
    }
  }

  return { shards, docs, vectors };
}

export function readDbDocInventory(dbPath: string): Map<string, DocInventoryRow> {
  const result = new Map<string, DocInventoryRow>();
  if (!existsSync(dbPath)) return result;
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .query(
        `SELECT source_path, min(source_sha256) AS source_sha256, min(project) AS project,
                min(category) AS category, count(*) AS shard_count
         FROM wiki_shards GROUP BY source_path`,
      )
      .all() as Array<{
      source_path: string;
      source_sha256: string;
      project: string;
      category: string | null;
      shard_count: number;
    }>;
    for (const r of rows) {
      result.set(r.source_path, {
        sourcePath: r.source_path,
        sourceSha256: r.source_sha256,
        project: r.project,
        category: r.category,
        shardCount: r.shard_count,
      });
    }
    return result;
  } finally {
    db.close();
  }
}

export function readReusableShardsFromDb(dbPath: string): Map<string, ReusableShardsEntry> {
  const bySourceSha = new Map<string, ReusableShardsEntry>();
  if (!existsSync(dbPath)) return bySourceSha;
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .query(
        `SELECT source_path, byte_start, byte_end, text, source_sha256
         FROM wiki_shards ORDER BY source_path, byte_start`,
      )
      .iterate() as Iterable<{
      source_path: string;
      byte_start: number;
      byte_end: number;
      text: string;
      source_sha256: string;
    }>;

    let curPath: string | null = null;
    let curSha = "";
    let curRows: ShardRow[] = [];
    const flush = () => {
      if (!curPath || curRows.length === 0) return;
      if (bySourceSha.has(curSha)) return;
      let cursor = 0;
      let valid = true;
      for (const r of curRows) {
        if (r.byte_start !== cursor || r.byte_end <= r.byte_start) {
          valid = false;
          break;
        }
        if (Buffer.byteLength(r.text, "utf8") !== r.byte_end - r.byte_start) {
          valid = false;
          break;
        }
        cursor = r.byte_end;
      }
      if (!valid) return;
      const reassembled = Buffer.concat(curRows.map((r) => Buffer.from(r.text, "utf8")));
      if (sha256Hex(reassembled) !== curSha) return;
      const jsonlStr =
        curRows.map((r) => JSON.stringify(r)).join("\n") + "\n";
      bySourceSha.set(curSha, {
        sourcePath: curPath,
        sourceSha256: curSha,
        jsonlBytes: Buffer.from(jsonlStr, "utf8"),
        shardCount: curRows.length,
      });
    };

    for (const r of rows) {
      if (r.source_path !== curPath) {
        flush();
        curPath = r.source_path;
        curSha = r.source_sha256;
        curRows = [];
      }
      curRows.push({ byte_start: r.byte_start, byte_end: r.byte_end, text: r.text });
    }
    flush();
    return bySourceSha;
  } finally {
    db.close();
  }
}

export function readReusableVectorsFromDb(
  dbPath: string,
  modelId: string,
): Map<string, ReusableVectorEntry> {
  const byContentSha = new Map<string, ReusableVectorEntry>();
  if (!existsSync(dbPath)) return byContentSha;
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .query(
        `SELECT content_sha256, dimensions, embedding, input_metadata
         FROM wiki_embeddings WHERE model_id = ?`,
      )
      .iterate(modelId) as Iterable<{
      content_sha256: string;
      dimensions: number;
      embedding: Uint8Array;
      input_metadata: string;
    }>;
    for (const r of rows) {
      if (byContentSha.has(r.content_sha256)) continue;
      if (r.dimensions <= 0 || r.embedding.byteLength !== r.dimensions * 4) continue;
      byContentSha.set(r.content_sha256, {
        dimensions: r.dimensions,
        embedding: new Uint8Array(r.embedding),
        inputMetadata: r.input_metadata,
      });
    }
    return byContentSha;
  } finally {
    db.close();
  }
}

interface LockPayload {
  pid: number;
  nonce: string;
  procStart: string | null;
  startedAt: string;
}

function processStartToken(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close < 0) return null;
    const fields = raw.slice(close + 1).trim().split(/\s+/);
    const token = fields[19];
    return token && /^\d+$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

function isLockStale(lockPath: string): { stale: boolean; raw: string | null } {
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { stale: true, raw: null };
    }
    throw error;
  }
  let mtimeMs = Date.now();
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    // ignore vanished
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.pid === "number" && parsed.pid > 0) {
      try {
        process.kill(parsed.pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          return { stale: true, raw };
        }
      }
      if (typeof parsed.procStart === "string" && /^\d+$/.test(parsed.procStart)) {
        return { stale: processStartToken(parsed.pid) !== parsed.procStart, raw };
      }
    }
  } catch {
    // fallback to age check
  }
  return { stale: Date.now() - mtimeMs > WRITE_LOCK_STALE_MS, raw };
}

export function acquireWriteLock(lockDir: string): { release: () => void } {
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const lockPath = join(lockDir, WRITE_LOCK_NAME);
  const raw = `${JSON.stringify({
    pid: process.pid,
    nonce: randomBytes(8).toString("hex"),
    procStart: processStartToken(process.pid),
    startedAt: new Date().toISOString(),
  })}\n`;

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const check = isLockStale(lockPath);
      if (attempt === 0 && check.stale) {
        try {
          if (check.raw === null || readFileSync(lockPath, "utf8") === check.raw) {
            unlinkSync(lockPath);
          }
        } catch (unlinkErr) {
          if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkErr;
        }
        continue;
      }
      throw new Error(`Write lock held at ${lockPath}; another index build is running`);
    }
    try {
      writeSync(fd, raw);
    } catch (error) {
      try {
        unlinkSync(lockPath);
      } catch {
        // best effort
      }
      throw error;
    } finally {
      closeSync(fd);
    }
    return {
      release: () => {
        try {
          if (readFileSync(lockPath, "utf8") === raw) unlinkSync(lockPath);
        } catch {
          // already removed
        }
      },
    };
  }

  throw new Error(`Failed to acquire write lock at ${lockPath}`);
}

export function stageAndSwapDb<T>(opts: {
  targetPath: string;
  mode: "create" | "copy";
  expectedModelId?: string;
  backup?: boolean;
  lockDir: string;
  mutate: (db: Database) => T;
}): { result: T; stats: { shards: number; docs: number; vectors: number } } {
  if (opts.mode === "copy" && !existsSync(opts.targetPath)) {
    throw new Error(`Target index DB does not exist for incremental update: ${opts.targetPath}`);
  }

  const lock = acquireWriteLock(opts.lockDir);
  const parent = dirname(opts.targetPath);
  mkdirSync(parent, { recursive: true });
  const tempPath = `${opts.targetPath}.${randomUUID()}.tmp`;

  try {
    if (opts.mode === "copy") {
      copyFileSync(opts.targetPath, tempPath);
    }
    const db = openWriteDb(tempPath);
    let result: T;
    let stats: { shards: number; docs: number; vectors: number };
    try {
      if (opts.mode === "create") createIndexSchema(db);
      result = db.transaction(() => opts.mutate(db))();
      stats = verifyIndexDb(db, opts.expectedModelId);
    } finally {
      db.close();
    }

    if (opts.backup && existsSync(opts.targetPath)) {
      copyFileSync(opts.targetPath, `${opts.targetPath}.bak`);
    }
    renameSync(tempPath, opts.targetPath);
    return { result, stats };
  } finally {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // best effort
      }
    }
    lock.release();
  }
}

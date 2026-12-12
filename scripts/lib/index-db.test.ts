import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  acquireWriteLock,
  createIndexSchema,
  deleteDocuments,
  deleteProject,
  insertDocumentShards,
  openWriteDb,
  readDbDocInventory,
  readReusableShardsFromDb,
  readReusableVectorsFromDb,
  sha256Hex,
  stageAndSwapDb,
  tokenizeLexical,
  updateDocumentProjectMeta,
  updateIndexMetadata,
  validateShardsJsonl,
  verifyIndexDb,
} from "./index-db";
import { searchWikiHybrid } from "/var/lib/docker/pr-workspaces/magic-context/magic-context/packages/plugin/src/features/magic-context/wiki-hybrid-search.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync("/tmp/zhiyi-index-db-test-");
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("tokenizeLexical", () => {
  test("matches CJK bigram and ASCII lexical rules", () => {
    expect(tokenizeLexical("热")).toEqual({ lexical: [], cjk: ["热"] });
    expect(tokenizeLexical("对话缓存")).toEqual({
      lexical: [],
      cjk: ["对话", "话缓", "缓存"],
    });
    expect(tokenizeLexical("Strata_slot-v2 缓存槽")).toEqual({
      lexical: ["Strata", "slot", "v2"],
      cjk: ["缓存", "存槽"],
    });
  });
});

describe("validateShardsJsonl", () => {
  test("accepts exact contiguous UTF-8 byte spans and rejects gaps/overlaps/corruption", () => {
    const part1 = "# 标题\n第一段";
    const part2 = "第二段内容。\n";
    const source = Buffer.from(part1 + part2, "utf8");
    const b1 = Buffer.byteLength(part1, "utf8");
    const b2 = source.length;
    const goodJsonl = Buffer.from(
      `${JSON.stringify({ byte_start: 0, byte_end: b1, text: part1 })}\n${JSON.stringify({
        byte_start: b1,
        byte_end: b2,
        text: part2,
      })}\n`,
      "utf8",
    );

    const rows = validateShardsJsonl(goodJsonl, source);
    expect(rows.length).toBe(2);
    expect(rows[0]!.text).toBe(part1);
    expect(rows[1]!.byte_end).toBe(b2);

    // Gap
    const gapJsonl = Buffer.from(
      `${JSON.stringify({ byte_start: 0, byte_end: b1 - 1, text: part1 })}\n`,
      "utf8",
    );
    expect(() => validateShardsJsonl(gapJsonl, source)).toThrow();

    // Text mismatch
    const wrongText = Buffer.from(
      `${JSON.stringify({ byte_start: 0, byte_end: b2, text: "X".repeat(part1.length + part2.length) })}\n`,
      "utf8",
    );
    expect(() => validateShardsJsonl(wrongText, source)).toThrow();
  });
});

describe("index-db lifecycle, reuse & searchWikiHybrid compatibility", () => {
  test("CRUD, vector preservation on reattribute, cascade delete, reuse readers, and searchWikiHybrid", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "wiki.db");
    const lockDir = join(dir, "locks");
    const modelId = "test-model:wiki-input:unit";

    const doc1 = "# Strata Slot\nStrata 对话缓存槽用于保存 KV 状态。\n";
    const doc2 = "# Pi Skills\nPi loads skills from workspace folders.\n";
    const buf1 = Buffer.from(doc1, "utf8");
    const buf2 = Buffer.from(doc2, "utf8");
    const sha1 = sha256Hex(buf1);
    const sha2 = sha256Hex(buf2);

    const vec1 = new Float32Array([1, 0, 0, 0]);
    const vec2 = new Float32Array([0, 1, 0, 0]);

    const { stats } = stageAndSwapDb({
      targetPath: dbPath,
      mode: "create",
      expectedModelId: modelId,
      lockDir,
      mutate: (db) => {
        insertDocumentShards(
          db,
          {
            sourcePath: "backend/strata/slot.md",
            project: "strata",
            category: "inference",
            sourceSha256: sha1,
            jsonlSha256: sha256Hex("j1"),
            rows: [{ byte_start: 0, byte_end: buf1.length, text: doc1 }],
          },
          modelId,
          [{ vector: vec1, dimensions: 4, inputMetadata: "{}" }],
        );
        insertDocumentShards(
          db,
          {
            sourcePath: "agent/pi/skills.md",
            project: "pi",
            category: "agents",
            sourceSha256: sha2,
            jsonlSha256: sha256Hex("j2"),
            rows: [{ byte_start: 0, byte_end: buf2.length, text: doc2 }],
          },
          modelId,
          [{ vector: vec2, dimensions: 4, inputMetadata: "{}" }],
        );
        updateIndexMetadata(db, {
          sourceCommit: "abc123",
          sourceRoot: "/tmp/sources",
          policySha256: "pol123",
        });
      },
    });

    expect(stats).toEqual({ shards: 2, docs: 2, vectors: 2 });

    // Real runtime compatibility check against magic-context's searchWikiHybrid!
    const hits = searchWikiHybrid({
      dbPath,
      embeddingModelId: modelId,
      queryVectors: [new Float32Array([0.99, 0.05, 0, 0])],
      limit: 5,
      plan: {
        queries: [
          {
            mode: "multiGrep_literal",
            projects: ["strata"],
            categories: ["inference"],
            keywords: ["缓存槽", "Strata"],
            core_keywords: ["缓存槽"],
            must_keywords: [],
          },
        ],
        embedding_queries: ["Strata slot cache"],
      },
    });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]).toEqual({
      path: "backend/strata/slot.md",
      startByte: 0,
      endByte: buf1.length,
      text: doc1,
      score: hits[0]!.score,
    });

    // Check reuse readers
    const reusableShards = readReusableShardsFromDb(dbPath);
    expect(reusableShards.has(sha1)).toBe(true);
    expect(reusableShards.get(sha1)!.shardCount).toBe(1);
    const reusableVecs = readReusableVectorsFromDb(dbPath, modelId);
    expect(reusableVecs.has(sha256Hex(doc1))).toBe(true);

    // Reattribute project without losing embeddings
    stageAndSwapDb({
      targetPath: dbPath,
      mode: "copy",
      expectedModelId: modelId,
      backup: true,
      lockDir,
      mutate: (db) => {
        const changed = updateDocumentProjectMeta(db, [
          { sourcePath: "agent/pi/skills.md", project: "_general", category: null },
        ]);
        expect(changed).toBe(1);
        updateIndexMetadata(db, { preserveExistingCommit: true });
      },
    });
    expect(existsSync(`${dbPath}.bak`)).toBe(true);
    const inv = readDbDocInventory(dbPath);
    expect(inv.get("agent/pi/skills.md")?.project).toBe("_general");

    // Delete single document & delete project cascade cleanly
    stageAndSwapDb({
      targetPath: dbPath,
      mode: "copy",
      expectedModelId: modelId,
      lockDir,
      mutate: (db) => {
        expect(deleteDocuments(db, ["backend/strata/slot.md"])).toBe(1);
        expect(deleteProject(db, "_general")).toBe(1);
        updateIndexMetadata(db, { preserveExistingCommit: true });
      },
    });
    const finalDb = openWriteDb(dbPath);
    try {
      expect(verifyIndexDb(finalDb, modelId)).toEqual({ shards: 0, docs: 0, vectors: 0 });
    } finally {
      finalDb.close();
    }
  });

  test("write lock prevents concurrent access, breaks stale lock, and stageAndSwapDb rolls back on failure", () => {
    const dir = makeTempDir();
    const lockDir = join(dir, "locks");
    const dbPath = join(dir, "atomic.db");

    const lock = acquireWriteLock(lockDir);
    expect(() => acquireWriteLock(lockDir)).toThrow(/Write lock held/);
    lock.release();

    // Dead PID stale lock is recovered automatically
    writeFileSync(
      join(lockDir, "write.lock"),
      JSON.stringify({ pid: 999999, nonce: "dead", procStart: "1", startedAt: "2020-01-01" }),
    );
    const recovered = acquireWriteLock(lockDir);
    recovered.release();

    // Seed valid DB, then fail mid-mutation -> original DB untouched
    stageAndSwapDb({
      targetPath: dbPath,
      mode: "create",
      lockDir,
      mutate: (db) => {
        updateIndexMetadata(db, { sourceCommit: "good-commit" });
      },
    });
    const beforeBytes = readFileSync(dbPath);

    expect(() =>
      stageAndSwapDb({
        targetPath: dbPath,
        mode: "copy",
        lockDir,
        mutate: (db) => {
          updateIndexMetadata(db, { sourceCommit: "bad-commit" });
          throw new Error("simulated crash");
        },
      }),
    ).toThrow("simulated crash");

    expect(readFileSync(dbPath)).toEqual(beforeBytes);
    const ro = new Database(dbPath, { readonly: true });
    try {
      const row = ro.query("SELECT value FROM metadata WHERE key='source_commit'").get() as {
        value: string;
      };
      expect(row.value).toBe("good-commit");
    } finally {
      ro.close();
    }
  });
});

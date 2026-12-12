import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discoverRunsMatches } from "./chunker";
import { sha256Hex } from "./index-db";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync("/tmp/zhiyi-chunker-test-");
  tempDirs.push(dir);
  return dir;
}

function makeShardsJsonl(parts: string[]): string {
  let cursor = 0;
  return (
    parts
      .map((text) => {
        const byteStart = cursor;
        const byteEnd = cursor + Buffer.byteLength(text, "utf8");
        cursor = byteEnd;
        return JSON.stringify({ byte_start: byteStart, byte_end: byteEnd, text });
      })
      .join("\n") + "\n"
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("discoverRunsMatches", () => {
  test("matches nested valid UTF-8 shard JSONL by exact reassembled SHA-256 and ignores corrupt/mismatched files", () => {
    const dir = makeTempDir();
    const nested = join(dir, "run-a", "sub");
    mkdirSync(nested, { recursive: true });

    const part1 = "# 标题\n第一段内容。\n";
    const part2 = "Second paragraph with ASCII.\n";
    const sourceBytes = new Uint8Array(Buffer.from(part1 + part2, "utf8"));
    const sourceSha = sha256Hex(sourceBytes);

    const validPath = join(nested, "doc.md.jsonl");
    writeFileSync(validPath, makeShardsJsonl([part1, part2]), "utf8");

    // Non-shard status file
    writeFileSync(join(dir, "status.jsonl"), '{"file":"doc.md","status":"ok"}\n', "utf8");
    // Corrupt JSON
    writeFileSync(join(dir, "broken.md.jsonl"), "{not-json\n", "utf8");
    // Empty file
    writeFileSync(join(dir, "empty.md.jsonl"), "", "utf8");
    // Invalid UTF-8 bytes
    writeFileSync(join(dir, "bad-utf8.md.jsonl"), Buffer.from([0xff, 0xfe, 0x0a]));
    // Non-contiguous span (gap)
    writeFileSync(
      join(dir, "gap.md.jsonl"),
      `${JSON.stringify({ byte_start: 1, byte_end: sourceBytes.length, text: part1 + part2 })}\n`,
      "utf8",
    );
    // Byte length mismatch
    writeFileSync(
      join(dir, "badlen.md.jsonl"),
      `${JSON.stringify({ byte_start: 0, byte_end: 5, text: part1 })}\n`,
      "utf8",
    );
    // Valid JSONL for a different document not in wantedBySha
    writeFileSync(join(dir, "other.md.jsonl"), makeShardsJsonl(["unrelated content\n"]), "utf8");

    const wanted = new Map<string, Uint8Array>([[sourceSha, sourceBytes]]);
    const matches = discoverRunsMatches(dir, wanted);

    expect(matches.size).toBe(1);
    const hit = matches.get(sourceSha)!;
    expect(hit.jsonlPath).toBe(validPath);
    expect(hit.sourceSha256).toBe(sourceSha);
    expect(hit.shardCount).toBe(2);
    expect(hit.maxShardBytes).toBe(
      Math.max(Buffer.byteLength(part1, "utf8"), Buffer.byteLength(part2, "utf8")),
    );
  });

  test("selects deterministically: smallest maxShardBytes -> higher shardCount -> newest mtimeMs -> lexical path", () => {
    const dir = makeTempDir();
    // 20-byte ASCII document: "aaaaabbbbbcccccddddd"
    const content = "aaaaabbbbbcccccddddd";
    const bytes = new Uint8Array(Buffer.from(content, "utf8"));
    const sha = sha256Hex(bytes);
    const wanted = new Map<string, Uint8Array>([[sha, bytes]]);

    // 1) Smaller maxShardBytes wins even if older mtime
    const pLarge = join(dir, "a-large.jsonl");
    const pSmall = join(dir, "z-small.jsonl");
    writeFileSync(pLarge, makeShardsJsonl(["aaaaabbbbbccccc", "ddddd"]), "utf8"); // max=15, count=2
    writeFileSync(pSmall, makeShardsJsonl(["aaaaabbbbb", "cccccddddd"]), "utf8"); // max=10, count=2
    utimesSync(pLarge, new Date("2026-06-01T00:00:00Z"), new Date("2026-06-01T00:00:00Z"));
    utimesSync(pSmall, new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));

    expect(discoverRunsMatches(dir, wanted).get(sha)?.jsonlPath).toBe(pSmall);

    // 2) Same maxShardBytes (10), higher shardCount (3 vs 2) wins even if older
    const pMoreShards = join(dir, "m-more-shards.jsonl");
    writeFileSync(pMoreShards, makeShardsJsonl(["aaaaabbbbb", "ccccc", "ddddd"]), "utf8"); // max=10, count=3
    utimesSync(pMoreShards, new Date("2024-01-01T00:00:00Z"), new Date("2024-01-01T00:00:00Z"));

    expect(discoverRunsMatches(dir, wanted).get(sha)?.jsonlPath).toBe(pMoreShards);

    // 3) Same maxShardBytes (10) & same shardCount (3), newest mtimeMs wins
    const pNewer = join(dir, "z-newer.jsonl");
    writeFileSync(pNewer, makeShardsJsonl(["aaaaabbbbb", "ccccc", "ddddd"]), "utf8");
    const tNew = new Date("2026-10-01T00:00:00Z");
    utimesSync(pNewer, tNew, tNew);

    expect(discoverRunsMatches(dir, wanted).get(sha)?.jsonlPath).toBe(pNewer);

    // 4) Same maxShardBytes (10), shardCount (3), and mtimeMs -> lexical path wins
    const pLex = join(dir, "a-lex.jsonl");
    writeFileSync(pLex, makeShardsJsonl(["aaaaabbbbb", "ccccc", "ddddd"]), "utf8");
    utimesSync(pLex, tNew, tNew);

    expect(discoverRunsMatches(dir, wanted).get(sha)?.jsonlPath).toBe(pLex);
  });

  test("returns empty map for missing runsDir or empty wantedBySha", () => {
    const dir = makeTempDir();
    expect(discoverRunsMatches(join(dir, "nonexistent"), new Map([["abc", new Uint8Array([1])]])).size).toBe(0);
    expect(discoverRunsMatches(dir, new Map()).size).toBe(0);
  });
});

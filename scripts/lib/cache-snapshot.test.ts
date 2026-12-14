import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshotLocalCacheRepo } from "./chunker";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync("/tmp/zhiyi-cache-snap-test-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${Buffer.from(res.stderr).toString("utf8")}`);
  }
  return Buffer.from(res.stdout).toString("utf8");
}

function initRepo(dir: string): string {
  const cacheDir = join(dir, "cache");
  mkdirSync(join(cacheDir, "shards", "lumberchunker-v1"), { recursive: true });
  git(cacheDir, ["init", "-q"]);
  git(cacheDir, ["config", "user.name", "test"]);
  git(cacheDir, ["config", "user.email", "test@example.com"]);
  return cacheDir;
}

describe("snapshotLocalCacheRepo", () => {
  test("skips a directory that is not its own git repo", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "shards"), { recursive: true });
    expect(snapshotLocalCacheRepo(dir, "noop")).toEqual({
      status: "skipped",
      reason: "not-a-git-repo",
    });
  });

  test("reports clean when only transient files changed", () => {
    const cacheDir = initRepo(makeTempDir());
    writeFileSync(join(cacheDir, "write.lock"), "{}");
    expect(snapshotLocalCacheRepo(cacheDir, "noop")).toEqual({ status: "clean" });
  });

  test("commits new shards, leaves write.lock untracked, then reports clean", () => {
    const cacheDir = initRepo(makeTempDir());
    writeFileSync(join(cacheDir, "write.lock"), "{}");
    writeFileSync(
      join(cacheDir, "shards", "lumberchunker-v1", "abc.jsonl"),
      '{"byte_start":0,"byte_end":3,"text":"abc"}\n',
    );

    const first = snapshotLocalCacheRepo(cacheDir, "cache: test snapshot");
    expect(first.status).toBe("committed");
    if (first.status !== "committed") throw new Error("unreachable");
    expect(first.changedFiles).toBe(1);
    expect(first.commit).toMatch(/^[0-9a-f]{7,}$/);

    const tracked = git(cacheDir, ["ls-files"]).split("\n").filter(Boolean);
    expect(tracked).toContain("shards/lumberchunker-v1/abc.jsonl");
    expect(tracked.some((p) => p.endsWith("write.lock"))).toBe(false);

    expect(snapshotLocalCacheRepo(cacheDir, "cache: no change")).toEqual({ status: "clean" });
  });

  test("never touches a parent repo when cache dir has no .git of its own", () => {
    const parent = makeTempDir();
    git(parent, ["init", "-q"]);
    git(parent, ["config", "user.name", "test"]);
    git(parent, ["config", "user.email", "test@example.com"]);
    const cacheDir = join(parent, "cache");
    mkdirSync(join(cacheDir, "shards"), { recursive: true });
    writeFileSync(join(cacheDir, "shards", "x.jsonl"), "{}\n");

    expect(snapshotLocalCacheRepo(cacheDir, "noop").status).toBe("skipped");
    expect(git(parent, ["status", "--porcelain"]).trim()).not.toBe("");
    expect(existsSync(join(cacheDir, ".git"))).toBe(false);
  });

  test("commits one named subdir without staging the other", () => {
    const cacheDir = initRepo(makeTempDir());
    mkdirSync(join(cacheDir, "ontology"), { recursive: true });
    writeFileSync(join(cacheDir, "ontology", "PROJECT-CARDS.md"), "# cards\n");
    writeFileSync(join(cacheDir, "shards", "lumberchunker-v1", "unused.jsonl"), "{}\n");
    writeFileSync(join(cacheDir, "write.lock"), "{}");

    const result = snapshotLocalCacheRepo(cacheDir, "ontology: test", "ontology");
    expect(result.status).toBe("committed");
    if (result.status !== "committed") throw new Error("unreachable");
    expect(result.changedFiles).toBe(1);

    const tracked = git(cacheDir, ["ls-files"]).split("\n").filter(Boolean);
    expect(tracked).toEqual(["ontology/PROJECT-CARDS.md"]);
    expect(snapshotLocalCacheRepo(cacheDir, "again", "ontology")).toEqual({ status: "clean" });
  });

  test("rejects a subdir that escapes the cache dir", () => {
    const cacheDir = initRepo(makeTempDir());
    for (const bad of ["../outside", "/abs", "a/../../b", "  "]) {
      expect(() => snapshotLocalCacheRepo(cacheDir, "bad", bad)).toThrow(/relative path inside cacheDir/);
    }
  });
});

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertWritableSourceRepo,
  loadWorkspace,
  type WorkspaceConfig,
} from "./workspace";

/** Build a throwaway workspace root with the two directories loadWorkspace requires. */
function fixture(extra: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "zhiyi-ws-"));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "ontology"));
  writeFileSync(
    join(root, "workspace.json"),
    JSON.stringify({
      schemaVersion: 1,
      name: "fixture",
      source_repo: join(root, "src"),
      ontology_dir: join(root, "ontology"),
      plugin_repo: join(root, "plugin"),
      active_index_path: join(root, "active.db"),
      target_index_path: join(root, "target.db"),
      cache_dir: join(root, "cache"),
      slot: "fixture.bin",
      ...extra,
    }),
  );
  return root;
}

function withFixture(extra: Record<string, unknown>, run: (ws: WorkspaceConfig) => void): void {
  const root = fixture(extra);
  try {
    run(loadWorkspace(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("workspace source_mode", () => {
  test("defaults to external-readonly when absent", () => {
    withFixture({}, (ws) => expect(ws.source_mode).toBe("external-readonly"));
  });

  test("accepts both explicit modes", () => {
    withFixture({ source_mode: "managed" }, (ws) => expect(ws.source_mode).toBe("managed"));
    withFixture({ source_mode: "external-readonly" }, (ws) =>
      expect(ws.source_mode).toBe("external-readonly"),
    );
  });

  test("rejects an unknown mode", () => {
    const root = fixture({ source_mode: "writable" });
    try {
      expect(() => loadWorkspace(root)).toThrow(/source_mode/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("assertWritableSourceRepo", () => {
  const base: WorkspaceConfig = {
    schemaVersion: 1,
    name: "fixture",
    source_mode: "external-readonly",
    source_repo: "/tmp/src",
    ontology_dir: "/tmp/ontology",
    plugin_repo: "/tmp/plugin",
    active_index_path: "/tmp/active.db",
    target_index_path: "/tmp/target.db",
    cache_dir: "/tmp/cache",
    slot: "fixture.bin",
  };

  test("refuses to mutate an external-readonly source repo", () => {
    expect(() => assertWritableSourceRepo(base)).toThrow(/refusing to mutate source files/);
  });

  test("allows managed source repos", () => {
    expect(() => assertWritableSourceRepo({ ...base, source_mode: "managed" })).not.toThrow();
  });
});

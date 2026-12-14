import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Database } from "bun:sqlite";

export type SourceMode = "external-readonly" | "managed";

export interface WorkspaceConfig {
  schemaVersion: 1;
  name: string;
  source_mode: SourceMode;
  source_repo: string;
  ontology_dir: string;
  plugin_repo: string;
  active_index_path: string;
  target_index_path: string;
  cache_dir: string;
  slot: string;
}

export interface GitEntry {
  path: string;
  oid: string;
  bytes: number;
  mode: string;
}

export interface GitDiffItem {
  status: "A" | "M" | "D" | "R";
  path: string;
  oldPath?: string;
  similarity?: number;
}

export interface ProjectCardMeta {
  id: string;
  name: string;
  category: string;
  status: "verified" | "candidate";
  source_roots: string[];
}

export interface ActiveIndexSummary {
  exists: true;
  path: string;
  docs: number;
  shards: number;
  projects: number;
  metadata: Record<string, string>;
}

export const WORKSPACE_ROOT = resolve(import.meta.dir, "../..");

function assertNonEmptyAbs(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || !isAbsolute(value)) {
    throw new Error(`workspace.json: ${field} must be a non-empty absolute path`);
  }
  return value;
}

function parseSourceMode(value: unknown): SourceMode {
  if (value === undefined) return "external-readonly";
  if (value === "external-readonly" || value === "managed") return value;
  throw new Error('workspace.json: source_mode must be "external-readonly" or "managed"');
}

/**
 * Guardrail for anything that writes into `source_repo`. Only `managed`
 * workspaces own their source tree; `external-readonly` ones share it with
 * other tooling (e.g. gbrain's auto-sync) and must never be mutated.
 */
export function assertWritableSourceRepo(ws: WorkspaceConfig): void {
  if (ws.source_mode !== "managed") {
    throw new Error(
      `source_repo (${ws.source_repo}) is ${ws.source_mode}; refusing to mutate source files`,
    );
  }
}

export function loadWorkspace(rootDir = WORKSPACE_ROOT): WorkspaceConfig {
  const configPath = join(rootDir, "workspace.json");
  if (!existsSync(configPath)) {
    throw new Error(`workspace.json not found at ${configPath}`);
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("workspace.json must be a JSON object");
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`workspace.json: unsupported schemaVersion ${String(raw.schemaVersion)}`);
  }
  if (typeof raw.name !== "string" || raw.name.trim() === "") {
    throw new Error("workspace.json: name must be non-empty");
  }
  if (typeof raw.slot !== "string" || raw.slot.trim() === "") {
    throw new Error("workspace.json: slot must be non-empty");
  }

  const config: WorkspaceConfig = {
    schemaVersion: 1,
    name: raw.name,
    source_mode: parseSourceMode(raw.source_mode),
    source_repo: assertNonEmptyAbs(raw.source_repo, "source_repo"),
    ontology_dir: assertNonEmptyAbs(raw.ontology_dir, "ontology_dir"),
    plugin_repo: assertNonEmptyAbs(raw.plugin_repo, "plugin_repo"),
    active_index_path: assertNonEmptyAbs(raw.active_index_path, "active_index_path"),
    target_index_path: assertNonEmptyAbs(raw.target_index_path, "target_index_path"),
    cache_dir: assertNonEmptyAbs(raw.cache_dir, "cache_dir"),
    slot: raw.slot,
  };

  if (!existsSync(config.source_repo) || !statSync(config.source_repo).isDirectory()) {
    throw new Error(`source_repo directory does not exist: ${config.source_repo}`);
  }
  if (!existsSync(config.ontology_dir) || !statSync(config.ontology_dir).isDirectory()) {
    throw new Error(`ontology_dir directory does not exist: ${config.ontology_dir}`);
  }
  return config;
}

export function gitRun(repo: string, args: string[], stdin?: Uint8Array): Uint8Array {
  const result = Bun.spawnSync(["git", "--no-replace-objects", "-C", repo, ...args], {
    env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const errText = Buffer.from(result.stderr).toString("utf8").trim();
    throw new Error(`git ${args.join(" ")} failed (${result.exitCode}): ${errText}`);
  }
  return result.stdout;
}

export function getHeadCommit(repo: string): string {
  return Buffer.from(gitRun(repo, ["rev-parse", "--verify", "HEAD^{commit}"]))
    .toString("utf8")
    .trim();
}

export function isDirty(repo: string): { dirty: boolean; sample: string[] } {
  const out = Buffer.from(gitRun(repo, ["status", "--porcelain", "-z"])).toString("utf8");
  const items = out.split("\0").filter(Boolean);
  return {
    dirty: items.length > 0,
    sample: items.slice(0, 10),
  };
}

export function listMarkdownBlobs(repo: string, commit = "HEAD"): GitEntry[] {
  const stdout = gitRun(repo, ["ls-tree", "-r", "-l", "-z", commit]);
  const buf = Buffer.from(stdout);
  const entries: GitEntry[] = [];
  let start = 0;

  while (start < buf.length) {
    const nul = buf.indexOf(0, start);
    const end = nul === -1 ? buf.length : nul;
    if (end > start) {
      const tab = buf.indexOf(0x09, start);
      if (tab !== -1 && tab < end) {
        const meta = buf.subarray(start, tab).toString("utf8").trim();
        const path = buf.subarray(tab + 1, end).toString("utf8");
        const parts = meta.split(/\s+/);
        if (parts.length >= 4) {
          const [mode, type, oid, sizeStr] = parts as [string, string, string, string];
          if (
            type === "blob" &&
            (mode === "100644" || mode === "100755") &&
            /\.md$/i.test(path)
          ) {
            const bytes = Number.parseInt(sizeStr, 10);
            if (Number.isSafeInteger(bytes) && bytes >= 0) {
              entries.push({ path, oid, bytes, mode });
            }
          }
        }
      }
    }
    start = end + 1;
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

export function readBlobsPrefix(
  repo: string,
  oids: string[],
  maxBytes = 4096,
): Map<string, Uint8Array> {
  const unique = [...new Set(oids.filter(Boolean))];
  const result = new Map<string, Uint8Array>();
  if (unique.length === 0) return result;

  const CHUNK_SIZE = 200;
  for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
    const batch = unique.slice(i, i + CHUNK_SIZE);
    const input = Buffer.from(`${batch.join("\n")}\n`, "utf8");
    const stdout = gitRun(repo, ["cat-file", "--batch"], input);
    const buf = Buffer.from(stdout);
    let offset = 0;

    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) {
        throw new Error(`git cat-file --batch: truncated header at offset ${offset}`);
      }
      const header = buf.subarray(offset, nl).toString("utf8");
      const parts = header.split(" ");
      if (parts.length < 2) {
        throw new Error(`git cat-file --batch: unexpected header "${header}"`);
      }
      const oid = parts[0]!;
      if (parts[1] === "missing") {
        offset = nl + 1;
        continue;
      }
      if (parts.length < 3) {
        throw new Error(`git cat-file --batch: malformed object header "${header}"`);
      }
      const size = Number.parseInt(parts[2]!, 10);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error(`git cat-file --batch: invalid object size in "${header}"`);
      }
      const contentStart = nl + 1;
      const contentEnd = contentStart + size;
      if (contentEnd > buf.length) {
        throw new Error(
          `git cat-file --batch: truncated body for ${oid} (need ${size} bytes)`,
        );
      }
      const sliceEnd = Math.min(contentEnd, contentStart + maxBytes);
      result.set(oid, new Uint8Array(buf.subarray(contentStart, sliceEnd)));
      offset = contentEnd + 1; // skip trailing LF
    }
  }

  return result;
}

export function readBlobsFull(repo: string, oids: string[]): Map<string, Uint8Array> {
  return readBlobsPrefix(repo, oids, Number.POSITIVE_INFINITY);
}

export function diffMarkdownSince(
  repo: string,
  fromCommit: string,
  toCommit = "HEAD",
): GitDiffItem[] {
  const buf = Buffer.from(
    gitRun(repo, ["diff", "--name-status", "-M", "-z", `${fromCommit}..${toCommit}`]),
  );
  const tokens: string[] = [];
  let start = 0;
  while (start < buf.length) {
    const nul = buf.indexOf(0, start);
    const end = nul === -1 ? buf.length : nul;
    if (end > start) {
      tokens.push(buf.subarray(start, end).toString("utf8"));
    }
    start = end + 1;
  }

  const items: GitDiffItem[] = [];
  for (let i = 0; i < tokens.length; ) {
    const statusToken = tokens[i++]!;
    const code = statusToken[0];
    if (code === "R" || code === "C") {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (!oldPath || !newPath) break;
      const similarity = Number.parseInt(statusToken.slice(1), 10);
      if (/\.md$/i.test(oldPath) || /\.md$/i.test(newPath)) {
        if (code === "C") {
          items.push({ status: "A", path: newPath });
        } else {
          items.push({
            status: "R",
            oldPath,
            path: newPath,
            similarity: Number.isFinite(similarity) ? similarity : undefined,
          });
        }
      }
    } else if (code === "A" || code === "M" || code === "D" || code === "T") {
      const path = tokens[i++];
      if (!path) break;
      if (/\.md$/i.test(path)) {
        items.push({ status: code === "T" ? "M" : code, path });
      }
    } else {
      throw new Error(`diffMarkdownSince: unexpected git status token "${statusToken}"`);
    }
  }

  return items;
}

export function loadProjectCards(ontologyDir: string): ProjectCardMeta[] {
  const cardsPath = join(ontologyDir, "PROJECT-CARDS.md");
  const lines = readFileSync(cardsPath, "utf8").replace(/\r\n?/g, "\n").split("\n");
  const cards: ProjectCardMeta[] = [];

  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").trimEnd() !== "```yaml") continue;
    const startLine = i + 1;
    const body: string[] = [];
    i++;
    while (i < lines.length && (lines[i] ?? "").trimEnd() !== "```") {
      body.push(lines[i]!);
      i++;
    }
    if (i >= lines.length) {
      throw new Error(`PROJECT-CARDS.md: unterminated yaml block at line ${startLine}`);
    }
    const parsed = Bun.YAML.parse(body.join("\n")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`PROJECT-CARDS.md:${startLine}: expected yaml mapping`);
    }
    if (parsed.status === "excluded") continue;
    if (parsed.status !== "verified" && parsed.status !== "candidate") {
      throw new Error(
        `PROJECT-CARDS.md:${startLine}: unexpected status ${String(parsed.status)}`,
      );
    }
    const id = parsed.id;
    const name = parsed.name;
    const category = parsed.category;
    const sourceRoots = parsed.source_roots;
    if (typeof id !== "string" || !id.trim()) {
      throw new Error(`PROJECT-CARDS.md:${startLine}: missing card id`);
    }
    if (typeof name !== "string" || !name.trim()) {
      throw new Error(`PROJECT-CARDS.md:${startLine}: missing card name for ${id}`);
    }
    if (typeof category !== "string" || !category.trim()) {
      throw new Error(`PROJECT-CARDS.md:${startLine}: missing category for ${id}`);
    }
    if (
      !Array.isArray(sourceRoots) ||
      !sourceRoots.every((r) => typeof r === "string" && r.trim().length > 0)
    ) {
      throw new Error(`PROJECT-CARDS.md:${startLine}: invalid source_roots for ${id}`);
    }
    cards.push({
      id,
      name,
      category,
      status: parsed.status,
      source_roots: sourceRoots,
    });
  }

  return cards;
}

export function loadActiveIndexSummary(dbPath: string): ActiveIndexSummary | null {
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const counts = db
      .query(
        "SELECT count(DISTINCT source_path) AS docs, count(*) AS shards, count(DISTINCT project) AS projects FROM wiki_shards",
      )
      .get() as { docs: number; shards: number; projects: number };
    const metaRows = db.query("SELECT key, value FROM metadata").all() as Array<{
      key: string;
      value: string;
    }>;
    const metadata: Record<string, string> = {};
    for (const row of metaRows) metadata[row.key] = row.value;
    return {
      exists: true,
      path: dbPath,
      docs: counts.docs,
      shards: counts.shards,
      projects: counts.projects,
      metadata,
    };
  } finally {
    db.close();
  }
}

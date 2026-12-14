import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { validatePolicy, type CuratorPolicy } from "./policy";
import type { ProjectCardMeta, WorkspaceConfig } from "./workspace";
import { globToRegExp } from "./classify";
import { assertWritableSourceRepo, getHeadCommit, gitRun, listMarkdownBlobs } from "./workspace";
import * as builder from "./build-wiki-runtime-context";

const FENCE_OPEN = "```yaml";
const FENCE_CLOSE = "```";
const FOOTER_HEADING = "## Routine prompt projection";
const CARD_STATUSES = ["verified", "candidate", "excluded"] as const;

export type CardStatus = (typeof CARD_STATUSES)[number];

export interface CardSection {
  id: string;
  name: string;
  category: string;
  status: CardStatus;
  source_roots: string[];
  termsCount: number;
  /** Heading text without the leading `## `. */
  heading: string;
  headingLineIndex: number;
  fenceStartIndex: number;
  fenceEndIndex: number;
  /** First line of the next heading (or EOF line count). */
  sectionEndIndex: number;
}

function parseYamlBlock(body: string, where: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(body);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${where}: invalid yaml: ${reason}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${where}: expected a yaml mapping`);
  }
  return parsed as Record<string, unknown>;
}

function requiredString(record: Record<string, unknown>, field: string, where: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${where}: missing ${field}`);
  }
  return value;
}

function readSourceRoots(record: Record<string, unknown>, where: string): string[] {
  const roots = record.source_roots;
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new Error(`${where}: source_roots must be a non-empty list`);
  }
  return roots.map((root) => {
    if (typeof root !== "string" || root.trim() === "") {
      throw new Error(`${where}: source_roots entries must be non-empty strings`);
    }
    return root;
  });
}

function readStatus(record: Record<string, unknown>, where: string): CardStatus {
  const status = record.status;
  if (typeof status !== "string" || !CARD_STATUSES.includes(status as CardStatus)) {
    throw new Error(`${where}: status must be one of ${CARD_STATUSES.join(", ")}`);
  }
  return status as CardStatus;
}

function splitLines(markdown: string): string[] {
  return markdown.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * Parse `PROJECT-CARDS.md` into ordered card sections. Every fenced yaml block is
 * validated; a malformed block fails the whole parse rather than being skipped.
 */
export function parseCardSections(cardsMarkdown: string): CardSection[] {
  const lines = splitLines(cardsMarkdown);
  const sections: CardSection[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.trimEnd().startsWith("## ")) continue;
    const headingLineIndex = i;
    const heading = lines[i]!.trimEnd().slice(3).trim();

    let fenceStartIndex = -1;
    let fenceEndIndex = -1;
    let sectionEndIndex = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!.trimEnd();
      if (fenceStartIndex < 0) {
        if (line === FENCE_OPEN) fenceStartIndex = j;
        else if (line.startsWith("## ")) {
          sectionEndIndex = j;
          break;
        }
      } else if (line === FENCE_CLOSE) {
        fenceEndIndex = j;
        break;
      } else if (line === FENCE_OPEN || line.startsWith("## ")) {
        // The fence ran into the next card or heading without closing: fail below.
        break;
      }
    }

    // Headings without a yaml block (`## Routine prompt projection`, intro prose) are not cards.
    if (fenceStartIndex < 0) continue;
    if (fenceEndIndex < 0) {
      throw new Error(`PROJECT-CARDS.md: unterminated yaml block starting at line ${fenceStartIndex + 1}`);
    }
    if (sectionEndIndex === lines.length) {
      for (let j = fenceEndIndex + 1; j < lines.length; j++) {
        if (lines[j]!.trimEnd().startsWith("## ")) {
          sectionEndIndex = j;
          break;
        }
      }
    }

    const where = `PROJECT-CARDS.md:${fenceStartIndex + 1} (card "${heading}")`;
    const record = parseYamlBlock(lines.slice(fenceStartIndex + 1, fenceEndIndex).join("\n"), where);
    sections.push({
      id: requiredString(record, "id", where),
      name: requiredString(record, "name", where),
      category: requiredString(record, "category", where),
      status: readStatus(record, where),
      source_roots: readSourceRoots(record, where),
      termsCount: Array.isArray(record.terms) ? record.terms.length : 0,
      heading,
      headingLineIndex,
      fenceStartIndex,
      fenceEndIndex,
      sectionEndIndex,
    });
    i = fenceEndIndex;
  }

  return sections;
}

function findSection(sections: readonly CardSection[], projectId: string): CardSection {
  const section = sections.find((candidate) => candidate.id === projectId);
  if (!section) {
    const known = sections.map((candidate) => candidate.id).join(", ");
    throw new Error(`PROJECT-CARDS.md has no card "${projectId}" (known: ${known})`);
  }
  return section;
}

/**
 * Replace only the card-level `status:` line. Term-level statuses are indented,
 * so an anchored `^status:` match can never reach them.
 */
export function setCardStatusInMarkdown(
  cardsMarkdown: string,
  projectId: string,
  newStatus: Exclude<CardStatus, "excluded">,
): string {
  const lines = splitLines(cardsMarkdown);
  const section = findSection(parseCardSections(cardsMarkdown), projectId);
  const pattern = new RegExp(`^status:\\s*(?:${CARD_STATUSES.join("|")})\\s*$`);

  for (let i = section.fenceStartIndex + 1; i < section.fenceEndIndex; i++) {
    if (pattern.test(lines[i]!)) {
      lines[i] = `status: ${newStatus}`;
      return lines.join("\n");
    }
  }
  throw new Error(`PROJECT-CARDS.md card "${projectId}" has no top-level status line`);
}

export interface AppendedCard {
  updatedMarkdown: string;
  cardId: string;
  heading: string;
}

/**
 * Append one reviewed card section. The new block must carry a `## Heading` and
 * exactly one yaml fence with a complete, valid card; the id must be new.
 */
export function appendCardSectionToMarkdown(
  cardsMarkdown: string,
  cardSectionMarkdown: string,
): AppendedCard {
  const block = splitLines(cardSectionMarkdown.trim());
  while (block.length > 0 && block[block.length - 1]!.trim() === "") block.pop();

  const headingIndex = block.findIndex((line) => line.trimEnd().startsWith("## "));
  if (headingIndex !== 0) {
    throw new Error('new card block must start with a "## Heading" line');
  }
  const heading = block[0]!.trimEnd().slice(3).trim();
  if (block.filter((line) => line.trimEnd() === FENCE_OPEN).length !== 1) {
    throw new Error("new card block must contain exactly one ```yaml fence");
  }

  const parsed = parseCardSections(block.join("\n"));
  if (parsed.length !== 1) {
    throw new Error(`new card block must contain exactly one card (found ${parsed.length})`);
  }
  const card = parsed[0]!;
  if (card.status === "excluded") {
    throw new Error("a new card cannot be added with status excluded");
  }

  const existing = parseCardSections(cardsMarkdown);
  if (existing.some((section) => section.id === card.id)) {
    throw new Error(`PROJECT-CARDS.md already has a card "${card.id}"`);
  }

  const lines = splitLines(cardsMarkdown);
  const footerIndex = lines.findIndex((line) => line.trimEnd() === FOOTER_HEADING);
  const insertAt = footerIndex < 0 ? lines.length : footerIndex;

  const prefix = lines.slice(0, insertAt);
  while (prefix.length > 0 && prefix[prefix.length - 1]!.trim() === "") prefix.pop();
  const suffix = lines.slice(insertAt);

  const updated = [...prefix, "", ...block, "", ...suffix].join("\n");
  return { updatedMarkdown: updated, cardId: card.id, heading };
}

/** Relation rows from `PROJECT-RELATIONSHIPS.md` naming this project on either side. */
export function findRelationshipReferences(
  relationshipsMarkdown: string,
  projectId: string,
): string[] {
  const references: string[] = [];
  const cellPattern = /^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/;
  for (const line of splitLines(relationshipsMarkdown)) {
    const match = cellPattern.exec(line);
    if (!match) continue;
    const [, subject, relation, object] = match as unknown as [string, string, string, string];
    if (subject === projectId || object === projectId) {
      references.push(`${subject} -> ${relation} -> ${object}`);
    }
  }
  return references;
}

export interface RemovedCard {
  updatedMarkdown: string;
  removed: { id: string; name: string; status: CardStatus; source_roots: string[] };
}

/** Remove one card section, refusing while a reviewed relation row still names it. */
export function removeCardSectionFromMarkdown(
  cardsMarkdown: string,
  relationshipsMarkdown: string,
  projectId: string,
): RemovedCard {
  const references = findRelationshipReferences(relationshipsMarkdown, projectId);
  if (references.length > 0) {
    throw new Error(
      `cannot remove card "${projectId}": PROJECT-RELATIONSHIPS.md still names it (${references.join("; ")}); remove those rows first`,
    );
  }

  const lines = splitLines(cardsMarkdown);
  const section = findSection(parseCardSections(cardsMarkdown), projectId);

  const prefix = lines.slice(0, section.headingLineIndex);
  while (prefix.length > 0 && prefix[prefix.length - 1]!.trim() === "") prefix.pop();
  const suffix = lines.slice(section.sectionEndIndex);
  const updated = suffix.length > 0 ? [...prefix, "", ...suffix].join("\n") : prefix.join("\n");
  return {
    updatedMarkdown: updated,
    removed: {
      id: section.id,
      name: section.name,
      status: section.status,
      source_roots: section.source_roots,
    },
  };
}

/** How many tracked Markdown paths a card's `source_roots` actually select. */
export function countSourceRootMatches(
  sourceRepoOrPaths: string | readonly string[],
  sourceRoots: readonly string[],
): number {
  const paths = Array.isArray(sourceRepoOrPaths)
    ? sourceRepoOrPaths
    : listMarkdownBlobs(sourceRepoOrPaths as string).map((entry) => entry.path);
  const matchers = sourceRoots.map((root) =>
    root.endsWith("/") ? { prefix: root } : { glob: globToRegExp(root) },
  );
  return paths.filter((path) =>
    matchers.some((matcher) =>
      "prefix" in matcher ? path.startsWith(matcher.prefix!) : matcher.glob!.test(path),
    ),
  ).length;
}

export function promoteInPolicy(
  policy: CuratorPolicy,
  projectId: string,
  cards: readonly ProjectCardMeta[],
): { policy: CuratorPolicy; changed: boolean } {
  const card = cards.find((candidate) => candidate.id === projectId);
  if (!card) {
    throw new Error(`no project card "${projectId}" in PROJECT-CARDS.md`);
  }
  if (card.status === "verified") {
    return { policy, changed: false };
  }
  if (policy.project_scope.promoted_candidates.includes(projectId)) {
    return { policy, changed: false };
  }
  const next = validatePolicy({
    ...policy,
    updated_at: new Date().toISOString(),
    project_scope: {
      ...policy.project_scope,
      promoted_candidates: [...policy.project_scope.promoted_candidates, projectId].sort(),
    },
  });
  return { policy: next, changed: true };
}

export function demoteInPolicy(
  policy: CuratorPolicy,
  projectId: string,
): { policy: CuratorPolicy; changed: boolean } {
  if (!policy.project_scope.promoted_candidates.includes(projectId)) {
    return { policy, changed: false };
  }
  const next = validatePolicy({
    ...policy,
    updated_at: new Date().toISOString(),
    project_scope: {
      ...policy.project_scope,
      promoted_candidates: policy.project_scope.promoted_candidates.filter((id) => id !== projectId),
    },
  });
  return { policy: next, changed: true };
}

export function cleanProjectFromPolicy(
  policy: CuratorPolicy,
  projectId: string,
  excludeRoots: readonly string[],
): { policy: CuratorPolicy; changed: boolean } {
  const promoted = policy.project_scope.promoted_candidates.filter((id) => id !== projectId);
  const adds = excludeRoots.filter((root) => !policy.exclude_paths.includes(root));
  const promotedChanged = promoted.length !== policy.project_scope.promoted_candidates.length;
  if (!promotedChanged && adds.length === 0) {
    return { policy, changed: false };
  }
  const next = validatePolicy({
    ...policy,
    updated_at: new Date().toISOString(),
    exclude_paths: [...policy.exclude_paths, ...adds],
    project_scope: { ...policy.project_scope, promoted_candidates: promoted },
  });
  return { policy: next, changed: true };
}

/** Write via a sibling temporary file and rename, so a failed run keeps the old file. */
export function atomicWriteText(filePath: string, text: string): void {
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, text, "utf8");
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The temporary file never existed or is already gone.
    }
    throw error;
  }
}

export interface OntologyBridge {
  buildRuntimeContextFromMarkdown: (categories: string, cards: string) => unknown;
  deriveExpectedCounts: (cards: string) => {
    categories: number;
    categoryRelations: number;
    projects: number;
    terms: number;
  };
  renderRuntimeContextText: (context: unknown) => string;
  validateCounts: (context: unknown, expected: unknown) => void;
  validateRuntimeContext: (context: unknown) => void;
  writeRuntimeContextFile: (target: string, text: string, options: { force: boolean }) => Promise<void>;
  getWikiCacheHealth: () => Promise<{
    status: string;
    slot: string | null;
    assetDir: string | null;
    resetting: boolean;
    error?: string;
  }>;
  resetWikiCache: () => Promise<{ slot: string }>;
}

/**
 * Bind the plugin's slot health code and this workspace's own runtime-context
 * builder. The bridge never reads or prints credentials: slot resets resolve them
 * inside the plugin.
 */
export async function loadPluginOntologyBridge(ws: WorkspaceConfig): Promise<OntologyBridge> {
  const healthPath = join(ws.plugin_repo, "packages/plugin/src/tools/ctx-search/wiki-cache-health.ts");
  if (!existsSync(healthPath)) {
    throw new Error(`magic-context bridge module is missing: ${healthPath}`);
  }
  const health = (await import(healthPath)) as Pick<
    OntologyBridge,
    "getWikiCacheHealth" | "resetWikiCache"
  >;
  return {
    buildRuntimeContextFromMarkdown: builder.buildRuntimeContextFromMarkdown,
    deriveExpectedCounts: builder.deriveExpectedCounts,
    renderRuntimeContextText: (context) =>
      builder.renderRuntimeContextText(context as builder.WikiRuntimeContext),
    validateCounts: (context, expected) =>
      builder.validateCounts(
        context as builder.WikiRuntimeContext,
        expected as Partial<builder.RuntimeCounts>,
      ),
    validateRuntimeContext: (context) =>
      builder.validateRuntimeContext(context as builder.WikiRuntimeContext),
    writeRuntimeContextFile: (target, text, options) =>
      builder.writeRuntimeContextFile(target, text, options),
    ...health,
  };
}

export function readText(filePath: string): string {
  return readFileSync(filePath, "utf8");
}

export function ontologyPaths(ws: WorkspaceConfig) {
  return {
    categories: join(ws.ontology_dir, "CATEGORIES.md"),
    cards: join(ws.ontology_dir, "PROJECT-CARDS.md"),
    relationships: join(ws.ontology_dir, "PROJECT-RELATIONSHIPS.md"),
    runtimeContext: join(ws.ontology_dir, "runtime-context.json"),
  };
}

/* ------------------------------------------------------------------ *
 * new-project: category -> source directory convention, card rendering,
 * and (managed workspaces only) source scaffolding.
 * ------------------------------------------------------------------ */

/** Standard source directory per category, matching the existing Wiki layout. */
export const CATEGORY_ROOT_DIRS = {
  agents: "agent",
  models: "models",
  inference: "backend",
  services: "infra",
  extensions: "plugin",
} as const;

export type WikiCategory = keyof typeof CATEGORY_ROOT_DIRS;

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

export function defaultSourceRootForProject(category: string, projectId: string): string {
  if (!Object.hasOwn(CATEGORY_ROOT_DIRS, category)) {
    throw new Error(
      `unknown category "${category}"; expected ${Object.keys(CATEGORY_ROOT_DIRS).join(", ")}`,
    );
  }
  if (!PROJECT_ID_RE.test(projectId)) {
    throw new Error(`invalid project id "${projectId}"; expected ${PROJECT_ID_RE}`);
  }
  return `${CATEGORY_ROOT_DIRS[category as WikiCategory]}/${projectId}/`;
}

const YAML_RESERVED = /^(?:true|false|null|yes|no|on|off|~)$/i;
const YAML_NUMERIC = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const YAML_UNSAFE_START = /^[-?:,[\]{}#&*!|>'"%@`]/;

/** Quote only what a YAML reader could otherwise misread (JSON strings are valid YAML). */
function yamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed === "" ||
    trimmed !== value ||
    YAML_RESERVED.test(trimmed) ||
    YAML_NUMERIC.test(trimmed) ||
    /[:#\n\r\t"']/.test(value) ||
    YAML_UNSAFE_START.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function yamlList(field: string, items: readonly string[], indent = ""): string[] {
  if (items.length === 0) return [`${indent}${field}: []`];
  return [`${indent}${field}:`, ...items.map((item) => `${indent}  - ${yamlScalar(item)}`)];
}

export interface NewProjectTerm {
  name: string;
  kind: string;
  project?: string;
  aliases?: readonly string[];
  evidence: string;
  status?: "verified" | "candidate";
}

export interface NewProjectCardInput {
  id: string;
  name: string;
  category: WikiCategory;
  summary: string;
  aliases?: readonly string[];
  source_roots: readonly string[];
  representative_docs?: readonly string[];
  terms?: readonly NewProjectTerm[];
  status?: "candidate" | "verified";
  evidence?: {
    identity?: readonly string[];
    summary?: readonly string[];
    aliases?: readonly string[];
    category?: readonly string[];
  };
  notes?: readonly string[];
}

/** Render one reviewed card block and prove it parses before returning it. */
export function renderProjectCardMarkdown(input: NewProjectCardInput): string {
  const id = input.id.trim();
  const name = input.name.trim();
  const summary = input.summary.trim();
  if (id === "" || name === "") throw new Error("a new card needs a non-empty id and name");
  if (!Object.hasOwn(CATEGORY_ROOT_DIRS, input.category)) {
    throw new Error(`unknown category "${input.category}"`);
  }
  if (summary === "") throw new Error("a new card needs a non-empty summary");
  if (input.source_roots.length === 0) {
    throw new Error("a new card needs at least one source_root");
  }

  const lines = [`## ${name}`, "", FENCE_OPEN];
  lines.push(
    `id: ${yamlScalar(id)}`,
    `name: ${yamlScalar(name)}`,
    `category: ${yamlScalar(input.category)}`,
    `summary: ${yamlScalar(summary)}`,
  );
  lines.push(...yamlList("aliases", input.aliases ?? []));
  lines.push(...yamlList("source_roots", input.source_roots));
  if (input.representative_docs && input.representative_docs.length > 0) {
    lines.push(...yamlList("representative_docs", input.representative_docs));
  }

  if (input.terms && input.terms.length > 0) {
    lines.push("terms:");
    for (const term of input.terms) {
      lines.push(
        `  - name: ${yamlScalar(term.name)}`,
        `    kind: ${yamlScalar(term.kind)}`,
        `    project: ${yamlScalar(term.project ?? id)}`,
      );
      lines.push(...yamlList("aliases", term.aliases ?? [], "    "));
      lines.push(
        `    evidence: ${yamlScalar(term.evidence)}`,
        `    status: ${yamlScalar(term.status ?? "verified")}`,
      );
    }
  } else {
    lines.push("terms: []");
  }

  lines.push(`status: ${yamlScalar(input.status ?? "candidate")}`);

  const evidence = input.evidence;
  if (evidence && Object.values(evidence).some((items) => (items?.length ?? 0) > 0)) {
    lines.push("evidence:");
    for (const [field, items] of Object.entries(evidence)) {
      if (!items || items.length === 0) continue;
      lines.push(...yamlList(field, items, "  "));
    }
  }
  lines.push(...yamlList("notes", input.notes ?? []));
  lines.push(FENCE_CLOSE, "");

  const markdown = lines.join("\n");
  const parsed = parseCardSections(markdown);
  if (parsed.length !== 1 || parsed[0]!.id !== id) {
    throw new Error(`rendered card for "${id}" failed its round-trip parse`);
  }
  return markdown;
}

export interface ScaffoldSourceOptions {
  projectId: string;
  name: string;
  summary: string;
  rootDir: string;
  fromDir?: string;
  dryRun?: boolean;
}

export interface ScaffoldSourceResult {
  rootDir: string;
  targetDir: string;
  files: string[];
  committed: boolean;
  commit?: string;
}

function gitConfigValue(repo: string, key: string): string {
  const result = Bun.spawnSync(["git", "--no-replace-objects", "-C", repo, "config", key], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return result.exitCode === 0 ? Buffer.from(result.stdout).toString("utf8").trim() : "";
}

function collectMarkdownFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) found.push(full);
    }
  };
  walk(dir);
  return found;
}

/**
 * Create a project's source folder inside `source_repo` and commit it locally.
 * Only `managed` workspaces may do this: an `external-readonly` source repo is
 * shared with other tooling (gbrain's auto-sync) and is never mutated here.
 */
export function scaffoldManagedProjectSource(
  ws: WorkspaceConfig,
  options: ScaffoldSourceOptions,
): ScaffoldSourceResult {
  assertWritableSourceRepo(ws);

  const rootDir = options.rootDir.endsWith("/") ? options.rootDir : `${options.rootDir}/`;
  if (isAbsolute(rootDir) || rootDir.split("/").includes("..")) {
    throw new Error(`rootDir must be a relative path inside source_repo: ${options.rootDir}`);
  }
  const repoRoot = resolve(ws.source_repo);
  const targetDir = resolve(repoRoot, rootDir.replace(/\/$/, ""));
  const rel = relative(repoRoot, targetDir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`rootDir escapes source_repo: ${options.rootDir}`);
  }
  if (existsSync(targetDir) && readdirSync(targetDir).length > 0) {
    throw new Error(`refusing to overwrite non-empty directory ${targetDir}`);
  }
  if (!PROJECT_ID_RE.test(options.projectId)) {
    throw new Error(`invalid project id "${options.projectId}"`);
  }

  const fromDir = options.fromDir ? resolve(options.fromDir) : undefined;
  if (fromDir && !(existsSync(fromDir) && statSync(fromDir).isDirectory())) {
    throw new Error(`--from is not a directory: ${fromDir}`);
  }
  const sources = fromDir ? collectMarkdownFiles(fromDir) : [];
  if (fromDir && sources.length === 0) {
    throw new Error(`no Markdown files found under ${fromDir}`);
  }

  const planned = fromDir
    ? sources.map((file) => ({ source: file, rel: relative(fromDir, file).split(sep).join("/") }))
    : [{ source: null, rel: "README.md" }];
  const files = planned.map((item) => `${rootDir}${item.rel}`);

  if (options.dryRun) {
    return { rootDir, targetDir, files, committed: false };
  }

  for (const item of planned) {
    const destination = join(targetDir, item.rel);
    mkdirSync(dirname(destination), { recursive: true });
    if (item.source) copyFileSync(item.source, destination);
    else writeFileSync(destination, `# ${options.name}\n\n${options.summary}\n`, "utf8");
  }

  gitRun(ws.source_repo, ["add", "--", rootDir]);
  const identity: string[] = [];
  if (gitConfigValue(ws.source_repo, "user.name") === "") {
    identity.push("-c", "user.name=zhiyi-wiki");
  }
  if (gitConfigValue(ws.source_repo, "user.email") === "") {
    identity.push("-c", "user.email=local@zhiyi-wiki");
  }
  gitRun(ws.source_repo, [
    ...identity,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    `wiki: add project ${options.projectId}`,
    "--",
    rootDir,
  ]);

  return {
    rootDir,
    targetDir,
    files,
    committed: true,
    commit: getHeadCommit(ws.source_repo).slice(0, 12),
  };
}

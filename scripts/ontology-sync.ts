import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { analyzeFullRepo } from "./scan";
import {
  appendCardSectionToMarkdown,
  atomicWriteText,
  cleanProjectFromPolicy,
  countSourceRootMatches,
  defaultSourceRootForProject,
  demoteInPolicy,
  loadPluginOntologyBridge,
  ontologyPaths,
  parseCardSections,
  promoteInPolicy,
  readText,
  removeCardSectionFromMarkdown,
  renderProjectCardMarkdown,
  scaffoldManagedProjectSource,
  setCardStatusInMarkdown,
  type OntologyBridge,
  type WikiCategory,
} from "./lib/ontology";
import { readDbDocInventory } from "./lib/index-db";
import { snapshotLocalCacheRepo } from "./lib/chunker";
import { loadPolicy, type CuratorPolicy } from "./lib/policy";
import {
  listMarkdownBlobs,
  loadProjectCards,
  loadWorkspace,
  WORKSPACE_ROOT,
  type WorkspaceConfig,
} from "./lib/workspace";

type Evaluation = ReturnType<typeof analyzeFullRepo>;

interface Cli {
  subcommand: string;
  projectId?: string;
  file?: string;
  json: boolean;
  dryRun: boolean;
  verify: boolean;
  skipSlot: boolean;
  skipIndex: boolean;
  noBackup: boolean;
  forceSlot: boolean;
  excludeRoots: boolean;
  policyPath: string;
  name?: string;
  category?: string;
  summary?: string;
  status?: "candidate" | "verified";
  from?: string;
  aliases: string[];
  roots: string[];
  scaffold: boolean;
  promote: boolean;
}

function parseCli(argv: readonly string[]): Cli {
  const cli: Cli = {
    subcommand: "",
    json: false,
    dryRun: false,
    verify: false,
    skipSlot: false,
    skipIndex: false,
    noBackup: false,
    forceSlot: false,
    excludeRoots: false,
    policyPath: join(WORKSPACE_ROOT, "policy.json"),
    aliases: [],
    roots: [],
    scaffold: false,
    promote: false,
  };
  const positional: string[] = [];
  const valueFlags: Record<string, (value: string) => void> = {
    "--file": (value) => (cli.file = value),
    "--policy": (value) => (cli.policyPath = resolve(value)),
    "--name": (value) => (cli.name = value),
    "--category": (value) => (cli.category = value),
    "--summary": (value) => (cli.summary = value),
    "--from": (value) => (cli.from = value),
    "--alias": (value) => cli.aliases.push(value),
    "--root": (value) => cli.roots.push(value),
    "--status": (value) => {
      if (value !== "candidate" && value !== "verified") {
        throw new Error('--status must be "candidate" or "verified"');
      }
      cli.status = value;
    },
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const applyValue = valueFlags[arg];
    if (applyValue) {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} requires a value`);
      applyValue(value);
      i++;
      continue;
    }
    if (arg === "--json") cli.json = true;
    else if (arg === "--dry-run") cli.dryRun = true;
    else if (arg === "--verify") cli.verify = true;
    else if (arg === "--skip-slot") cli.skipSlot = true;
    else if (arg === "--skip-index") cli.skipIndex = true;
    else if (arg === "--no-backup") cli.noBackup = true;
    else if (arg === "--force-slot") cli.forceSlot = true;
    else if (arg === "--exclude-roots") cli.excludeRoots = true;
    else if (arg === "--scaffold") cli.scaffold = true;
    else if (arg === "--promote") cli.promote = true;
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else positional.push(arg);
  }

  cli.subcommand = positional[0] ?? "status";
  cli.projectId = positional[1];
  if (positional.length > 2) throw new Error(`unexpected argument ${positional[2]}`);
  return cli;
}

function requireProjectId(cli: Cli): string {
  if (!cli.projectId) throw new Error(`${cli.subcommand} requires a <project-id>`);
  return cli.projectId;
}

function renderRuntimeText(bridge: OntologyBridge, categories: string, cards: string): string {
  return bridge.renderRuntimeContextText(bridge.buildRuntimeContextFromMarkdown(categories, cards));
}

function unmappedPrefixes(
  decisions: Evaluation["fullEval"]["decisions"],
  limit: number,
): Array<{ prefix: string; count: number }> {
  const counts = new Map<string, number>();
  for (const decision of decisions) {
    if (decision.reason !== "unmapped_project") continue;
    const parts = decision.path.split("/");
    const prefix = parts.length > 1 ? `${parts[0]}/` : "(root)";
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, limit)
    .map(([prefix, count]) => ({ prefix, count }));
}

interface OntologyLayer {
  cards: { total: number; verified: number; candidate: number };
  terms: number;
  runtimeContextInSync: boolean;
  cardsWithNoSourceMatches: string[];
  candidateCards: Array<{
    id: string;
    promoted: boolean;
    index_full: number;
    digest: number;
    routing: string;
  }>;
  projectConflicts: Array<{ path: string; detail?: string }>;
  unmappedPrefixes: Array<{ prefix: string; count: number }>;
}

function ontologyLayer(
  ws: WorkspaceConfig,
  bridge: OntologyBridge,
  policy: CuratorPolicy,
  evaluation: Evaluation,
): OntologyLayer {
  const paths = ontologyPaths(ws);
  const cardsMarkdown = readText(paths.cards);
  const sections = parseCardSections(cardsMarkdown);
  const rendered = renderRuntimeText(bridge, readText(paths.categories), cardsMarkdown);
  const onDisk = existsSync(paths.runtimeContext) ? readFileSync(paths.runtimeContext, "utf8") : "";

  const promoted = new Set(policy.project_scope.promoted_candidates);
  const perProject = new Map<string, { index_full: number; digest: number }>();
  const bucketsByPath = new Map<string, "index_full" | "digest">();
  const projectConflicts: Array<{ path: string; detail?: string }> = [];
  for (const decision of evaluation.fullEval.decisions) {
    if (decision.reason === "project_conflict") {
      projectConflicts.push({ path: decision.path, detail: decision.detail });
    }
    if (decision.bucket !== "index_full" && decision.bucket !== "digest") continue;
    bucketsByPath.set(decision.path, decision.bucket);
    const project = decision.project ?? "(unmapped)";
    const counts = perProject.get(project) ?? { index_full: 0, digest: 0 };
    counts[decision.bucket]++;
    perProject.set(project, counts);
  }

  const sourcePaths = listMarkdownBlobs(ws.source_repo).map((entry) => entry.path);
  const cardsWithNoSourceMatches = sections
    .filter((section) => countSourceRootMatches(sourcePaths, section.source_roots) === 0)
    .map((section) => section.id);

  // A candidate's docs are routed to `_general`, so count them by source_roots
  // instead of by the project field they no longer carry.
  const countBySourceRoots = (sourceRoots: readonly string[]) => {
    const counts = { index_full: 0, digest: 0 };
    for (const [path, bucket] of bucketsByPath) {
      if (countSourceRootMatches([path], sourceRoots) > 0) counts[bucket]++;
    }
    return counts;
  };

  return {
    cards: {
      total: sections.length,
      verified: sections.filter((section) => section.status === "verified").length,
      candidate: sections.filter((section) => section.status === "candidate").length,
    },
    terms: bridge.deriveExpectedCounts(cardsMarkdown).terms,
    runtimeContextInSync: rendered === onDisk,
    cardsWithNoSourceMatches,
    candidateCards: sections
      .filter((section) => section.status === "candidate")
      .map((section) => {
        const counts = countBySourceRoots(section.source_roots);
        const isPromoted = promoted.has(section.id);
        return {
          id: section.id,
          promoted: isPromoted,
          index_full: counts.index_full,
          digest: counts.digest,
          routing: isPromoted ? section.id : policy.project_scope.general_project_id,
        };
      }),
    projectConflicts,
    unmappedPrefixes: unmappedPrefixes(evaluation.fullEval.decisions, 8),
  };
}

interface IndexLayer {
  docs: number;
  shards: number;
  projects: number;
  unchanged: number;
  upsert: number;
  reattribute: number;
  delete: number;
}

function indexLayer(ws: WorkspaceConfig, policy: CuratorPolicy, evaluation: Evaluation): IndexLayer {
  const inventory = readDbDocInventory(ws.target_index_path);
  const wanted = evaluation.fullEval.decisions.filter((d) => d.bucket === "index_full");
  const wantedPaths = new Set(wanted.map((d) => d.path));

  let unchanged = 0;
  let upsert = 0;
  let reattribute = 0;
  for (const decision of wanted) {
    const prev = inventory.get(decision.path);
    if (!prev) {
      upsert++;
      continue;
    }
    const project = decision.project ?? policy.project_scope.general_project_id;
    if (prev.project !== project || prev.category !== (decision.category ?? null)) reattribute++;
    else unchanged++;
  }

  return {
    docs: inventory.size,
    shards: [...inventory.values()].reduce((sum, row) => sum + row.shardCount, 0),
    projects: new Set([...inventory.values()].map((row) => row.project)).size,
    unchanged,
    upsert,
    reattribute,
    delete: [...inventory.keys()].filter((path) => !wantedPaths.has(path)).length,
  };
}

async function cmdStatus(ws: WorkspaceConfig, cli: Cli): Promise<void> {
  const policy = loadPolicy(cli.policyPath);
  const bridge = await loadPluginOntologyBridge(ws);
  const evaluation = analyzeFullRepo(ws, policy);
  const ontology = ontologyLayer(ws, bridge, policy, evaluation);
  const index = indexLayer(ws, policy, evaluation);
  const health = await bridge.getWikiCacheHealth();

  if (cli.json) {
    console.log(
      JSON.stringify(
        {
          sourceRepo: ws.source_repo,
          sourceMode: ws.source_mode,
          sourceHead: evaluation.head,
          ontology,
          slot: {
            status: health.status,
            slot: health.slot,
            assetDir: health.assetDir,
            resetting: health.resetting,
            error: health.error ?? null,
          },
          index,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log("=== zhiyi-wiki ontology status ===");
  console.log(`Source repo : ${ws.source_repo} @ ${evaluation.head.slice(0, 12)} [${ws.source_mode}]`);
  console.log("");
  console.log("-- L2 Ontology --");
  console.log(`Ontology dir: ${ws.ontology_dir}`);
  console.log(
    `Cards       : ${ontology.cards.total} (verified=${ontology.cards.verified}, candidate=${ontology.cards.candidate})`,
  );
  console.log(`Terms       : ${ontology.terms}`);
  console.log(
    `Projection  : ${ontologyPaths(ws).runtimeContext} ${ontology.runtimeContextInSync ? "[in-sync]" : "[DRIFTED]"}`,
  );
  console.log(
    `No sources  : ${ontology.cardsWithNoSourceMatches.length > 0 ? ontology.cardsWithNoSourceMatches.join(", ") : "none"}`,
  );
  console.log(
    `Conflicts   : ${ontology.projectConflicts.length > 0 ? `${ontology.projectConflicts.length} (see --json)` : "none"}`,
  );
  if (ontology.unmappedPrefixes.length > 0) {
    console.log("Unmapped dirs:");
    for (const entry of ontology.unmappedPrefixes) console.log(`  - ${entry.prefix} (${entry.count})`);
  }
  if (ontology.candidateCards.length > 0) {
    console.log("Candidates  :");
    for (const card of ontology.candidateCards) {
      console.log(
        `  - ${card.id}${card.promoted ? " [promoted]" : ""} -> ${card.routing} (index_full=${card.index_full}, digest=${card.digest})`,
      );
    }
  }
  console.log("");
  console.log("-- Strata KV Slot --");
  console.log(`Status      : ${health.status}`);
  console.log(`Slot        : ${health.slot ?? "(none)"}`);
  console.log(`Asset dir   : ${health.assetDir ?? "(none)"}`);
  console.log(`Resetting   : ${health.resetting}`);
  if (health.error) console.log(`Error       : ${health.error}`);
  console.log("");
  console.log("-- L1 SQLite Index --");
  console.log(`Target DB   : ${ws.target_index_path}`);
  console.log(`DB Stats    : ${index.docs} docs, ${index.shards} shards, ${index.projects} projects`);
  console.log(
    `Pending     : unchanged=${index.unchanged}, upsert=${index.upsert}, reattribute=${index.reattribute}, delete=${index.delete}`,
  );
}

/** Stage 3: run the existing index sync, streaming its own report. */
async function runIndexSync(cli: Cli): Promise<void> {
  if (cli.skipIndex) {
    console.log("[L1] index sync skipped (--skip-index)");
    return;
  }
  const args = ["scripts/index.ts", "sync"];
  if (cli.dryRun) args.push("--dry-run");
  else if (!cli.noBackup) args.push("--backup");
  console.log(`[L1] bun ${args.join(" ")}`);
  const result = await Bun.$`bun ${args}`.cwd(WORKSPACE_ROOT).nothrow();
  if (result.exitCode !== 0) {
    throw new Error(`index sync failed with exit code ${result.exitCode}`);
  }
}

/** Commit the production ontology files into the cache dir's local-only Git repo. */
function trySnapshotOntologyCache(ws: WorkspaceConfig, message: string): void {
  try {
    const snapshot = snapshotLocalCacheRepo(ws.cache_dir, message, "ontology");
    if (snapshot.status === "committed") {
      console.log(`[L2] Cache Snap: committed ${snapshot.commit} (${snapshot.changedFiles} file(s))`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[L2] Cache Snap: skipped (${reason})`);
  }
}

/** Stage 1 + 2 + 3: projection, optional slot rebuild, then the index sync. */
async function syncLayers(
  ws: WorkspaceConfig,
  bridge: OntologyBridge,
  cli: Cli,
  ontologyMutated: boolean,
): Promise<void> {
  const paths = ontologyPaths(ws);
  const rendered = renderRuntimeText(bridge, readText(paths.categories), readText(paths.cards));
  const onDisk = existsSync(paths.runtimeContext) ? readFileSync(paths.runtimeContext, "utf8") : "";
  const changed = rendered !== onDisk;

  console.log(`[L2] runtime-context.json: ${changed ? "drifted -> rewriting" : "in-sync"}`);
  if (changed && !cli.dryRun) {
    await bridge.writeRuntimeContextFile(paths.runtimeContext, rendered, { force: true });
  }
  if (!cli.dryRun && (ontologyMutated || changed)) {
    trySnapshotOntologyCache(ws, `ontology: ${cli.subcommand} ${cli.projectId ?? ""}`.trim());
  }

  await runIndexSync(cli);

  if (cli.skipSlot) {
    console.log("[L2] slot rebuild skipped (--skip-slot)");
    return;
  }
  if (cli.dryRun) {
    console.log("[L2] slot rebuild skipped (--dry-run)");
    return;
  }
  if (!ontologyMutated && !changed && !cli.forceSlot) {
    console.log("[L2] projection in-sync, slot rebuild skipped; pass --force-slot to force");
    return;
  }
  console.log("[L2] rebuilding Strata wiki KV slot ...");
  const { slot } = await bridge.resetWikiCache();
  console.log(`[L2] slot saved: ${slot}`);
}

function writePolicy(cli: Cli, policy: CuratorPolicy): void {
  if (cli.dryRun) return;
  atomicWriteText(cli.policyPath, `${JSON.stringify(policy, null, 2)}\n`);
}

async function cmdPromote(ws: WorkspaceConfig, cli: Cli): Promise<void> {
  const projectId = requireProjectId(cli);
  const policy = loadPolicy(cli.policyPath);
  const bridge = await loadPluginOntologyBridge(ws);
  const cards = loadProjectCards(ws.ontology_dir);

  if (!cli.verify) {
    const result = promoteInPolicy(policy, projectId, cards);
    console.log(
      result.changed
        ? `${projectId}: added to policy.json promoted_candidates (card status untouched)`
        : `${projectId}: already routed independently; policy unchanged`,
    );
    writePolicy(cli, result.policy);
    await syncLayers(ws, bridge, cli, false);
    return;
  }

  const paths = ontologyPaths(ws);
  const verifiedMarkdown = setCardStatusInMarkdown(readText(paths.cards), projectId, "verified");
  const context = bridge.buildRuntimeContextFromMarkdown(readText(paths.categories), verifiedMarkdown);
  bridge.validateRuntimeContext(context);
  bridge.validateCounts(context, bridge.deriveExpectedCounts(verifiedMarkdown));

  const demoted = demoteInPolicy(policy, projectId);
  console.log(
    `${projectId}: card status -> verified${demoted.changed ? ", redundant promotion entry removed" : ""}`,
  );
  if (!cli.dryRun) {
    atomicWriteText(paths.cards, verifiedMarkdown);
    if (demoted.changed) writePolicy(cli, demoted.policy);
  }
  await syncLayers(ws, bridge, cli, true);
}

async function cmdDemote(ws: WorkspaceConfig, cli: Cli): Promise<void> {
  const projectId = requireProjectId(cli);
  const policy = loadPolicy(cli.policyPath);
  const bridge = await loadPluginOntologyBridge(ws);
  const result = demoteInPolicy(policy, projectId);
  console.log(
    result.changed
      ? `${projectId}: removed from policy.json promoted_candidates`
      : `${projectId}: not a promoted candidate; policy unchanged`,
  );
  writePolicy(cli, result.policy);
  await syncLayers(ws, bridge, cli, false);
}

interface AppendOptions {
  promote?: boolean;
  /** Files a managed scaffold would create; suppresses the 0-match warning in dry runs. */
  plannedFiles?: number;
}

/** Append one card, validate the projection, optionally promote, then sync all three layers. */
async function applyAppendedCard(
  ws: WorkspaceConfig,
  bridge: OntologyBridge,
  cli: Cli,
  cardMarkdown: string,
  options: AppendOptions = {},
): Promise<void> {
  const paths = ontologyPaths(ws);
  const appended = appendCardSectionToMarkdown(readText(paths.cards), cardMarkdown);

  const context = bridge.buildRuntimeContextFromMarkdown(
    readText(paths.categories),
    appended.updatedMarkdown,
  );
  bridge.validateRuntimeContext(context);
  bridge.validateCounts(context, bridge.deriveExpectedCounts(appended.updatedMarkdown));

  const section = parseCardSections(appended.updatedMarkdown).find(
    (candidate) => candidate.id === appended.cardId,
  )!;
  const matches =
    cli.dryRun && options.plannedFiles !== undefined
      ? options.plannedFiles
      : countSourceRootMatches(ws.source_repo, section.source_roots);
  console.log(`added card ${appended.cardId} ("${appended.heading}")`);
  console.log(`source_roots select ${matches} tracked Markdown file(s)`);
  if (options.plannedFiles !== undefined && cli.dryRun) {
    console.log(`would scaffold ${options.plannedFiles} Markdown file(s) (dry-run)`);
  } else if (matches === 0) {
    console.log("WARNING: this card selects no tracked Markdown; check source_roots");
  }

  let promoted: CuratorPolicy | undefined;
  if (options.promote && section.status === "candidate") {
    const knownCards = [...loadProjectCards(ws.ontology_dir), section];
    const result = promoteInPolicy(loadPolicy(cli.policyPath), section.id, knownCards);
    console.log(
      result.changed
        ? `${section.id}: added to policy.json promoted_candidates`
        : `${section.id}: already routed independently; policy unchanged`,
    );
    promoted = result.changed ? result.policy : undefined;
  }

  if (!cli.dryRun) {
    atomicWriteText(paths.cards, appended.updatedMarkdown);
    if (promoted) writePolicy(cli, promoted);
  } else {
    console.log(
      "[L2] dry-run: PROJECT-CARDS.md not written, so these docs still route via unmapped_action",
    );
  }
  await syncLayers(ws, bridge, cli, true);
}

async function cmdAddCard(ws: WorkspaceConfig, cli: Cli): Promise<void> {
  if (!cli.file) throw new Error("add-card requires --file <path>");
  const bridge = await loadPluginOntologyBridge(ws);
  await applyAppendedCard(ws, bridge, cli, readFileSync(resolve(cli.file), "utf8"), {
    promote: cli.promote,
  });
}

async function cmdNewProject(ws: WorkspaceConfig, cli: Cli): Promise<void> {
  const fromFile = cli.file
    ? parseCardSections(readFileSync(resolve(cli.file), "utf8"))
    : undefined;
  if (fromFile && fromFile.length !== 1) {
    throw new Error(`--file must contain exactly one card (found ${fromFile.length})`);
  }
  const fileCard = fromFile?.[0];
  if (fileCard && cli.projectId && cli.projectId !== fileCard.id) {
    throw new Error(`--file card id "${fileCard.id}" does not match argument "${cli.projectId}"`);
  }

  const projectId = cli.projectId ?? fileCard?.id;
  if (!projectId) throw new Error("new-project requires a <project-id> or --file <draft.md>");
  cli.projectId = projectId;

  const plannedRoots = cli.roots.length > 0 ? cli.roots : [];
  const needsRender = !fileCard;
  if (needsRender) {
    if (!cli.name) throw new Error("new-project requires --name (or --file <draft.md>)");
    if (!cli.category) throw new Error("new-project requires --category (or --file <draft.md>)");
    if (!cli.summary) throw new Error("new-project requires --summary (or --file <draft.md>)");
    if (plannedRoots.length === 0) {
      plannedRoots.push(defaultSourceRootForProject(cli.category, projectId));
    }
  }

  const sourceRoots = fileCard ? fileCard.source_roots : plannedRoots;
  const sourceRootDir = sourceRoots.find((root) => root.endsWith("/"));
  let plannedFiles: number | undefined;
  if (cli.from || cli.scaffold) {
    if (!sourceRootDir) {
      throw new Error("--from/--scaffold needs a directory source_root ending with /");
    }
    // Runs before the card is written, so an external-readonly repo fails with zero side effects.
    const scaffold = scaffoldManagedProjectSource(ws, {
      projectId,
      name: cli.name ?? fileCard?.name ?? projectId,
      summary: cli.summary ?? "",
      rootDir: sourceRootDir,
      fromDir: cli.from,
      dryRun: cli.dryRun,
    });
    console.log(
      `[L0] ${scaffold.committed ? `scaffolded ${scaffold.rootDir} (${scaffold.commit})` : `would scaffold ${scaffold.rootDir}`}: ${scaffold.files.join(", ")}`,
    );
    plannedFiles = scaffold.files.length;
  }

  const cardMarkdown = fileCard
    ? readFileSync(resolve(cli.file!), "utf8")
    : renderProjectCardMarkdown({
        id: projectId,
        name: cli.name!,
        category: cli.category as WikiCategory,
        summary: cli.summary!,
        aliases: cli.aliases,
        source_roots: plannedRoots,
        status: cli.status ?? "candidate",
      });

  const bridge = await loadPluginOntologyBridge(ws);
  await applyAppendedCard(ws, bridge, cli, cardMarkdown, {
    promote: cli.promote,
    plannedFiles,
  });
}

async function cmdRemoveCard(ws: WorkspaceConfig, cli: Cli): Promise<void> {
  const projectId = requireProjectId(cli);
  const bridge = await loadPluginOntologyBridge(ws);
  const paths = ontologyPaths(ws);
  const removed = removeCardSectionFromMarkdown(
    readText(paths.cards),
    readText(paths.relationships),
    projectId,
  );
  const context = bridge.buildRuntimeContextFromMarkdown(
    readText(paths.categories),
    removed.updatedMarkdown,
  );
  bridge.validateRuntimeContext(context);
  bridge.validateCounts(context, bridge.deriveExpectedCounts(removed.updatedMarkdown));

  const cleaned = cleanProjectFromPolicy(
    loadPolicy(cli.policyPath),
    projectId,
    cli.excludeRoots ? removed.removed.source_roots : [],
  );
  console.log(`removed card ${projectId}`);
  if (cli.excludeRoots) {
    console.log(`excluded roots : ${removed.removed.source_roots.join(", ") || "(none)"}`);
  } else {
    console.log("kept roots     : these docs now fall back to unmapped/general routing");
  }
  if (!cli.dryRun) {
    atomicWriteText(paths.cards, removed.updatedMarkdown);
    if (cleaned.changed) writePolicy(cli, cleaned.policy);
  }
  await syncLayers(ws, bridge, cli, true);
}

async function main(): Promise<void> {
  const cli = parseCli(Bun.argv.slice(2));
  const ws = loadWorkspace();

  switch (cli.subcommand) {
    case "status":
      return cmdStatus(ws, cli);
    case "promote":
      return cmdPromote(ws, cli);
    case "demote":
      return cmdDemote(ws, cli);
    case "add-card":
      return cmdAddCard(ws, cli);
    case "new-project":
      return cmdNewProject(ws, cli);
    case "remove-card":
      return cmdRemoveCard(ws, cli);
    case "sync":
      return syncLayers(ws, await loadPluginOntologyBridge(ws), cli, false);
    default:
      throw new Error(
        `unknown subcommand "${cli.subcommand}" (expected status|promote|demote|add-card|new-project|remove-card|sync)`,
      );
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`ontology-sync: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

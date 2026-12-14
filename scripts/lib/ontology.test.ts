import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendCardSectionToMarkdown,
  atomicWriteText,
  cleanProjectFromPolicy,
  countSourceRootMatches,
  defaultSourceRootForProject,
  demoteInPolicy,
  findRelationshipReferences,
  loadPluginOntologyBridge,
  ontologyPaths,
  parseCardSections,
  promoteInPolicy,
  readText,
  removeCardSectionFromMarkdown,
  renderProjectCardMarkdown,
  scaffoldManagedProjectSource,
  setCardStatusInMarkdown,
} from "./ontology";
import { validatePolicy, loadPolicy } from "./policy";
import {
  getHeadCommit,
  gitRun,
  isDirty,
  listMarkdownBlobs,
  loadProjectCards,
  loadWorkspace,
  WORKSPACE_ROOT,
} from "./workspace";

const ws = loadWorkspace();
const paths = ontologyPaths(ws);
const cardsMarkdown = readText(paths.cards);
const relationshipsMarkdown = readText(paths.relationships);
const policy = loadPolicy(join(WORKSPACE_ROOT, "policy.json"));
const cards = loadProjectCards(ws.ontology_dir);

const NEW_CARD = `## Fixture Project

\`\`\`yaml
id: fixture-project
name: Fixture Project
category: extensions
summary: Fixture Project is a test-only card used by the ontology unit tests.
aliases: []
source_roots:
  - plugin/fixture/
terms:
  - name: fixture_cmd
    kind: command
    project: fixture-project
    aliases: []
    evidence: "plugin/fixture/README.md:1"
    status: verified
status: candidate
evidence:
  identity:
    - "plugin/fixture/README.md:1"
notes: []
\`\`\`
`;

describe("parseCardSections", () => {
  test("reads every card section in order and leaves no card behind", () => {
    const sections = parseCardSections(cardsMarkdown);
    expect(sections.length).toBe(cards.length);
    expect(sections.map((s) => s.id)).toEqual(cards.map((c) => c.id));
    for (const section of sections) {
      expect(section.fenceStartIndex).toBeLessThan(section.fenceEndIndex);
      expect(section.sectionEndIndex).toBeGreaterThan(section.fenceEndIndex);
      expect(section.source_roots.length).toBeGreaterThan(0);
    }
  });

  test("skips the footer heading that carries no yaml block", () => {
    const sections = parseCardSections(cardsMarkdown);
    expect(sections.some((s) => s.heading === "Routine prompt projection")).toBe(false);
    expect(cardsMarkdown).toContain("## Routine prompt projection");
  });

  test("fails loudly on an unterminated yaml fence", () => {
    const broken = cardsMarkdown.replace("notes: []\n```\n", "notes: []\n");
    expect(() => parseCardSections(broken)).toThrow(/unterminated yaml block/);
  });
});

describe("setCardStatusInMarkdown", () => {
  test("changes only the card-level status, never an indented term status", () => {
    const candidate = parseCardSections(cardsMarkdown).find((s) => s.status === "candidate");
    expect(candidate).toBeDefined();
    const withTerms = parseCardSections(cardsMarkdown).find((s) => s.termsCount > 0 && s.status === "candidate");
    const target = withTerms ?? candidate!;

    const updated = setCardStatusInMarkdown(cardsMarkdown, target.id, "verified");
    const after = parseCardSections(updated).find((s) => s.id === target.id)!;
    expect(after.status).toBe("verified");

    const before = cardsMarkdown.split("\n");
    const changed = updated.split("\n");
    expect(changed.length).toBe(before.length);
    const diffs = changed.filter((line, i) => line !== before[i]);
    expect(diffs).toEqual(["status: verified"]);

    // The term-level lines survive untouched, including "    status: verified".
    const termStatuses = (text: string) =>
      text.split("\n").filter((line) => /^\s+status: /.test(line)).length;
    expect(termStatuses(updated)).toBe(termStatuses(cardsMarkdown));
  });

  test("rejects an unknown project id", () => {
    expect(() => setCardStatusInMarkdown(cardsMarkdown, "no-such-card", "verified")).toThrow(
      /no card "no-such-card"/,
    );
  });
});

describe("appendCardSectionToMarkdown", () => {
  test("adds a new card directly before the footer and keeps the projection valid", async () => {
    const { updatedMarkdown, cardId } = appendCardSectionToMarkdown(cardsMarkdown, NEW_CARD);
    expect(cardId).toBe("fixture-project");

    const sections = parseCardSections(updatedMarkdown);
    expect(sections.length).toBe(parseCardSections(cardsMarkdown).length + 1);
    expect(sections[sections.length - 1]!.id).toBe("fixture-project");
    expect(updatedMarkdown.indexOf("## Fixture Project")).toBeLessThan(
      updatedMarkdown.indexOf("## Routine prompt projection"),
    );

    const bridge = await loadPluginOntologyBridge(ws);
    const context = bridge.buildRuntimeContextFromMarkdown(
      readText(paths.categories),
      updatedMarkdown,
    );
    // No pinned cardinality: one more card is simply one more projected record.
    expect(bridge.deriveExpectedCounts(updatedMarkdown).projects).toBe(
      bridge.deriveExpectedCounts(cardsMarkdown).projects + 1,
    );
    bridge.validateRuntimeContext(context);
    bridge.validateCounts(context, bridge.deriveExpectedCounts(updatedMarkdown));
  });

  test("refuses a duplicate card id", () => {
    const duplicate = NEW_CARD.replace("fixture-project", cards[0]!.id);
    expect(() => appendCardSectionToMarkdown(cardsMarkdown, duplicate)).toThrow(/already has a card/);
  });

  test("refuses a block without exactly one yaml fence", () => {
    expect(() => appendCardSectionToMarkdown(cardsMarkdown, "## Bare heading\n")).toThrow(
      /exactly one ```yaml fence/,
    );
  });

  test("refuses an excluded new card", () => {
    const excluded = NEW_CARD.replace("status: candidate", "status: excluded");
    expect(() => appendCardSectionToMarkdown(cardsMarkdown, excluded)).toThrow(
      /cannot be added with status excluded/,
    );
  });

  test("still rejects alias collisions after the append", async () => {
    const bridge = await loadPluginOntologyBridge(ws);
    const clashing = NEW_CARD.replace(
      'aliases: []\nsource_roots:',
      `aliases:\n  - ${cards[0]!.name}\nsource_roots:`,
    );
    const { updatedMarkdown } = appendCardSectionToMarkdown(cardsMarkdown, clashing);
    expect(() =>
      bridge.buildRuntimeContextFromMarkdown(readText(paths.categories), updatedMarkdown),
    ).toThrow(/collides with project/);
  });
});

describe("removeCardSectionFromMarkdown", () => {
  test("blocks removal while a reviewed relation row still names the project", () => {
    expect(findRelationshipReferences(relationshipsMarkdown, "rtk").length).toBeGreaterThan(0);
    expect(() => removeCardSectionFromMarkdown(cardsMarkdown, relationshipsMarkdown, "rtk")).toThrow(
      /PROJECT-RELATIONSHIPS.md still names it/,
    );
  });

  test("removes an unreferenced card and keeps the remaining file parseable", () => {
    const target = cards.find(
      (card) =>
        card.status !== "excluded" &&
        findRelationshipReferences(relationshipsMarkdown, card.id).length === 0,
    );
    expect(target).toBeDefined();

    const { updatedMarkdown, removed } = removeCardSectionFromMarkdown(
      cardsMarkdown,
      relationshipsMarkdown,
      target!.id,
    );
    expect(removed.id).toBe(target!.id);
    const sections = parseCardSections(updatedMarkdown);
    expect(sections.length).toBe(parseCardSections(cardsMarkdown).length - 1);
    expect(sections.some((s) => s.id === target!.id)).toBe(false);
    expect(updatedMarkdown).toContain("## Routine prompt projection");
  });

  test("returns the removed card's source roots so they can be excluded", () => {
    const target = cards.find(
      (card) =>
        card.status !== "excluded" &&
        findRelationshipReferences(relationshipsMarkdown, card.id).length === 0,
    )!;
    const { removed } = removeCardSectionFromMarkdown(
      cardsMarkdown,
      relationshipsMarkdown,
      target.id,
    );
    expect(removed.source_roots).toEqual(target.source_roots);
  });
});

describe("policy project mutators", () => {
  test("promote adds an unpromoted candidate and is idempotent", () => {
    const candidate = cards.find(
      (card) => card.status === "candidate" && !policy.project_scope.promoted_candidates.includes(card.id),
    );
    expect(candidate).toBeDefined();

    const promoted = promoteInPolicy(policy, candidate!.id, cards);
    expect(promoted.changed).toBe(true);
    expect(promoted.policy.project_scope.promoted_candidates).toContain(candidate!.id);
    expect(validatePolicy(promoted.policy).schemaVersion).toBe(1);

    const again = promoteInPolicy(promoted.policy, candidate!.id, cards);
    expect(again.changed).toBe(false);
  });

  test("promote is a no-op for an already verified card", () => {
    const verified = cards.find((card) => card.status === "verified")!;
    expect(promoteInPolicy(policy, verified.id, cards).changed).toBe(false);
  });

  test("promote rejects an unknown project id", () => {
    expect(() => promoteInPolicy(policy, "no-such-card", cards)).toThrow(/no project card/);
  });

  test("demote removes a promoted candidate", () => {
    const candidate = cards.find((card) => card.status === "candidate")!;
    const promoted = promoteInPolicy(policy, candidate.id, cards).policy;
    const demoted = demoteInPolicy(promoted, candidate.id);
    expect(demoted.changed).toBe(true);
    expect(demoted.policy.project_scope.promoted_candidates).not.toContain(candidate.id);
    expect(demoteInPolicy(demoted.policy, candidate.id).changed).toBe(false);
  });

  test("cleanProjectFromPolicy drops the promotion and records exclusions", () => {
    const candidate = cards.find((card) => card.status === "candidate")!;
    const promoted = promoteInPolicy(policy, candidate.id, cards).policy;
    const cleaned = cleanProjectFromPolicy(promoted, candidate.id, ["fixture/brand-new-root/"]);
    expect(cleaned.changed).toBe(true);
    expect(cleaned.policy.project_scope.promoted_candidates).not.toContain(candidate.id);
    expect(cleaned.policy.exclude_paths).toContain("fixture/brand-new-root/");
    expect(validatePolicy(cleaned.policy).schemaVersion).toBe(1);

    // Repeating it adds nothing new.
    const again = cleanProjectFromPolicy(cleaned.policy, candidate.id, ["fixture/brand-new-root/"]);
    expect(again.changed).toBe(false);
  });
});

describe("countSourceRootMatches", () => {
  test("counts real tracked Markdown selected by directory and file roots", () => {
    expect(countSourceRootMatches(ws.source_repo, ["agent/pi/"])).toBeGreaterThan(0);
    expect(countSourceRootMatches(ws.source_repo, ["agent/pi/README.md"])).toBe(1);
    expect(countSourceRootMatches(ws.source_repo, ["definitely/not/a/real/root/"])).toBe(0);
  });
});

describe("atomicWriteText", () => {
  test("replaces the target and leaves no temporary file behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "ontology-atomic-"));
    try {
      const target = join(dir, "payload.md");
      writeFileSync(target, "old\n", "utf8");
      atomicWriteText(target, "new\n");
      expect(readFileSync(target, "utf8")).toBe("new\n");
      expect(readdirSync(dir)).toEqual(["payload.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("defaultSourceRootForProject", () => {
  test("maps each category to the existing Wiki directory convention", () => {
    expect(defaultSourceRootForProject("agents", "antigravity")).toBe("agent/antigravity/");
    expect(defaultSourceRootForProject("models", "qwen3")).toBe("models/qwen3/");
    expect(defaultSourceRootForProject("inference", "vllm")).toBe("backend/vllm/");
    expect(defaultSourceRootForProject("services", "gbrain")).toBe("infra/gbrain/");
    expect(defaultSourceRootForProject("extensions", "pi-subagents")).toBe("plugin/pi-subagents/");
  });

  test("rejects unknown categories and unsafe project ids", () => {
    expect(() => defaultSourceRootForProject("tooling", "x")).toThrow(/unknown category/);
    for (const id of ["../x", "a/b", "Bad", "", "-x", ".hidden/"]) {
      expect(() => defaultSourceRootForProject("agents", id)).toThrow(/invalid project id/);
    }
  });
});

describe("renderProjectCardMarkdown", () => {
  test("renders a minimal candidate card that appends and projects cleanly", async () => {
    const rendered = renderProjectCardMarkdown({
      id: "fixture-rendered",
      name: "Fixture Rendered",
      category: "extensions",
      summary: "Fixture Rendered is a test-only card rendered by the unit tests.",
      source_roots: ["plugin/fixture-rendered/"],
    });
    expect(rendered).toContain("status: candidate");
    expect(rendered).toContain("aliases: []");

    const { updatedMarkdown, cardId } = appendCardSectionToMarkdown(cardsMarkdown, rendered);
    expect(cardId).toBe("fixture-rendered");
    const bridge = await loadPluginOntologyBridge(ws);
    const context = bridge.buildRuntimeContextFromMarkdown(
      readText(paths.categories),
      updatedMarkdown,
    );
    bridge.validateRuntimeContext(context);
    bridge.validateCounts(context, bridge.deriveExpectedCounts(updatedMarkdown));
  });

  test("round-trips quoting-sensitive scalars and nested terms", () => {
    const rendered = renderProjectCardMarkdown({
      id: "fixture-quoted",
      name: "Fixture: Quoted",
      category: "agents",
      summary: 'Uses "double quotes", #hashes and 12 numeric: values',
      aliases: ["true", "Fixture Alias"],
      source_roots: ["agent/fixture-quoted/"],
      representative_docs: ["agent/fixture-quoted/README.md"],
      terms: [
        {
          name: "fixture_cmd",
          kind: "command",
          evidence: "agent/fixture-quoted/README.md:1",
        },
      ],
      status: "verified",
      evidence: { identity: ["agent/fixture-quoted/README.md:1"] },
    });

    const parsed = parseCardSections(rendered)[0]!;
    expect(parsed.id).toBe("fixture-quoted");
    expect(parsed.name).toBe("Fixture: Quoted");
    expect(parsed.status).toBe("verified");
    expect(parsed.termsCount).toBe(1);
    expect(Bun.YAML.parse(rendered.split("```yaml\n")[1]!.split("\n```")[0]!)["summary"]).toBe(
      'Uses "double quotes", #hashes and 12 numeric: values',
    );
  });

  test("rejects an empty summary or missing roots", () => {
    expect(() =>
      renderProjectCardMarkdown({
        id: "x",
        name: "X",
        category: "agents",
        summary: "  ",
        source_roots: ["agent/x/"],
      }),
    ).toThrow(/non-empty summary/);
    expect(() =>
      renderProjectCardMarkdown({
        id: "x",
        name: "X",
        category: "agents",
        summary: "fine",
        source_roots: [],
      }),
    ).toThrow(/at least one source_root/);
  });
});

describe("scaffoldManagedProjectSource", () => {
  const tempRepos: string[] = [];

  function initRepo(mode: "managed" | "external-readonly") {
    const dir = mkdtempSync(join(tmpdir(), "scaffold-repo-"));
    tempRepos.push(dir);
    Bun.spawnSync(["git", "init", "-q", "-b", "main", dir]);
    writeFileSync(join(dir, "seed.md"), "# seed\n", "utf8");
    Bun.spawnSync(["git", "-C", dir, "add", "-A"]);
    Bun.spawnSync([
      "git",
      "-C",
      dir,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@local",
      "commit",
      "-q",
      "-m",
      "seed",
    ]);
    return { ...ws, source_repo: dir, source_mode: mode };
  }

  afterAll(() => {
    for (const dir of tempRepos) rmSync(dir, { recursive: true, force: true });
  });

  test("refuses to touch an external-readonly source repo", () => {
    const repo = initRepo("external-readonly");
    expect(() =>
      scaffoldManagedProjectSource(repo, {
        projectId: "fixture",
        name: "Fixture",
        summary: "fixture",
        rootDir: "agent/fixture/",
        dryRun: true,
      }),
    ).toThrow(/refusing to mutate source files/);
    expect(existsSync(join(repo.source_repo, "agent"))).toBe(false);
  });

  test("dry-run reports files without writing or committing", () => {
    const repo = initRepo("managed");
    const head = getHeadCommit(repo.source_repo);
    const result = scaffoldManagedProjectSource(repo, {
      projectId: "fixture",
      name: "Fixture",
      summary: "fixture",
      rootDir: "agent/fixture",
      dryRun: true,
    });
    expect(result.rootDir).toBe("agent/fixture/");
    expect(result.files).toEqual(["agent/fixture/README.md"]);
    expect(result.committed).toBe(false);
    expect(existsSync(join(repo.source_repo, "agent", "fixture"))).toBe(false);
    expect(getHeadCommit(repo.source_repo)).toBe(head);
  });

  test("imports only Markdown from --from, preserving subdirectories, and commits", () => {
    const repo = initRepo("managed");
    const source = mkdtempSync(join(tmpdir(), "scaffold-from-"));
    tempRepos.push(source);
    mkdirSync(join(source, "docs"));
    writeFileSync(join(source, "README.md"), "# Fixture\n", "utf8");
    writeFileSync(join(source, "docs", "usage.md"), "# Usage\n", "utf8");
    writeFileSync(join(source, "ignored.txt"), "nope\n", "utf8");

    const result = scaffoldManagedProjectSource(repo, {
      projectId: "fixture",
      name: "Fixture",
      summary: "fixture",
      rootDir: "agent/fixture/",
      fromDir: source,
    });

    expect(result.files).toEqual(["agent/fixture/README.md", "agent/fixture/docs/usage.md"]);
    expect(result.committed).toBe(true);
    expect(existsSync(join(repo.source_repo, "agent/fixture/ignored.txt"))).toBe(false);
    expect(listMarkdownBlobs(repo.source_repo).map((entry) => entry.path)).toEqual([
      "agent/fixture/README.md",
      "agent/fixture/docs/usage.md",
      "seed.md",
    ]);
    expect(isDirty(repo.source_repo).dirty).toBe(false);
    expect(
      Buffer.from(gitRun(repo.source_repo, ["log", "-1", "--pretty=%s"])).toString("utf8").trim(),
    ).toBe("wiki: add project fixture");
  });

  test("writes a starter README and refuses a non-empty target directory", () => {
    const repo = initRepo("managed");
    scaffoldManagedProjectSource(repo, {
      projectId: "fixture",
      name: "Fixture Project",
      summary: "Fixture summary.",
      rootDir: "agent/fixture/",
    });
    expect(readFileSync(join(repo.source_repo, "agent/fixture/README.md"), "utf8")).toBe(
      "# Fixture Project\n\nFixture summary.\n",
    );

    expect(() =>
      scaffoldManagedProjectSource(repo, {
        projectId: "fixture",
        name: "Fixture Project",
        summary: "again",
        rootDir: "agent/fixture/",
      }),
    ).toThrow(/refusing to overwrite non-empty directory/);
  });

  test("rejects roots that escape the source repo", () => {
    const repo = initRepo("managed");
    for (const rootDir of ["../outside/", "/abs/", "agent/../../outside/"]) {
      expect(() =>
        scaffoldManagedProjectSource(repo, {
          projectId: "fixture",
          name: "Fixture",
          summary: "fixture",
          rootDir,
          dryRun: true,
        }),
      ).toThrow(/relative path inside source_repo|escapes source_repo/);
    }
  });
});

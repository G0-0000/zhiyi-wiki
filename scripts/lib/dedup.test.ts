import { describe, expect, test } from "bun:test";
import {
  findContentDuplicates,
  normalizeBody,
  stripFrontmatter,
} from "./dedup";
import { validatePolicy, type ContentDedupPolicy } from "./policy";

function baseDedupCfg(overrides: Partial<ContentDedupPolicy> = {}): ContentDedupPolicy {
  return {
    enabled: true,
    strip_frontmatter: true,
    exact_same_project_action: "auto_dedup",
    exact_cross_project_action: "review",
    fuzzy_enabled: true,
    min_norm_bytes: 300,
    simhash_max_hamming: 10,
    jaccard_threshold: 0.8,
    containment_threshold: 0.9,
    fuzzy_action: "review",
    ignore_pairs: [],
    ...overrides,
  };
}

const BODY_A =
  "Strata is an inference engine optimized for NVFP4 and Q4 quantization on Volta and Turing GPUs. " +
  "It caches conversation slots using prefix matching and restores KV states across turns without recomputing " +
  "system prompts. Operators configure slot paths via --slot-save-path and verify sidecar token metadata during " +
  "health checks. Always rebuild the pilot slot after modifying the JSON Schema or ontology markdown records.";

describe("stripFrontmatter & normalizeBody", () => {
  test("strips YAML frontmatter and collapses whitespace/casing", () => {
    const raw = `---\ntitle: Test\ncaptured_at: 2026-10-01\n---\n\n# Heading\n  Hello   WORLD \n`;
    expect(stripFrontmatter(raw)).toBe("\n# Heading\n  Hello   WORLD \n");
    expect(normalizeBody(raw, true)).toBe("# heading hello world");
    expect(normalizeBody(raw, false)).toContain("captured_at");
  });
});

describe("findContentDuplicates", () => {
  test("L1 catches exact normalized bodies with differing frontmatter (same vs cross project)", () => {
    const res = findContentDuplicates(
      [
        {
          path: "infra/gbrain/first-session.md",
          oid: "1",
          bytes: 550,
          project: "gbrain",
          text: `---\ntitle: A\n---\n${BODY_A}`,
        },
        {
          path: "infra/magic-context/first-session.md",
          oid: "2",
          bytes: 540,
          project: "magic-context",
          text: `---\ntitle: B\n---\n${BODY_A.replace("Strata", "strata  ")}`,
        },
        {
          path: "infra/gbrain/dup-copy.md",
          oid: "3",
          bytes: 500,
          project: "gbrain",
          text: BODY_A,
        },
      ],
      baseDedupCfg(),
    );

    // All three share the same normalized body -> multi-project group -> review
    expect(res.exactGroups.length).toBe(1);
    expect(res.exactGroups[0]!.sameProject).toBe(false);
    expect(res.exactGroups[0]!.action).toBe("review");
    expect(res.reviewExactGroups.length).toBe(1);
    expect(res.autoDropped.size).toBe(0);
  });

  test("L1 auto_dedup drops duplicates within the same project", () => {
    const res = findContentDuplicates(
      [
        { path: "infra/gbrain/a.md", oid: "1", bytes: 600, project: "gbrain", text: BODY_A },
        { path: "infra/gbrain/b.md", oid: "2", bytes: 500, project: "gbrain", text: `  ${BODY_A}  ` },
      ],
      baseDedupCfg(),
    );

    expect(res.exactGroups.length).toBe(1);
    expect(res.exactGroups[0]!.sameProject).toBe(true);
    expect(res.exactGroups[0]!.action).toBe("auto_dedup");
    expect(res.autoDropped.get("infra/gbrain/b.md")?.winner).toBe("infra/gbrain/a.md");
  });

  test("L2 catches high-Jaccard near duplicates and high-Containment truncated copies", () => {
    const extraTail =
      " Additional appendix section describing systemd timer configuration, slot lockfile contention checks, and fallback logging.";
    const res = findContentDuplicates(
      [
        { path: "docs/full.md", oid: "1", bytes: 600, project: "strata", text: BODY_A + extraTail },
        { path: "docs/edited.md", oid: "2", bytes: 580, project: "strata", text: BODY_A + extraTail.replace("systemd", "cron") },
        { path: "docs/truncated.md", oid: "3", bytes: 420, project: "strata", text: BODY_A },
      ],
      baseDedupCfg({ jaccard_threshold: 0.8, containment_threshold: 0.9 }),
    );

    expect(res.fuzzyPairs.some((p) => p.a === "docs/edited.md" && p.b === "docs/full.md")).toBe(true);
    const trunc = res.fuzzyPairs.find(
      (p) => p.a === "docs/full.md" && p.b === "docs/truncated.md",
    );
    expect(trunc).toBeDefined();
    expect(trunc!.containment).toBeGreaterThanOrEqual(0.9);
  });

  test("skips short docs below min_norm_bytes and respects ignore_pairs whitelist", () => {
    const shortStub = "Short CLI usage stub with almost no content.";
    const res = findContentDuplicates(
      [
        { path: "cli/a.md", oid: "1", bytes: 60, project: "vllm", text: shortStub + " --host" },
        { path: "cli/b.md", oid: "2", bytes: 60, project: "vllm", text: shortStub + " --port" },
        { path: "docs/tmpl1.md", oid: "3", bytes: 500, project: "llama.cpp", text: BODY_A + " MiniCPM-o 4.0" },
        { path: "docs/tmpl2.md", oid: "4", bytes: 500, project: "llama.cpp", text: BODY_A + " MiniCPM-V 4.5" },
      ],
      baseDedupCfg({
        min_norm_bytes: 300,
        ignore_pairs: [["docs/tmpl2.md", "docs/tmpl1.md"]],
      }),
    );

    expect(res.fuzzyPairs.length).toBe(0);
  });
});

describe("validatePolicy content_dedup & candidate_mode", () => {
  const validBase = {
    schemaVersion: 1,
    updated_at: "2026-12-10T12:40:00Z",
    exclude_paths: ["backend/localai/"],
    case_collision: { mode: "prefer_uppercase" },
    language_dedup: {
      mode: "priority_fallback",
      priority: ["en", "zh"],
      drop_others: true,
      keep_unmarked: true,
    },
    project_scope: {
      mode: "cards_plus_general",
      candidate_mode: "general",
      promoted_candidates: ["rtk"],
      general_project_id: "_general",
      general_dirs: ["bench/"],
      unmapped_action: "exclude",
    },
    doc_types: {
      rules: [],
      actions: {
        tech: "index_full",
        benchmark: "digest",
        experiment: "digest",
        decision: "digest",
        research: "digest",
        upgrade: "digest",
        changelog: "exclude",
        atom: "exclude",
      },
    },
    size_guard: { max_doc_bytes: 120000, oversize_action: "review" },
    content_dedup: baseDedupCfg(),
  };

  test("accepts valid content_dedup and candidate_mode", () => {
    const p = validatePolicy(validBase);
    expect(p.project_scope.candidate_mode).toBe("general");
    expect(p.content_dedup?.jaccard_threshold).toBe(0.8);
  });

  test("rejects out-of-range jaccard_threshold and bad candidate_mode", () => {
    expect(() =>
      validatePolicy({
        ...validBase,
        content_dedup: { ...baseDedupCfg(), jaccard_threshold: 1.5 },
      }),
    ).toThrow();
    expect(() =>
      validatePolicy({
        ...validBase,
        project_scope: { ...validBase.project_scope, candidate_mode: "invalid" },
      }),
    ).toThrow();
  });
});

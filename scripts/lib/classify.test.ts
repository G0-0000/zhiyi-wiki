import { describe, expect, test } from "bun:test";
import {
  classifyDocType,
  evaluateCorpus,
  inferContentLanguage,
  matchProject,
  parseLanguageInfo,
  resolveCaseCollisions,
  resolveLanguageDedup,
  resolveLocaleTag,
} from "./classify";
import { validatePolicy, type CuratorPolicy } from "./policy";
import type { GitEntry, ProjectCardMeta } from "./workspace";

const entry = (path: string, opts: { oid?: string; bytes?: number } = {}): GitEntry => ({
  path,
  oid: opts.oid ?? `oid-${path}`,
  bytes: opts.bytes ?? 1000,
  mode: "100644",
});

function samplePolicy(overrides: Partial<CuratorPolicy> = {}): CuratorPolicy {
  return {
    schemaVersion: 1,
    updated_at: "2026-12-10T12:00:00Z",
    exclude_paths: ["backend/localai/", "extracts/"],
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
      promoted_candidates: [],
      general_project_id: "_general",
      general_dirs: ["bench/", "exp/", "decision/", "articles/"],
      unmapped_action: "exclude",
    },
    doc_types: {
      rules: [
        { type: "changelog", match: ["**/changelog/**", "**/CHANGELOG.md", "**/changelog.md"] },
        { type: "upgrade", match: ["**/*upgrade*.md", "**/*release*.md"] },
        { type: "benchmark", match: ["bench/**"] },
        { type: "experiment", match: ["exp/**"] },
        { type: "decision", match: ["decision/**"] },
        { type: "research", match: ["articles/**"] },
        { type: "atom", match: ["atoms/**"] },
      ],
      actions: {
        tech: "index_full",
        benchmark: "digest",
        experiment: "digest",
        decision: "digest",
        research: "review",
        upgrade: "digest",
        changelog: "exclude",
        atom: "exclude",
      },
    },
    size_guard: {
      max_doc_bytes: 120_000,
      oversize_action: "review",
    },
    ...overrides,
  };
}

describe("resolveCaseCollisions", () => {
  const entries = [
    entry("infra/9router/RTK-AGENTS.md", { oid: "same", bytes: 100 }),
    entry("infra/9router/rtk-agents.md", { oid: "same", bytes: 100 }),
    entry("infra/gbrain/testing.md", { oid: "oid-lower", bytes: 500 }),
    entry("infra/gbrain/TESTING.md", { oid: "oid-upper", bytes: 700 }),
    entry("unique.md", { oid: "u", bytes: 50 }),
  ];

  test("prefer_uppercase keeps uppercase variants and records sameBlob", () => {
    const res = resolveCaseCollisions(entries, "prefer_uppercase");
    expect(res.kept.map((e) => e.path)).toEqual([
      "infra/9router/RTK-AGENTS.md",
      "infra/gbrain/TESTING.md",
      "unique.md",
    ]);
    expect(res.dropped.length).toBe(2);
    const sameGroup = res.groups.find((g) => g.lowerPath === "infra/9router/rtk-agents.md")!;
    expect(sameGroup.allSameBlob).toBe(true);
    const diffGroup = res.groups.find((g) => g.lowerPath === "infra/gbrain/testing.md")!;
    expect(diffGroup.allSameBlob).toBe(false);
  });

  test("prefer_lowercase keeps lowercase variants", () => {
    const res = resolveCaseCollisions(entries, "prefer_lowercase");
    expect(res.kept.map((e) => e.path)).toEqual([
      "infra/9router/rtk-agents.md",
      "infra/gbrain/testing.md",
      "unique.md",
    ]);
  });

  test("prefer_larger picks larger blob and breaks equal size ties via uppercase", () => {
    const res = resolveCaseCollisions(entries, "prefer_larger");
    expect(res.kept.map((e) => e.path)).toEqual([
      "infra/9router/RTK-AGENTS.md",
      "infra/gbrain/TESTING.md",
      "unique.md",
    ]);
  });

  test("keep_all keeps every entry", () => {
    const res = resolveCaseCollisions(entries, "keep_all");
    expect(res.kept.length).toBe(entries.length);
    expect(res.dropped.length).toBe(0);
  });
});

describe("parseLanguageInfo & inferContentLanguage", () => {
  test("detects sibling suffixes and i18n subdirectory suffixes", () => {
    expect(parseLanguageInfo("backend/strata/README.md")).toEqual({
      lang: null,
      rawTag: null,
      clusterKey: "backend/strata/readme.md",
      pattern: "unmarked",
    });
    expect(parseLanguageInfo("backend/strata/README.zh-CN.md")).toEqual({
      lang: "zh",
      rawTag: "zh-CN",
      clusterKey: "backend/strata/readme.md",
      pattern: "file_suffix",
    });
    expect(parseLanguageInfo("backend/strata/README.de.md").clusterKey).toBe(
      "backend/strata/readme.md",
    );
    expect(parseLanguageInfo("infra/9router/i18n/README.fa_IR.md")).toEqual({
      lang: "fa",
      rawTag: "fa_IR",
      clusterKey: "infra/9router/readme.md",
      pattern: "file_suffix",
    });
    expect(parseLanguageInfo("concepts/ideas/CCteam-creator/README_CN.md")).toEqual({
      lang: "zh",
      rawTag: "CN",
      clusterKey: "concepts/ideas/ccteam-creator/readme.md",
      pattern: "file_suffix",
    });
    expect(parseLanguageInfo("concepts/ideas/rtk/README_zh.md").lang).toBe("zh");
    expect(parseLanguageInfo("concepts/ideas/cc-switch-cli/README_ZH.md").lang).toBe("zh");
  });

  test("detects directory segment locales", () => {
    const en = parseLanguageInfo("infra/9router/gitbook/en/faq.md");
    const zh = parseLanguageInfo("infra/9router/gitbook/zh-CN/faq.md");
    expect(en.lang).toBe("en");
    expect(en.pattern).toBe("dir_segment");
    expect(zh.lang).toBe("zh");
    expect(en.clusterKey).toBe(zh.clusterKey);
  });

  test("detects xx-YY region and script subtags the locale map never listed", () => {
    expect(parseLanguageInfo("infra/9router/i18n/README.id-ID.md")).toEqual({
      lang: "id",
      rawTag: "id-ID",
      clusterKey: "infra/9router/readme.md",
      pattern: "file_suffix",
    });
    expect(parseLanguageInfo("infra/9router/i18n/README.ja-JP.md")).toEqual({
      lang: "ja",
      rawTag: "ja-JP",
      clusterKey: "infra/9router/readme.md",
      pattern: "file_suffix",
    });
    expect(parseLanguageInfo("docs/README_ko_KR.md")).toEqual({
      lang: "ko",
      rawTag: "ko_KR",
      clusterKey: "docs/readme.md",
      pattern: "file_suffix",
    });
    expect(parseLanguageInfo("docs/guide.zh-Hant.md").lang).toBe("zh");
    expect(parseLanguageInfo("infra/app/gitbook/fr-FR/faq.md")).toEqual({
      lang: "fr",
      rawTag: "fr-FR",
      clusterKey: "infra/app/gitbook/<lang>/faq.md",
      pattern: "dir_segment",
    });
  });

  test("rejects unknown or ambiguous tags instead of guessing a language", () => {
    for (const tag of ["de-en", "op", "token", "zz-QQ"]) {
      expect(resolveLocaleTag(tag)).toBeUndefined();
    }
    for (const p of ["docs/user_id.md", "docs/no-op.md", "docs/id-token.md"]) {
      const info = parseLanguageInfo(p);
      expect(info.lang).toBeNull();
      expect(info.pattern).toBe("unmarked");
    }
  });

  test("does not false-positive on langchain, tilelang, or -language.md", () => {
    for (const p of [
      "atoms/2026-07-27/langchain-wraps-vllm.md",
      "decision/v100-tilelang-not-deciding-baseline.md",
      "concepts/ideas/mattpocock-skills/skills/engineering/improve-codebase-architecture-language.md",
    ]) {
      const info = parseLanguageInfo(p);
      expect(info.lang).toBeNull();
      expect(info.pattern).toBe("unmarked");
    }
  });

  test("infers content language from UTF-8 bytes", () => {
    expect(inferContentLanguage(Buffer.from("# 标题\n这是一段中文技术文档内容。\n"))).toBe("zh");
    expect(inferContentLanguage(Buffer.from("# Overview\nEnglish documentation text.\n"))).toBe(
      "en",
    );
  });
});

describe("resolveLanguageDedup", () => {
  const clusterEntries = [
    entry("infra/9router/README.md"),
    entry("infra/9router/README.zh-CN.md"),
    entry("infra/9router/i18n/README.fa_IR.md"),
    entry("infra/9router/i18n/README.es.md"),
    entry("infra/9router/i18n/README.id-ID.md"),
    entry("infra/9router/i18n/README.ja-JP.md"),
    entry("infra/9router/gitbook/en/faq.md"),
    entry("infra/9router/gitbook/zh-CN/faq.md"),
    entry("concepts/ideas/kimi-cli.zh.md"),
    entry("infra/orca/README.fr.md"),
    entry("backend/strata/guide.md"),
  ];

  test("priority_fallback [en, zh] keeps en in clusters, solo zh, unmarked singletons, drops others", () => {
    const res = resolveLanguageDedup(
      clusterEntries,
      { mode: "priority_fallback", priority: ["en", "zh"], drop_others: true, keep_unmarked: true },
      () => "en",
    );
    expect(res.kept.map((e) => e.path)).toEqual([
      "backend/strata/guide.md",
      "concepts/ideas/kimi-cli.zh.md",
      "infra/9router/README.md",
      "infra/9router/gitbook/en/faq.md",
    ]);
    expect(res.dropped.map((d) => d.entry.path).sort()).toEqual([
      "infra/9router/README.zh-CN.md",
      "infra/9router/gitbook/zh-CN/faq.md",
      "infra/9router/i18n/README.es.md",
      "infra/9router/i18n/README.fa_IR.md",
      "infra/9router/i18n/README.id-ID.md",
      "infra/9router/i18n/README.ja-JP.md",
      "infra/orca/README.fr.md",
    ]);
  });

  test("priority_fallback falls back to zh when cluster has no English member", () => {
    const res = resolveLanguageDedup(
      [entry("docs/manual.zh-CN.md"), entry("docs/manual.ja.md")],
      { mode: "priority_fallback", priority: ["en", "zh"], drop_others: true, keep_unmarked: true },
    );
    expect(res.kept.map((e) => e.path)).toEqual(["docs/manual.zh-CN.md"]);
    expect(res.dropped.map((d) => d.entry.path)).toEqual(["docs/manual.ja.md"]);
  });

  test("keep_listed keeps both en and zh in cluster", () => {
    const res = resolveLanguageDedup(
      clusterEntries,
      { mode: "keep_listed", priority: ["en", "zh"], drop_others: true, keep_unmarked: true },
      () => "en",
    );
    expect(res.kept.map((e) => e.path)).toContain("infra/9router/README.md");
    expect(res.kept.map((e) => e.path)).toContain("infra/9router/README.zh-CN.md");
    expect(res.kept.map((e) => e.path)).not.toContain("infra/9router/i18n/README.fa_IR.md");
  });

  test("keep_all retains everything", () => {
    const res = resolveLanguageDedup(clusterEntries, {
      mode: "keep_all",
      priority: [],
      drop_others: false,
      keep_unmarked: true,
    });
    expect(res.kept.length).toBe(clusterEntries.length);
  });
});

describe("matchProject", () => {
  const cards: ProjectCardMeta[] = [
    {
      id: "vllm",
      name: "vLLM",
      category: "inference",
      status: "verified",
      source_roots: ["backend/vllm/"],
    },
    {
      id: "1cat-vllm",
      name: "1Cat-vLLM",
      category: "inference",
      status: "verified",
      source_roots: ["software/1cat-vllm.md", "backend/vllm/1cat-vllm-v1.3.0.md"],
    },
    {
      id: "rtk",
      name: "RTK",
      category: "extensions",
      status: "candidate",
      source_roots: ["ideas/rtk/"],
    },
  ];

  test("exact file root overrides directory prefix", () => {
    const m = matchProject("backend/vllm/1cat-vllm-v1.3.0.md", cards, "project");
    expect(m.status).toBe("matched");
    if (m.status === "matched") expect(m.project).toBe("1cat-vllm");

    const v = matchProject("backend/vllm/kv-cache.md", cards, "project");
    expect(v.status).toBe("matched");
    if (v.status === "matched") expect(v.project).toBe("vllm");
  });

  test("candidate_mode=exclude skips unpromoted candidate cards", () => {
    expect(matchProject("ideas/rtk/README.md", cards, "project").status).toBe("matched");
    expect(matchProject("ideas/rtk/README.md", cards, "general").status).toBe("matched");
    expect(matchProject("ideas/rtk/README.md", cards, "exclude").status).toBe("unmapped");
    expect(matchProject("ideas/rtk/README.md", cards, "exclude", ["rtk"]).status).toBe("matched");
  });

  test("flags ties between distinct projects with same specificity", () => {
    const tiedCards: ProjectCardMeta[] = [
      { id: "a", name: "A", category: "services", status: "verified", source_roots: ["shared/doc.md"] },
      { id: "b", name: "B", category: "services", status: "verified", source_roots: ["shared/doc.md"] },
    ];
    const m = matchProject("shared/doc.md", tiedCards, "project");
    expect(m.status).toBe("conflict");
  });
});

describe("evaluateCorpus & classifyDocType", () => {
  const cards: ProjectCardMeta[] = [
    { id: "gbrain", name: "GBrain", category: "services", status: "verified", source_roots: ["infra/gbrain/"] },
    { id: "strata", name: "Strata", category: "inference", status: "verified", source_roots: ["backend/strata/"] },
    { id: "rtk", name: "RTK", category: "extensions", status: "candidate", source_roots: ["ideas/rtk/"] },
    { id: "kioku", name: "KIOKU", category: "extensions", status: "candidate", source_roots: ["ideas/kioku/"] },
  ];

  test("executes full ordered curation pipeline including candidate_mode=general & promoted", () => {
    const policy = samplePolicy({
      project_scope: {
        mode: "cards_plus_general",
        candidate_mode: "general",
        promoted_candidates: ["rtk"],
        general_project_id: "_general",
        general_dirs: ["bench/", "exp/", "decision/", "articles/"],
        unmapped_action: "exclude",
      },
    });
    const res = evaluateCorpus({
      policy,
      cards,
      entries: [
        entry("backend/localai/README.md"),
        entry("infra/gbrain/TESTING.md", { bytes: 100 }),
        entry("infra/gbrain/testing.md", { bytes: 90 }),
        entry("backend/strata/README.md"),
        entry("backend/strata/README.zh-CN.md"),
        entry("backend/strata/README.ja.md"),
        entry("infra/gbrain/changelog/v0.60.md", { bytes: 3_000_000 }),
        entry("backend/strata/docs/DETAILS.md", { bytes: 223_000 }),
        entry("bench/agents-a1-v100.md", { bytes: 2000 }),
        entry("atoms/2026-08-20/some-atom.md", { bytes: 1500 }),
        entry("ideas/rtk/README.md", { bytes: 1200 }),
        entry("ideas/kioku/README.md", { bytes: 1200 }),
      ],
      contentLangLookup: () => "en",
    });

    const byPath = new Map(res.decisions.map((d) => [d.path, d]));
    expect(byPath.get("ideas/rtk/README.md")?.project).toBe("rtk");
    expect(byPath.get("ideas/rtk/README.md")?.bucket).toBe("index_full");
    expect(byPath.get("ideas/kioku/README.md")?.project).toBe("_general");
    expect(byPath.get("ideas/kioku/README.md")?.bucket).toBe("index_full");
    expect(byPath.get("ideas/kioku/README.md")?.detail).toBe("candidate_routed_to_general:kioku");
    expect(byPath.get("backend/localai/README.md")?.reason).toBe("excluded_path");
    expect(byPath.get("infra/gbrain/testing.md")?.reason).toBe("case_collision");
    expect(byPath.get("infra/gbrain/TESTING.md")?.bucket).toBe("index_full");
    expect(byPath.get("backend/strata/README.md")?.bucket).toBe("index_full");
    expect(byPath.get("backend/strata/README.zh-CN.md")?.reason).toBe("language_dedup");
    expect(byPath.get("backend/strata/README.ja.md")?.reason).toBe("language_dedup");
    expect(byPath.get("infra/gbrain/changelog/v0.60.md")?.reason).toBe("doc_type_changelog");
    expect(byPath.get("backend/strata/docs/DETAILS.md")?.bucket).toBe("review");
    expect(byPath.get("backend/strata/docs/DETAILS.md")?.reason).toBe("oversize");
    expect(byPath.get("bench/agents-a1-v100.md")?.bucket).toBe("digest");
    expect(byPath.get("bench/agents-a1-v100.md")?.project).toBe("_general");
    expect(byPath.get("atoms/2026-08-20/some-atom.md")?.bucket).toBe("exclude");
  });

  test("classifyDocType falls back to tech", () => {
    const rules = samplePolicy().doc_types.rules;
    expect(classifyDocType("backend/strata/overview.md", rules)).toBe("tech");
    expect(classifyDocType("plugin/pi-subagents/upgrade-0.87.0.md", rules)).toBe("upgrade");
  });
});

describe("validatePolicy", () => {
  test("accepts valid policy and rejects malformed ones", () => {
    const valid = samplePolicy();
    expect(validatePolicy(valid).schemaVersion).toBe(1);

    expect(() => validatePolicy({ ...valid, schemaVersion: 2 })).toThrow();
    expect(() =>
      validatePolicy({
        ...valid,
        language_dedup: { ...valid.language_dedup, priority: [] },
      }),
    ).toThrow();
    expect(() =>
      validatePolicy({
        ...valid,
        case_collision: { mode: "bad_mode" },
      }),
    ).toThrow();
  });
});

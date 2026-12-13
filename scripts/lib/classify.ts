import type {
  CandidateMode,
  CaseCollisionMode,
  CuratorPolicy,
  DocType,
} from "./policy";
import type { GitEntry, ProjectCardMeta } from "./workspace";

const globCache = new Map<string, RegExp>();

export function globToRegExp(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;

  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  const compiled = new RegExp(re);
  globCache.set(pattern, compiled);
  return compiled;
}

export function matchesPattern(relPath: string, pattern: string): boolean {
  if (pattern.endsWith("/")) {
    return relPath.startsWith(pattern);
  }
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return relPath === pattern;
  }
  return globToRegExp(pattern).test(relPath);
}

export function matchesAny(relPath: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => matchesPattern(relPath, p));
}

function uppercaseCount(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 65 && code <= 90) count++;
  }
  return count;
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

export interface CaseCollisionGroup {
  lowerPath: string;
  winner: GitEntry;
  losers: GitEntry[];
  allSameBlob: boolean;
}

export function resolveCaseCollisions(
  entries: readonly GitEntry[],
  mode: CaseCollisionMode,
): {
  kept: GitEntry[];
  dropped: Array<{ entry: GitEntry; winner: GitEntry; sameBlob: boolean }>;
  groups: CaseCollisionGroup[];
} {
  if (mode === "keep_all") {
    return { kept: [...entries], dropped: [], groups: [] };
  }

  const byLower = new Map<string, GitEntry[]>();
  for (const entry of entries) {
    const key = entry.path.toLowerCase();
    const list = byLower.get(key);
    if (list) list.push(entry);
    else byLower.set(key, [entry]);
  }

  const compare = (a: GitEntry, b: GitEntry): number => {
    if (mode === "prefer_uppercase") {
      return (
        uppercaseCount(b.path) - uppercaseCount(a.path) ||
        uppercaseCount(basenameOf(b.path)) - uppercaseCount(basenameOf(a.path)) ||
        b.bytes - a.bytes ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      );
    }
    if (mode === "prefer_lowercase") {
      return (
        uppercaseCount(a.path) - uppercaseCount(b.path) ||
        b.bytes - a.bytes ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      );
    }
    // prefer_larger
    return (
      b.bytes - a.bytes ||
      uppercaseCount(b.path) - uppercaseCount(a.path) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    );
  };

  const kept: GitEntry[] = [];
  const dropped: Array<{ entry: GitEntry; winner: GitEntry; sameBlob: boolean }> = [];
  const groups: CaseCollisionGroup[] = [];

  for (const [lowerPath, group] of byLower) {
    if (group.length === 1) {
      kept.push(group[0]!);
      continue;
    }
    const sorted = [...group].sort(compare);
    const winner = sorted[0]!;
    const losers = sorted.slice(1);
    kept.push(winner);
    const allSameBlob = losers.every((l) => l.oid === winner.oid);
    for (const loser of losers) {
      dropped.push({ entry: loser, winner, sameBlob: loser.oid === winner.oid });
    }
    groups.push({ lowerPath, winner, losers, allSameBlob });
  }

  kept.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { kept, dropped, groups };
}

const LOCALE_MAP: Record<string, string> = {
  en: "en",
  "en-us": "en",
  "en-gb": "en",
  en_us: "en",
  en_gb: "en",
  zh: "zh",
  "zh-cn": "zh",
  zh_cn: "zh",
  "zh-tw": "zh",
  zh_tw: "zh",
  "zh-hk": "zh",
  "zh-hans": "zh",
  "zh-hant": "zh",
  pt: "pt",
  "pt-br": "pt",
  pt_br: "pt",
  "pt-pt": "pt",
  fa: "fa",
  "fa-ir": "fa",
  fa_ir: "fa",
  ja: "ja",
  ko: "ko",
  es: "es",
  fr: "fr",
  de: "de",
  ru: "ru",
  vi: "vi",
  ar: "ar",
  tr: "tr",
  it: "it",
  pl: "pl",
  nl: "nl",
  uk: "uk",
  id: "id",
  th: "th",
  cs: "cs",
  sv: "sv",
  hi: "hi",
  he: "he",
  ro: "ro",
  hu: "hu",
  da: "da",
  fi: "fi",
  no: "no",
  el: "el",
  bg: "bg",
  ca: "ca",
};

const TRANSLATION_DIRS = new Set(["i18n", "locale", "locales", "translations"]);

export interface LanguageInfo {
  lang: string | null;
  rawTag: string | null;
  clusterKey: string;
  pattern: "dir_segment" | "file_suffix" | "unmarked";
}

const UNDERSCORE_LOCALE_RE =
  /^(.+?)_([a-z]{2}[-_](?:[a-z]{2}|hans|hant)|cn|zh|en|ja|ko|fr|de|es|ru|pt|vi|fa)$/i;

/** ISO 3166-1 alpha-2 region subtags accepted after a primary language code. */
const ISO_REGION_SUBTAGS = new Set([
  "ae", "ar", "at", "au", "be", "bg", "br", "by", "ca", "ch", "cl", "cn", "co",
  "cz", "de", "dk", "eg", "es", "fi", "fr", "gb", "gr", "hk", "hu", "id", "ie",
  "il", "in", "ir", "is", "it", "jp", "kp", "kr", "kz", "lu", "mo", "mx", "my",
  "nl", "no", "nz", "pe", "ph", "pl", "pt", "ro", "ru", "sa", "se", "sg", "sk",
  "th", "tr", "tw", "ua", "uk", "us", "vn", "za",
]);

/**
 * Resolve one locale tag (dot suffix, underscore suffix or directory segment).
 * Bare and compound tags from `LOCALE_MAP` win; otherwise a `xx-YY` tag
 * resolves to its primary language when `YY` is a known ISO region or a
 * BCP-47 script subtag.
 */
export function resolveLocaleTag(rawTag: string): string | undefined {
  const key = rawTag.toLowerCase().replace(/_/g, "-");
  if (key === "cn") return "zh";
  const direct = LOCALE_MAP[key] ?? LOCALE_MAP[rawTag.toLowerCase()];
  if (direct) return direct;
  const match = /^([a-z]{2})-(?:([a-z]{2})|(hans|hant))$/.exec(key);
  if (!match) return undefined;
  const primary = LOCALE_MAP[match[1]!];
  if (!primary) return undefined;
  if (match[3]) return primary;
  return ISO_REGION_SUBTAGS.has(match[2]!) ? primary : undefined;
}

export function parseLanguageInfo(relPath: string): LanguageInfo {
  const parts = relPath.split("/");
  const file = parts[parts.length - 1]!;
  const dirParts = parts.slice(0, -1);

  // 1a. Filename dot-suffix before .md (e.g. README.zh-CN.md, kimi-cli.zh.md, _index.en.md)
  const stem = file.replace(/\.md$/i, "");
  const dotIdx = stem.lastIndexOf(".");
  if (dotIdx > 0) {
    const rawTag = stem.slice(dotIdx + 1);
    const mapped = resolveLocaleTag(rawTag);
    if (mapped) {
      const baseStem = stem.slice(0, dotIdx);
      const cleanedDirs = dirParts.filter((seg) => !TRANSLATION_DIRS.has(seg.toLowerCase()));
      const clusterParts = [...cleanedDirs, `${baseStem}.md`];
      return {
        lang: mapped,
        rawTag,
        clusterKey: clusterParts.join("/").toLowerCase(),
        pattern: "file_suffix",
      };
    }
  }

  // 1b. Filename underscore-suffix before .md (e.g. README_CN.md, README_ZH.md, README_zh.md)
  const underscoreMatch = stem.match(UNDERSCORE_LOCALE_RE);
  if (underscoreMatch) {
    const baseStem = underscoreMatch[1]!;
    const rawTag = underscoreMatch[2]!;
    const mapped = resolveLocaleTag(rawTag);
    if (mapped) {
      const cleanedDirs = dirParts.filter((seg) => !TRANSLATION_DIRS.has(seg.toLowerCase()));
      const clusterParts = [...cleanedDirs, `${baseStem}.md`];
      return {
        lang: mapped,
        rawTag,
        clusterKey: clusterParts.join("/").toLowerCase(),
        pattern: "file_suffix",
      };
    }
  }

  // 2. Directory segment locale (e.g. infra/9router/gitbook/zh-CN/faq.md)
  for (let i = dirParts.length - 1; i >= 0; i--) {
    const seg = dirParts[i]!;
    const mapped = resolveLocaleTag(seg);
    if (mapped) {
      const normalizedDirs = dirParts.map((d, idx) => (idx === i ? "<lang>" : d.toLowerCase()));
      return {
        lang: mapped,
        rawTag: seg,
        clusterKey: [...normalizedDirs, file.toLowerCase()].join("/"),
        pattern: "dir_segment",
      };
    }
  }

  // 3. Unmarked
  return {
    lang: null,
    rawTag: null,
    clusterKey: relPath.toLowerCase(),
    pattern: "unmarked",
  };
}

const HAN_RE = /\p{Script=Han}/gu;
const ASCII_LETTER_RE = /[A-Za-z]/g;

export function inferContentLanguage(sample: Uint8Array): "zh" | "en" {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(sample);
  const han = text.match(HAN_RE)?.length ?? 0;
  const ascii = text.match(ASCII_LETTER_RE)?.length ?? 0;
  const total = han + ascii;
  if (total === 0) return "en";
  return han / total >= 0.12 ? "zh" : "en";
}

export interface LanguageClusterMember {
  entry: GitEntry;
  info: LanguageInfo;
  effectiveLang: string | null;
}

export interface LanguageClusterResult {
  clusterKey: string;
  members: LanguageClusterMember[];
  kept: GitEntry[];
  dropped: Array<{ entry: GitEntry; lang: string | null; supersededBy?: string }>;
}

function compareSameLangCandidate(a: LanguageClusterMember, b: LanguageClusterMember): number {
  const rankPattern = (m: LanguageClusterMember) =>
    m.info.pattern === "unmarked" ? 0 : m.info.rawTag?.length ?? 99;
  return (
    rankPattern(a) - rankPattern(b) ||
    a.entry.path.length - b.entry.path.length ||
    (a.entry.path < b.entry.path ? -1 : a.entry.path > b.entry.path ? 1 : 0)
  );
}

export function resolveLanguageDedup(
  entries: readonly GitEntry[],
  cfg: CuratorPolicy["language_dedup"],
  contentLangLookup?: (entry: GitEntry) => "zh" | "en",
): {
  kept: GitEntry[];
  dropped: Array<{ entry: GitEntry; lang: string | null; supersededBy?: string }>;
  clusters: LanguageClusterResult[];
} {
  if (cfg.mode === "keep_all") {
    return { kept: [...entries], dropped: [], clusters: [] };
  }

  const byCluster = new Map<string, Array<{ entry: GitEntry; info: LanguageInfo }>>();
  for (const entry of entries) {
    const info = parseLanguageInfo(entry.path);
    const list = byCluster.get(info.clusterKey);
    if (list) list.push({ entry, info });
    else byCluster.set(info.clusterKey, [{ entry, info }]);
  }

  const kept: GitEntry[] = [];
  const dropped: Array<{ entry: GitEntry; lang: string | null; supersededBy?: string }> = [];
  const clusters: LanguageClusterResult[] = [];
  const prioritySet = new Set(cfg.priority);

  for (const [clusterKey, rawMembers] of byCluster) {
    const isMulti = rawMembers.length > 1;
    const members: LanguageClusterMember[] = rawMembers.map(({ entry, info }) => ({
      entry,
      info,
      effectiveLang:
        info.lang ?? (isMulti ? (contentLangLookup ? contentLangLookup(entry) : "en") : null),
    }));

    if (cfg.mode === "keep_listed") {
      const cKept: GitEntry[] = [];
      const cDropped: Array<{ entry: GitEntry; lang: string | null; supersededBy?: string }> = [];
      for (const m of members) {
        const keep =
          m.effectiveLang === null ? cfg.keep_unmarked : prioritySet.has(m.effectiveLang);
        if (keep) {
          cKept.push(m.entry);
          kept.push(m.entry);
        } else {
          const item = { entry: m.entry, lang: m.effectiveLang };
          cDropped.push(item);
          dropped.push(item);
        }
      }
      if (isMulti) {
        clusters.push({ clusterKey, members, kept: cKept, dropped: cDropped });
      }
      continue;
    }

    // mode === "priority_fallback"
    if (!isMulti) {
      const m = members[0]!;
      const keep =
        m.effectiveLang === null
          ? cfg.keep_unmarked
          : prioritySet.has(m.effectiveLang) || !cfg.drop_others;
      if (keep) kept.push(m.entry);
      else dropped.push({ entry: m.entry, lang: m.effectiveLang });
      continue;
    }

    let winningLang: string | null = null;
    for (const p of cfg.priority) {
      if (members.some((m) => m.effectiveLang === p)) {
        winningLang = p;
        break;
      }
    }

    const cKept: GitEntry[] = [];
    const cDropped: Array<{ entry: GitEntry; lang: string | null; supersededBy?: string }> = [];

    if (winningLang !== null) {
      const candidates = members
        .filter((m) => m.effectiveLang === winningLang)
        .sort(compareSameLangCandidate);
      const winner = candidates[0]!;
      cKept.push(winner.entry);
      kept.push(winner.entry);
      for (const m of members) {
        if (m.entry.path === winner.entry.path) continue;
        const item = {
          entry: m.entry,
          lang: m.effectiveLang,
          supersededBy: winner.entry.path,
        };
        cDropped.push(item);
        dropped.push(item);
      }
    } else if (!cfg.drop_others) {
      const sorted = [...members].sort(compareSameLangCandidate);
      const winner = sorted[0]!;
      cKept.push(winner.entry);
      kept.push(winner.entry);
      for (const m of sorted.slice(1)) {
        const item = {
          entry: m.entry,
          lang: m.effectiveLang,
          supersededBy: winner.entry.path,
        };
        cDropped.push(item);
        dropped.push(item);
      }
    } else {
      for (const m of members) {
        const item = { entry: m.entry, lang: m.effectiveLang };
        cDropped.push(item);
        dropped.push(item);
      }
    }

    clusters.push({ clusterKey, members, kept: cKept, dropped: cDropped });
  }

  kept.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { kept, dropped, clusters };
}

export function classifyDocType(
  relPath: string,
  rules: CuratorPolicy["doc_types"]["rules"],
): DocType {
  for (const rule of rules) {
    if (matchesAny(relPath, rule.match)) return rule.type;
  }
  return "tech";
}

export type ProjectMatchResult =
  | { status: "matched"; project: string; category: string; root: string; cardStatus: "verified" | "candidate" }
  | { status: "conflict"; candidates: Array<{ project: string; root: string }> }
  | { status: "unmapped" };

export function matchProject(
  relPath: string,
  cards: readonly ProjectCardMeta[],
  candidateMode: CandidateMode,
  promotedCandidates: readonly string[] = [],
): ProjectMatchResult {
  const promotedSet = new Set(promotedCandidates);
  const hits: Array<{
    score: number;
    project: string;
    category: string;
    root: string;
    cardStatus: "verified" | "candidate";
  }> = [];

  for (const card of cards) {
    if (
      candidateMode === "exclude" &&
      card.status === "candidate" &&
      !promotedSet.has(card.id)
    ) {
      continue;
    }
    for (const root of card.source_roots) {
      if (root.endsWith("/")) {
        if (relPath.startsWith(root)) {
          hits.push({
            score: root.length,
            project: card.id,
            category: card.category,
            root,
            cardStatus: card.status,
          });
        }
      } else if (relPath === root) {
        hits.push({
          score: 100_000 + root.length,
          project: card.id,
          category: card.category,
          root,
          cardStatus: card.status,
        });
      }
    }
  }

  if (hits.length === 0) return { status: "unmapped" };
  hits.sort((a, b) => b.score - a.score);
  const topScore = hits[0]!.score;
  const top = hits.filter((h) => h.score === topScore);
  const distinctProjects = new Map<string, (typeof top)[number]>();
  for (const h of top) {
    if (!distinctProjects.has(h.project)) distinctProjects.set(h.project, h);
  }
  if (distinctProjects.size > 1) {
    return {
      status: "conflict",
      candidates: [...distinctProjects.values()].map((c) => ({
        project: c.project,
        root: c.root,
      })),
    };
  }
  const winner = top[0]!;
  return {
    status: "matched",
    project: winner.project,
    category: winner.category,
    root: winner.root,
    cardStatus: winner.cardStatus,
  };
}

export type DecisionBucket = "index_full" | "digest" | "review" | "exclude";

export interface EvaluatedDoc {
  path: string;
  oid: string;
  bytes: number;
  bucket: DecisionBucket;
  reason: string;
  docType?: DocType;
  project?: string;
  category?: string | null;
  detail?: string;
}

export interface CorpusEvaluation {
  decisions: EvaluatedDoc[];
  counts: {
    total: number;
    index_full: number;
    digest: number;
    review: number;
    exclude: number;
    byReason: Record<string, number>;
    byDocType: Record<string, number>;
    byProject: Record<string, number>;
  };
  clusters: LanguageClusterResult[];
}

export function evaluateCorpus(input: {
  entries: readonly GitEntry[];
  policy: CuratorPolicy;
  cards: readonly ProjectCardMeta[];
  contentLangLookup?: (entry: GitEntry) => "zh" | "en";
}): CorpusEvaluation {
  const { entries, policy, cards, contentLangLookup } = input;
  const decisions: EvaluatedDoc[] = [];

  // 1. exclude_paths
  const afterExclude: GitEntry[] = [];
  for (const entry of entries) {
    if (matchesAny(entry.path, policy.exclude_paths)) {
      decisions.push({
        path: entry.path,
        oid: entry.oid,
        bytes: entry.bytes,
        bucket: "exclude",
        reason: "excluded_path",
      });
    } else {
      afterExclude.push(entry);
    }
  }

  // 2. case_collision
  const caseRes = resolveCaseCollisions(afterExclude, policy.case_collision.mode);
  for (const d of caseRes.dropped) {
    decisions.push({
      path: d.entry.path,
      oid: d.entry.oid,
      bytes: d.entry.bytes,
      bucket: "exclude",
      reason: "case_collision",
      detail: `winner=${d.winner.path} sameBlob=${String(d.sameBlob)}`,
    });
  }

  // 3. language_dedup
  const langRes = resolveLanguageDedup(
    caseRes.kept,
    policy.language_dedup,
    contentLangLookup,
  );
  for (const d of langRes.dropped) {
    decisions.push({
      path: d.entry.path,
      oid: d.entry.oid,
      bytes: d.entry.bytes,
      bucket: "exclude",
      reason: "language_dedup",
      detail: d.supersededBy
        ? `lang=${d.lang ?? "unknown"} supersededBy=${d.supersededBy}`
        : `lang=${d.lang ?? "unknown"}`,
    });
  }

  // 4. doc_type + 5. project attribution + 6. size_guard
  for (const entry of langRes.kept) {
    const docType = classifyDocType(entry.path, policy.doc_types.rules);
    const typeAction = policy.doc_types.actions[docType];

    // Project attribution runs before docType short-circuit so project stats stay visible on digests/reviews
    const promotedSet = new Set(policy.project_scope.promoted_candidates);
    const projMatch = matchProject(
      entry.path,
      cards,
      policy.project_scope.candidate_mode,
      policy.project_scope.promoted_candidates,
    );
    let project: string | undefined;
    let category: string | null = null;
    let unmapped = false;
    let conflictDetail: string | undefined;
    let noteDetail: string | undefined;

    if (projMatch.status === "matched") {
      if (
        projMatch.cardStatus === "candidate" &&
        policy.project_scope.candidate_mode === "general" &&
        !promotedSet.has(projMatch.project)
      ) {
        project = policy.project_scope.general_project_id;
        category = null;
        noteDetail = `candidate_routed_to_general:${projMatch.project}`;
      } else {
        project = projMatch.project;
        category = projMatch.category;
      }
    } else if (projMatch.status === "conflict") {
      conflictDetail = projMatch.candidates.map((c) => `${c.project}(${c.root})`).join(", ");
    } else {
      const inGeneral =
        policy.project_scope.mode === "cards_plus_general" &&
        matchesAny(entry.path, policy.project_scope.general_dirs);
      if (inGeneral) {
        project = policy.project_scope.general_project_id;
        category = null;
      } else {
        unmapped = true;
      }
    }

    if (typeAction === "exclude") {
      decisions.push({
        path: entry.path,
        oid: entry.oid,
        bytes: entry.bytes,
        bucket: "exclude",
        reason: `doc_type_${docType}`,
        docType,
        ...(project ? { project, category } : {}),
      });
      continue;
    }

    if (conflictDetail !== undefined) {
      decisions.push({
        path: entry.path,
        oid: entry.oid,
        bytes: entry.bytes,
        bucket: "review",
        reason: "project_conflict",
        docType,
        detail: conflictDetail,
      });
      continue;
    }

    if (unmapped) {
      decisions.push({
        path: entry.path,
        oid: entry.oid,
        bytes: entry.bytes,
        bucket: policy.project_scope.unmapped_action,
        reason: "unmapped_project",
        docType,
      });
      continue;
    }

    if (typeAction === "digest") {
      decisions.push({
        path: entry.path,
        oid: entry.oid,
        bytes: entry.bytes,
        bucket: "digest",
        reason: `doc_type_${docType}`,
        docType,
        project,
        category,
        ...(noteDetail ? { detail: noteDetail } : {}),
      });
      continue;
    }

    if (typeAction === "review") {
      decisions.push({
        path: entry.path,
        oid: entry.oid,
        bytes: entry.bytes,
        bucket: "review",
        reason: `doc_type_${docType}`,
        docType,
        project,
        category,
        ...(noteDetail ? { detail: noteDetail } : {}),
      });
      continue;
    }

    // typeAction === "index_full" -> apply size_guard
    if (
      policy.size_guard.max_doc_bytes > 0 &&
      entry.bytes > policy.size_guard.max_doc_bytes
    ) {
      decisions.push({
        path: entry.path,
        oid: entry.oid,
        bytes: entry.bytes,
        bucket: policy.size_guard.oversize_action,
        reason: "oversize",
        docType,
        project,
        category,
        detail: `${noteDetail ? `${noteDetail}; ` : ""}bytes=${entry.bytes} > max=${policy.size_guard.max_doc_bytes}`,
      });
      continue;
    }

    decisions.push({
      path: entry.path,
      oid: entry.oid,
      bytes: entry.bytes,
      bucket: "index_full",
      reason: "accepted",
      docType,
      project,
      category,
      ...(noteDetail ? { detail: noteDetail } : {}),
    });
  }

  decisions.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    decisions,
    counts: summarizeDecisions(decisions),
    clusters: langRes.clusters,
  };
}

export function summarizeDecisions(
  decisions: readonly EvaluatedDoc[],
): CorpusEvaluation["counts"] {
  const byReason: Record<string, number> = {};
  const byDocType: Record<string, number> = {};
  const byProject: Record<string, number> = {};
  let index_full = 0;
  let digest = 0;
  let review = 0;
  let exclude = 0;

  for (const d of decisions) {
    if (d.bucket === "index_full") index_full++;
    else if (d.bucket === "digest") digest++;
    else if (d.bucket === "review") review++;
    else exclude++;

    byReason[d.reason] = (byReason[d.reason] ?? 0) + 1;
    if (d.docType) byDocType[d.docType] = (byDocType[d.docType] ?? 0) + 1;
    if (d.bucket === "index_full" || d.bucket === "digest") {
      const p = d.project ?? "(none)";
      byProject[p] = (byProject[p] ?? 0) + 1;
    }
  }

  return {
    total: decisions.length,
    index_full,
    digest,
    review,
    exclude,
    byReason,
    byDocType,
    byProject,
  };
}

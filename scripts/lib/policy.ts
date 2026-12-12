import { existsSync, readFileSync } from "node:fs";

export type CaseCollisionMode =
  | "prefer_uppercase"
  | "prefer_lowercase"
  | "prefer_larger"
  | "keep_all";

export type LanguageDedupMode = "priority_fallback" | "keep_listed" | "keep_all";

export type DocType =
  | "tech"
  | "benchmark"
  | "experiment"
  | "decision"
  | "research"
  | "upgrade"
  | "changelog"
  | "atom";

export type DocTypeAction = "index_full" | "digest" | "exclude" | "review";
export type ProjectScopeMode = "cards_only" | "cards_plus_general";
export type CandidateMode = "project" | "general" | "exclude";

export interface ContentDedupPolicy {
  enabled: boolean;
  strip_frontmatter: boolean;
  exact_same_project_action: "auto_dedup" | "review";
  exact_cross_project_action: "auto_dedup" | "review";
  fuzzy_enabled: boolean;
  min_norm_bytes: number;
  simhash_max_hamming: number;
  jaccard_threshold: number;
  containment_threshold: number;
  fuzzy_action: "review" | "off";
  ignore_pairs: Array<[string, string]>;
}

export interface CuratorPolicy {
  schemaVersion: 1;
  updated_at: string;
  exclude_paths: string[];
  case_collision: {
    mode: CaseCollisionMode;
  };
  language_dedup: {
    mode: LanguageDedupMode;
    priority: string[];
    drop_others: boolean;
    keep_unmarked: boolean;
  };
  project_scope: {
    mode: ProjectScopeMode;
    candidate_mode: CandidateMode;
    promoted_candidates: string[];
    general_project_id: string;
    general_dirs: string[];
    unmapped_action: "review" | "exclude";
  };
  doc_types: {
    rules: Array<{ type: DocType; match: string[] }>;
    actions: Record<DocType, DocTypeAction>;
  };
  size_guard: {
    max_doc_bytes: number;
    oversize_action: "review" | "exclude";
  };
  content_dedup?: ContentDedupPolicy;
  reuse_hint?: {
    import_existing_temp_cache: boolean;
  };
}

const CASE_MODES = new Set<CaseCollisionMode>([
  "prefer_uppercase",
  "prefer_lowercase",
  "prefer_larger",
  "keep_all",
]);
const LANG_MODES = new Set<LanguageDedupMode>([
  "priority_fallback",
  "keep_listed",
  "keep_all",
]);
const SCOPE_MODES = new Set<ProjectScopeMode>(["cards_only", "cards_plus_general"]);
const CANDIDATE_MODES = new Set<CandidateMode>(["project", "general", "exclude"]);
export const DOC_TYPES: readonly DocType[] = [
  "tech",
  "benchmark",
  "experiment",
  "decision",
  "research",
  "upgrade",
  "changelog",
  "atom",
];
const DOC_TYPE_SET = new Set<DocType>(DOC_TYPES);
const DOC_ACTIONS = new Set<DocTypeAction>(["index_full", "digest", "exclude", "review"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertStringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v.length > 0)) {
    throw new Error(`policy.json: ${where} must be an array of non-empty strings`);
  }
  return value;
}

export function validatePolicy(raw: unknown): CuratorPolicy {
  if (!isRecord(raw)) throw new Error("policy.json must be a JSON object");
  if (raw.schemaVersion !== 1) {
    throw new Error(`policy.json: unsupported schemaVersion ${String(raw.schemaVersion)}`);
  }
  if (typeof raw.updated_at !== "string" || !raw.updated_at.trim()) {
    throw new Error("policy.json: updated_at must be a non-empty string");
  }
  const exclude_paths = assertStringArray(raw.exclude_paths, "exclude_paths");

  if (!isRecord(raw.case_collision)) throw new Error("policy.json: case_collision must be an object");
  const caseMode = raw.case_collision.mode as CaseCollisionMode;
  if (!CASE_MODES.has(caseMode)) {
    throw new Error(`policy.json: invalid case_collision.mode "${String(raw.case_collision.mode)}"`);
  }

  if (!isRecord(raw.language_dedup)) throw new Error("policy.json: language_dedup must be an object");
  const langMode = raw.language_dedup.mode as LanguageDedupMode;
  if (!LANG_MODES.has(langMode)) {
    throw new Error(`policy.json: invalid language_dedup.mode "${String(raw.language_dedup.mode)}"`);
  }
  const priority = assertStringArray(raw.language_dedup.priority, "language_dedup.priority").map(
    (s) => s.toLowerCase(),
  );
  if ((langMode === "priority_fallback" || langMode === "keep_listed") && priority.length === 0) {
    throw new Error(`policy.json: language_dedup.priority must be non-empty for mode "${langMode}"`);
  }
  if (typeof raw.language_dedup.drop_others !== "boolean") {
    throw new Error("policy.json: language_dedup.drop_others must be a boolean");
  }
  if (typeof raw.language_dedup.keep_unmarked !== "boolean") {
    throw new Error("policy.json: language_dedup.keep_unmarked must be a boolean");
  }

  if (!isRecord(raw.project_scope)) throw new Error("policy.json: project_scope must be an object");
  const scopeMode = raw.project_scope.mode as ProjectScopeMode;
  if (!SCOPE_MODES.has(scopeMode)) {
    throw new Error(`policy.json: invalid project_scope.mode "${String(raw.project_scope.mode)}"`);
  }
  const candidateMode = raw.project_scope.candidate_mode as CandidateMode;
  if (!CANDIDATE_MODES.has(candidateMode)) {
    throw new Error(
      `policy.json: invalid project_scope.candidate_mode "${String(raw.project_scope.candidate_mode)}"`,
    );
  }
  const promoted_candidates = assertStringArray(
    raw.project_scope.promoted_candidates,
    "project_scope.promoted_candidates",
  );
  if (
    typeof raw.project_scope.general_project_id !== "string" ||
    !raw.project_scope.general_project_id.trim()
  ) {
    throw new Error("policy.json: project_scope.general_project_id must be a non-empty string");
  }
  const general_dirs = assertStringArray(
    raw.project_scope.general_dirs,
    "project_scope.general_dirs",
  );
  if (
    raw.project_scope.unmapped_action !== "review" &&
    raw.project_scope.unmapped_action !== "exclude"
  ) {
    throw new Error("policy.json: project_scope.unmapped_action must be 'review' or 'exclude'");
  }

  if (!isRecord(raw.doc_types)) throw new Error("policy.json: doc_types must be an object");
  if (!Array.isArray(raw.doc_types.rules)) {
    throw new Error("policy.json: doc_types.rules must be an array");
  }
  const rules = raw.doc_types.rules.map((rule, index) => {
    if (!isRecord(rule)) throw new Error(`policy.json: doc_types.rules[${index}] must be object`);
    const type = rule.type as DocType;
    if (!DOC_TYPE_SET.has(type)) {
      throw new Error(`policy.json: doc_types.rules[${index}].type invalid: ${String(rule.type)}`);
    }
    return {
      type,
      match: assertStringArray(rule.match, `doc_types.rules[${index}].match`),
    };
  });

  if (!isRecord(raw.doc_types.actions)) {
    throw new Error("policy.json: doc_types.actions must be an object");
  }
  const actions = {} as Record<DocType, DocTypeAction>;
  for (const t of DOC_TYPES) {
    const action = raw.doc_types.actions[t] as DocTypeAction;
    if (!DOC_ACTIONS.has(action)) {
      throw new Error(`policy.json: doc_types.actions.${t} invalid: ${String(action)}`);
    }
    actions[t] = action;
  }

  if (!isRecord(raw.size_guard)) throw new Error("policy.json: size_guard must be an object");
  if (
    typeof raw.size_guard.max_doc_bytes !== "number" ||
    !Number.isSafeInteger(raw.size_guard.max_doc_bytes) ||
    raw.size_guard.max_doc_bytes < 0
  ) {
    throw new Error("policy.json: size_guard.max_doc_bytes must be a non-negative integer");
  }
  if (raw.size_guard.oversize_action !== "review" && raw.size_guard.oversize_action !== "exclude") {
    throw new Error("policy.json: size_guard.oversize_action must be 'review' or 'exclude'");
  }

  let content_dedup: ContentDedupPolicy | undefined;
  if (raw.content_dedup !== undefined) {
    const cd = raw.content_dedup;
    if (!isRecord(cd)) throw new Error("policy.json: content_dedup must be an object");
    if (typeof cd.enabled !== "boolean") {
      throw new Error("policy.json: content_dedup.enabled must be a boolean");
    }
    if (typeof cd.strip_frontmatter !== "boolean") {
      throw new Error("policy.json: content_dedup.strip_frontmatter must be a boolean");
    }
    if (
      cd.exact_same_project_action !== "auto_dedup" &&
      cd.exact_same_project_action !== "review"
    ) {
      throw new Error(
        "policy.json: content_dedup.exact_same_project_action must be 'auto_dedup' or 'review'",
      );
    }
    if (
      cd.exact_cross_project_action !== "auto_dedup" &&
      cd.exact_cross_project_action !== "review"
    ) {
      throw new Error(
        "policy.json: content_dedup.exact_cross_project_action must be 'auto_dedup' or 'review'",
      );
    }
    if (typeof cd.fuzzy_enabled !== "boolean") {
      throw new Error("policy.json: content_dedup.fuzzy_enabled must be a boolean");
    }
    if (
      typeof cd.min_norm_bytes !== "number" ||
      !Number.isSafeInteger(cd.min_norm_bytes) ||
      cd.min_norm_bytes < 0
    ) {
      throw new Error("policy.json: content_dedup.min_norm_bytes must be a non-negative integer");
    }
    if (
      typeof cd.simhash_max_hamming !== "number" ||
      !Number.isSafeInteger(cd.simhash_max_hamming) ||
      cd.simhash_max_hamming < 0 ||
      cd.simhash_max_hamming > 64
    ) {
      throw new Error("policy.json: content_dedup.simhash_max_hamming must be integer 0..64");
    }
    if (
      typeof cd.jaccard_threshold !== "number" ||
      !Number.isFinite(cd.jaccard_threshold) ||
      cd.jaccard_threshold <= 0 ||
      cd.jaccard_threshold > 1
    ) {
      throw new Error("policy.json: content_dedup.jaccard_threshold must be in (0, 1]");
    }
    if (
      typeof cd.containment_threshold !== "number" ||
      !Number.isFinite(cd.containment_threshold) ||
      cd.containment_threshold <= 0 ||
      cd.containment_threshold > 1
    ) {
      throw new Error("policy.json: content_dedup.containment_threshold must be in (0, 1]");
    }
    if (cd.fuzzy_action !== "review" && cd.fuzzy_action !== "off") {
      throw new Error("policy.json: content_dedup.fuzzy_action must be 'review' or 'off'");
    }
    if (
      !Array.isArray(cd.ignore_pairs) ||
      !cd.ignore_pairs.every(
        (pair) =>
          Array.isArray(pair) &&
          pair.length === 2 &&
          typeof pair[0] === "string" &&
          pair[0].length > 0 &&
          typeof pair[1] === "string" &&
          pair[1].length > 0,
      )
    ) {
      throw new Error("policy.json: content_dedup.ignore_pairs must be an array of [pathA, pathB]");
    }
    content_dedup = {
      enabled: cd.enabled,
      strip_frontmatter: cd.strip_frontmatter,
      exact_same_project_action: cd.exact_same_project_action,
      exact_cross_project_action: cd.exact_cross_project_action,
      fuzzy_enabled: cd.fuzzy_enabled,
      min_norm_bytes: cd.min_norm_bytes,
      simhash_max_hamming: cd.simhash_max_hamming,
      jaccard_threshold: cd.jaccard_threshold,
      containment_threshold: cd.containment_threshold,
      fuzzy_action: cd.fuzzy_action,
      ignore_pairs: cd.ignore_pairs as Array<[string, string]>,
    };
  }

  let reuse_hint: CuratorPolicy["reuse_hint"];
  if (raw.reuse_hint !== undefined) {
    if (!isRecord(raw.reuse_hint) || typeof raw.reuse_hint.import_existing_temp_cache !== "boolean") {
      throw new Error("policy.json: reuse_hint.import_existing_temp_cache must be a boolean");
    }
    reuse_hint = { import_existing_temp_cache: raw.reuse_hint.import_existing_temp_cache };
  }

  return {
    schemaVersion: 1,
    updated_at: raw.updated_at,
    exclude_paths,
    case_collision: { mode: caseMode },
    language_dedup: {
      mode: langMode,
      priority,
      drop_others: raw.language_dedup.drop_others,
      keep_unmarked: raw.language_dedup.keep_unmarked,
    },
    project_scope: {
      mode: scopeMode,
      candidate_mode: candidateMode,
      promoted_candidates,
      general_project_id: raw.project_scope.general_project_id,
      general_dirs,
      unmapped_action: raw.project_scope.unmapped_action,
    },
    doc_types: { rules, actions },
    size_guard: {
      max_doc_bytes: raw.size_guard.max_doc_bytes,
      oversize_action: raw.size_guard.oversize_action,
    },
    ...(content_dedup ? { content_dedup } : {}),
    ...(reuse_hint ? { reuse_hint } : {}),
  };
}

export function loadPolicy(policyPath: string): CuratorPolicy {
  if (!existsSync(policyPath)) {
    throw new Error(
      `policy.json not found at ${policyPath} — run workflows/init.md interview first or pass --policy <path>`,
    );
  }
  const parsed = JSON.parse(readFileSync(policyPath, "utf8")) as unknown;
  return validatePolicy(parsed);
}

import { createHash } from "node:crypto";
import type { ContentDedupPolicy } from "./policy";

export interface DedupDocInput {
  path: string;
  oid: string;
  bytes: number;
  project?: string;
  text: string;
}

export interface ExactDupGroup {
  normSha: string;
  sameProject: boolean;
  action: "auto_dedup" | "review";
  winner: string;
  members: Array<{ path: string; bytes: number; project?: string }>;
}

export interface FuzzyDupPair {
  a: string;
  b: string;
  projectA?: string;
  projectB?: string;
  bytesA: number;
  bytesB: number;
  jaccard: number;
  containment: number;
  hamming: number;
}

export interface ContentDedupResult {
  exactGroups: ExactDupGroup[];
  reviewExactGroups: ExactDupGroup[];
  autoDropped: Map<string, { winner: string; normSha: string }>;
  fuzzyPairs: FuzzyDupPair[];
}

export function stripFrontmatter(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

export function normalizeBody(text: string, stripFm = true): string {
  const body = stripFm ? stripFrontmatter(text) : text;
  return body.toLowerCase().replace(/\s+/g, " ").trim();
}

export function normalizedSha256(norm: string): string {
  return createHash("sha256").update(norm, "utf8").digest("hex");
}

export function buildShingles(norm: string, k = 5, stride = 1): Set<number> {
  const set = new Set<number>();
  if (norm.length < k) return set;
  for (let i = 0; i <= norm.length - k; i += stride) {
    let h = 2166136261;
    for (let j = 0; j < k; j++) {
      h ^= norm.charCodeAt(i + j);
      h = Math.imul(h, 16777619);
    }
    set.add(h >>> 0);
  }
  return set;
}

export function computeSimHash64(shingles: Set<number>): bigint {
  const acc = new Int32Array(64);
  for (const h1 of shingles) {
    const h2 = Math.imul(h1 ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    for (let b = 0; b < 32; b++) {
      acc[b] = (acc[b] ?? 0) + (((h1 >>> b) & 1) ? 1 : -1);
      acc[32 + b] = (acc[32 + b] ?? 0) + (((h2 >>> b) & 1) ? 1 : -1);
    }
  }
  let out = 0n;
  for (let b = 0; b < 64; b++) {
    if ((acc[b] ?? 0) > 0) out |= 1n << BigInt(b);
  }
  return out;
}

export function hammingDistance64(a: bigint, b: bigint): number {
  let x = a ^ b;
  let count = 0;
  while (x !== 0n) {
    x &= x - 1n;
    count++;
  }
  return count;
}

export function computeSimilarity(
  a: Set<number>,
  b: Set<number>,
): { jaccard: number; containment: number } {
  if (a.size === 0 && b.size === 0) return { jaccard: 1, containment: 1 };
  if (a.size === 0 || b.size === 0) return { jaccard: 0, containment: 0 };
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) {
    if (big.has(x)) inter++;
  }
  const union = a.size + b.size - inter;
  return {
    jaccard: union === 0 ? 0 : inter / union,
    containment: inter / Math.min(a.size, b.size),
  };
}

export function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function compareWinner(a: DedupDocInput, b: DedupDocInput): number {
  const isGeneral = (p?: string) => !p || p.startsWith("_");
  const genDiff = Number(isGeneral(a.project)) - Number(isGeneral(b.project));
  if (genDiff !== 0) return genDiff;
  const bytesDiff = b.bytes - a.bytes;
  if (bytesDiff !== 0) return bytesDiff;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export function findContentDuplicates(
  docs: readonly DedupDocInput[],
  cfg: ContentDedupPolicy,
): ContentDedupResult {
  if (!cfg.enabled) {
    return {
      exactGroups: [],
      reviewExactGroups: [],
      autoDropped: new Map(),
      fuzzyPairs: [],
    };
  }

  const ignoreSet = new Set(cfg.ignore_pairs.map(([a, b]) => pairKey(a, b)));

  type Prepared = DedupDocInput & {
    norm: string;
    normSha: string;
  };

  const prepared: Prepared[] = docs.map((d) => {
    const norm = normalizeBody(d.text, cfg.strip_frontmatter);
    return {
      ...d,
      norm,
      normSha: normalizedSha256(norm),
    };
  });

  // L1: Exact normalized body groups
  const byNorm = new Map<string, Prepared[]>();
  for (const item of prepared) {
    if (item.norm.length < 20) continue;
    const list = byNorm.get(item.normSha);
    if (list) list.push(item);
    else byNorm.set(item.normSha, [item]);
  }

  const exactGroups: ExactDupGroup[] = [];
  const reviewExactGroups: ExactDupGroup[] = [];
  const autoDropped = new Map<string, { winner: string; normSha: string }>();
  const fuzzyRepresentatives: Prepared[] = [];

  for (const [normSha, group] of byNorm) {
    if (group.length === 1) {
      fuzzyRepresentatives.push(group[0]!);
      continue;
    }

    const sorted = [...group].sort(compareWinner);
    const winner = sorted[0]!;
    fuzzyRepresentatives.push(winner);

    // Check if every pair in the group is explicitly ignored
    let allIgnored = true;
    for (let i = 0; i < sorted.length && allIgnored; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        if (!ignoreSet.has(pairKey(sorted[i]!.path, sorted[j]!.path))) {
          allIgnored = false;
          break;
        }
      }
    }
    if (allIgnored) continue;

    const firstProj = sorted[0]!.project;
    const sameProject =
      typeof firstProj === "string" && sorted.every((m) => m.project === firstProj);
    const action = sameProject ? cfg.exact_same_project_action : cfg.exact_cross_project_action;

    const entry: ExactDupGroup = {
      normSha,
      sameProject,
      action,
      winner: winner.path,
      members: sorted.map((m) => ({
        path: m.path,
        bytes: m.bytes,
        ...(m.project !== undefined ? { project: m.project } : {}),
      })),
    };
    exactGroups.push(entry);

    if (action === "auto_dedup") {
      for (const m of sorted.slice(1)) {
        autoDropped.set(m.path, { winner: winner.path, normSha });
      }
    } else {
      reviewExactGroups.push(entry);
    }
  }

  // L2: Fuzzy near-duplicates (SimHash prefilter + 5-gram Shingle Jaccard & Containment)
  const fuzzyPairs: FuzzyDupPair[] = [];
  if (cfg.fuzzy_enabled && cfg.fuzzy_action !== "off") {
    const candidates = fuzzyRepresentatives
      .filter((d) => d.norm.length >= cfg.min_norm_bytes)
      .map((d) => {
        const shingles = buildShingles(d.norm);
        const sim = computeSimHash64(shingles);
        return { ...d, shingles, sim };
      });

    for (let i = 0; i < candidates.length; i++) {
      const ca = candidates[i]!;
      for (let j = i + 1; j < candidates.length; j++) {
        const cb = candidates[j]!;
        if (ignoreSet.has(pairKey(ca.path, cb.path))) continue;

        const h = hammingDistance64(ca.sim, cb.sim);
        const minLen = Math.min(ca.norm.length, cb.norm.length);
        const maxLen = Math.max(ca.norm.length, cb.norm.length);
        const ratio = maxLen === 0 ? 0 : minLen / maxLen;
        if (h > cfg.simhash_max_hamming && !(h <= cfg.simhash_max_hamming + 4 && ratio >= 0.35)) {
          continue;
        }

        const { jaccard, containment } = computeSimilarity(ca.shingles, cb.shingles);
        if (jaccard >= cfg.jaccard_threshold || containment >= cfg.containment_threshold) {
          const [first, second] = ca.path <= cb.path ? [ca, cb] : [cb, ca];
          fuzzyPairs.push({
            a: first.path,
            b: second.path,
            ...(first.project !== undefined ? { projectA: first.project } : {}),
            ...(second.project !== undefined ? { projectB: second.project } : {}),
            bytesA: first.bytes,
            bytesB: second.bytes,
            jaccard,
            containment,
            hamming: h,
          });
        }
      }
    }

    fuzzyPairs.sort((x, y) => {
      const scoreDiff =
        Math.max(y.jaccard, y.containment) - Math.max(x.jaccard, x.containment);
      if (scoreDiff !== 0) return scoreDiff;
      return x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0;
    });
  }

  return {
    exactGroups,
    reviewExactGroups,
    autoDropped,
    fuzzyPairs,
  };
}

import { join, resolve } from "node:path";
import { loadPolicy } from "./lib/policy";
import { loadWorkspace, WORKSPACE_ROOT } from "./lib/workspace";
import { analyzeFullRepo } from "./scan";

function parseArgs(argv: string[]) {
  let policyPath = join(WORKSPACE_ROOT, "policy.json");
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--policy") {
      const v = argv[++i];
      if (!v) throw new Error("--policy requires a path");
      policyPath = resolve(v);
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { policyPath, json };
}

function main() {
  const args = parseArgs(Bun.argv.slice(2));
  const ws = loadWorkspace(WORKSPACE_ROOT);
  const policy = loadPolicy(args.policyPath);

  const { head, dedupRes, activeScanned } = analyzeFullRepo(ws, policy, { forceDedup: true });
  const result = dedupRes!;

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          commit: head,
          active_docs_scanned: activeScanned,
          exact_groups: result.exactGroups,
          fuzzy_pairs: result.fuzzyPairs,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`=== zhiyi-wiki dedup ===`);
  console.log(`Commit: ${head.slice(0, 12)} | Active docs scanned: ${activeScanned}`);
  console.log(`\n[L1] Exact Normalized Body Groups: ${result.exactGroups.length}`);
  for (const g of result.exactGroups) {
    console.log(
      `  - [${g.action}] sameProject=${String(g.sameProject)} winner=${g.winner}`,
    );
    for (const m of g.members) {
      console.log(`      * ${m.path} (project=${m.project ?? "(none)"}, ${m.bytes}B)`);
    }
  }

  console.log(`\n[L2] Fuzzy Near-Duplicate Candidate Pairs: ${result.fuzzyPairs.length}`);
  for (const p of result.fuzzyPairs) {
    console.log(
      `  - jac=${(p.jaccard * 100).toFixed(1)}% cont=${(p.containment * 100).toFixed(1)}% ham=${p.hamming} | ${p.a} [${p.projectA ?? "-"}, ${p.bytesA}B] <-> ${p.b} [${p.projectB ?? "-"}, ${p.bytesB}B]`,
    );
  }

  console.log(
    `\nTip: To drop a confirmed duplicate copy, add its path to policy.json "exclude_paths". To whitelist a template pair, add [pathA, pathB] to "content_dedup.ignore_pairs".`,
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

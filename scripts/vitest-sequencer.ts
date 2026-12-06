import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BaseSequencer, type TestSpecification, type Vitest } from "vitest/node";

/** How long each test file runs in CI, in milliseconds, keyed by its path from the repository root. Windows has a
 *  table of its own; every other platform is weighed by the Linux one. scripts/unit-shard-weights.mjs derives both
 *  from a ci.yml run. */
export interface ShardWeights {
  linux: Record<string, number>;
  win32: Record<string, number>;
}

export const WEIGHTS_FILE = resolve(import.meta.dirname, "unit-shard-weights.json");

export function readWeights(file = WEIGHTS_FILE): ShardWeights {
  return JSON.parse(readFileSync(file, "utf8")) as ShardWeights;
}

export function tableFor(weights: ShardWeights, platform: string): Record<string, number> {
  return platform === "win32" ? weights.win32 : weights.linux;
}

/** A file's key in the table: its path from `root`, with forward slashes, whichever separator either side uses. */
export function fileKey(root: string, moduleId: string): string {
  const base = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const id = moduleId.replaceAll("\\", "/");
  // Case-blind on the prefix alone, since a Windows drive letter can arrive in either case.
  return id.toLowerCase().startsWith(base.toLowerCase() + "/") ? id.slice(base.length + 1) : id;
}

/** What a file the table does not name is taken to cost when the shards are cut: the table's median, so a newly
 *  added file counts as a typical one rather than as nothing. */
export function unknownWeight(table: Record<string, number>): number {
  const known = Object.values(table)
    .filter((ms) => ms > 0)
    .sort((a, b) => a - b);
  return known.length ? known[Math.floor(known.length / 2)] : 1;
}

/**
 * The shard each file runs in, 0-based, in the order `keys` came: the heaviest file first, each to the shard with the
 * least weight so far — the fewest files, then the lowest index, on a tie.
 *
 * Every shard is a separate process that computes the whole plan and keeps its own part, so the plan must not depend
 * on the order vitest found the files in: the files are put in one order of their own first, by weight and then by key
 * compared code unit by code unit (a locale compare could order two machines differently).
 */
export function planShards(keys: string[], weights: number[], count: number): number[] {
  const order = keys
    .map((key, at) => ({ key, at, weight: weights[at] }))
    .sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : a.at - b.at));
  const load = Array.from({ length: count }, () => ({ weight: 0, files: 0 }));
  const shardOf = Array<number>(keys.length);
  for (const { at, weight } of order) {
    let to = 0;
    for (let k = 1; k < count; k++) {
      const a = load[k];
      const b = load[to];
      if (a.weight < b.weight || (a.weight === b.weight && a.files < b.files)) to = k;
    }
    load[to].weight += weight;
    load[to].files += 1;
    shardOf[at] = to;
  }
  return shardOf;
}

/** The shard each of `keys` runs in under `table`, 0-based: the cut the sequencer makes, with a file the table does not
 *  name weighed at `unknownWeight`. Anything that shows a plan computes it here, over every collected file. */
export function cutShards(keys: string[], table: Record<string, number>, count: number): number[] {
  const fallback = unknownWeight(table);
  return planShards(
    keys,
    keys.map((key) => table[key] ?? fallback),
    count,
  );
}

/**
 * Cuts vitest's `--shard=k/N` by how long the files take rather than by how many there are, and starts the longest
 * files first within a run. The weights are measured, per platform: scripts/unit-shard-weights.json.
 *
 * Vitest's own split sorts the files by a hash of their path and gives each shard an equal count, so where the heavy
 * files land is chance; and with no timing cache, as on a CI runner, it starts the largest files by size first, which
 * is not the same as the longest-running.
 */
export class FrontendSequencer extends BaseSequencer {
  private readonly weights: ShardWeights;

  constructor(ctx: Vitest, weights: ShardWeights = readWeights()) {
    super(ctx);
    this.weights = weights;
  }

  private table(): Record<string, number> {
    return tableFor(this.weights, process.platform);
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const keys = files.map((file) => fileKey(root, file.moduleId));
    const plan = cutShards(keys, this.table(), shard.count);
    return files.filter((_, at) => plan[at] === shard.index - 1);
  }

  /** The files the table knows, longest first; the files it does not know ahead of them, in vitest's own order —
   *  their cost is unmeasured, and a file started first cannot be the one a run waits on at the end. */
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    const { root } = this.ctx.config;
    const table = this.table();
    const weight = (file: TestSpecification): number | undefined => table[fileKey(root, file.moduleId)];
    return sorted.sort((a, b) => {
      const wa = weight(a);
      const wb = weight(b);
      if (wa === undefined || wb === undefined) return (wa === undefined ? 0 : 1) - (wb === undefined ? 0 : 1);
      return wb - wa;
    });
  }
}

#!/usr/bin/env node
// Derives scripts/unit-shard-weights.json — how long each unit test file runs in CI, per platform — from a ci.yml
// run that actually happened. scripts/vitest-sequencer.ts cuts vitest's `--shard=k/N` by it and starts the longest
// files first, so a shard is sized by the time its files take rather than by how many there are.
//
//   node scripts/unit-shard-weights.mjs <run id>        a ci.yml run, read through `gh`
//   node scripts/unit-shard-weights.mjs --log <file>    the same log already on disk
//   …                                   --shards <N>    the split to print the plan for (default: the run's own)
//   …                                   --apply         write the table; without it nothing is written
//
// What it reads is the line vitest's default reporter prints as each file finishes — ` ✓ <file> (12 tests) 3456ms` —
// in the jobs that run the unit suite: `frontend (k)` on Linux, under coverage, and `unit-windows (k)` on Windows.
// That time is the file's tests and hooks; the import and collection before them are not in it, so a file that does
// its work while it is being collected reads lighter than it runs.
//
// Why the split is by time, and what it buys: docs/{en,ja}/repository-checks.md ("The unit shards").
//
// A LOG THAT IS NOT ONE COMPLETE, GREEN RUN IS REFUSED RATHER THAN ABSORBED, for the reason
// scripts/race-shard-weights.mjs gives: a log that is partial, failed, or stitched from two runs derives a table that
// is well-formed and wrong, and nothing downstream can tell — the sequencer takes any table, and a wrong one only
// makes the shards uneven again.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { cutShards, fileKey, readWeights, unknownWeight, WEIGHTS_FILE } from "./vitest-sequencer.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The ci.yml jobs that run the unit suite, and the table each one's times go into. */
export const JOBS = new Map([
  ["frontend", "linux"],
  ["unit-windows", "win32"],
]);

// `gh run view --log` writes each escape character as the two characters `^[`; a log saved some other way may
// carry the real one.
const ESCAPE = /(?:\x1b|\^\[)\[[0-9;]*m/g;
// `<job> (<matrix value>)<TAB><step><TAB><timestamp> <the line>`
const PREFIX = /^([\w-]+) \((\d+)\)\t([^\t]*)\t\S+ (.*)$/;
const SHARD = /--shard=(\d+)\/(\d+)/;
// What gh writes in the step column of every line of a run whose steps it cannot name. The step is then the one
// whose header — the runner's own `##[group]Run <command>` line — came last in the same job.
const UNNAMED = "UNKNOWN STEP";
const HEADER = /^##\[group\](Run .*)$/;
// A finished FILE, which the reporter indents by one space; the cases under it are indented further. ✓ passed,
// ↓ skipped whole (and printed with no time), ❯ or × failed.
const FILE = /^ ([✓↓×❯]) (\S+) \(([^)]*)\)(?: (\d+)ms)?$/;
const SUMMARY = /^ Test Files\s+(.*?)\s*\((\d+)\)$/;

/** Every unit shard job in a `gh run view --log`: which shard it ran, the files it finished, and the summary it
 *  ended on. One entry per job and step: two runs of one job under the same step read as one entry that ends twice,
 *  and under another split as two entries of one job, and logProblems refuses both. */
export function readLog(text) {
  const jobs = new Map();
  const opened = new Map();
  for (const raw of text.split("\n")) {
    const m = raw.replace(ESCAPE, "").replace(/\r$/, "").match(PREFIX);
    if (!m) continue;
    const [, name, label, column, line] = m;
    const id = `${name} (${label})`;
    let step = column;
    if (column === UNNAMED) {
      const header = line.match(HEADER);
      if (header) opened.set(id, header[1]);
      step = opened.get(id) ?? "";
    }
    const platform = JOBS.get(name);
    const shard = step.match(SHARD);
    if (!platform || !shard) continue;
    const at = `${id}\t${step}`;
    if (!jobs.has(at)) {
      jobs.set(at, { id, platform, index: Number(shard[1]), count: Number(shard[2]), files: [], summaries: [] });
    }
    const job = jobs.get(at);
    const file = line.match(FILE);
    if (file) {
      job.files.push({ path: file[2], mark: file[1], ms: file[4] === undefined ? null : Number(file[4]) });
      continue;
    }
    const summary = line.match(SUMMARY);
    if (summary) job.summaries.push({ text: summary[1], total: Number(summary[2]) });
  }
  const list = [...jobs.values()];
  for (const job of list) job.twin = list.some((other) => other !== job && other.id === job.id);
  return list;
}

/** What is wrong with the log as one complete, green run of every unit shard. Empty when nothing is. */
export function logProblems(jobs) {
  const out = [];
  const corpora = [];
  for (const [name, platform] of JOBS) {
    const mine = jobs.filter((job) => job.platform === platform);
    if (!mine.length) {
      out.push(`no \`${name} (k)\` job runs a --shard step — wrong run, wrong workflow, or the job was renamed`);
      continue;
    }
    const twice = [...new Set(mine.filter((job) => job.twin).map((job) => job.id))];
    if (twice.length) out.push(`${twice.join(", ")} ran more than once in this file — it is more than one run`);
    const counts = [...new Set(mine.map((job) => job.count))];
    if (counts.length > 1) out.push(`${name}: the jobs split into ${counts.join(" and ")} — more than one run`);
    const count = Math.max(...counts);
    for (let k = 1; k <= count; k++) {
      const ran = mine.filter((job) => job.index === k);
      if (!ran.length) out.push(`${name}: shard ${k} of ${count} never ran — the log is part of a run`);
      else if (ran.length > 1 && !twice.length) out.push(`${name}: shard ${k} of ${count} ran more than once`);
    }
    const seen = new Map();
    for (const job of mine) {
      if (job.summaries.length !== 1) {
        out.push(
          job.summaries.length
            ? `${job.id} ends ${job.summaries.length} times — the file is more than one run`
            : `${job.id} never printed its summary — cancelled, timed out, or cut short`,
        );
      } else if (job.summaries[0].total !== job.files.length) {
        out.push(`${job.id} reports ${job.summaries[0].total} files but the log finishes ${job.files.length}`);
      }
      const failed = job.files.filter((f) => f.mark === "❯" || f.mark === "×").map((f) => f.path);
      if (failed.length || job.summaries.some((s) => /\bfailed\b/.test(s.text))) {
        out.push(
          `${job.id} failed (${failed.join(", ") || "see its summary"}) — a failed file's time is not what it ` +
            "costs when it passes, so derive from a run whose unit jobs passed",
        );
      }
      for (const f of job.files) {
        if (f.ms === null && f.mark !== "↓") out.push(`${job.id}: ${f.path} finished with no time`);
        if (seen.has(f.path)) out.push(`${name}: ${f.path} finished in ${seen.get(f.path)} and in ${job.id}`);
        seen.set(f.path, job.id);
      }
    }
    corpora.push({ name, files: new Set(seen.keys()) });
  }
  if (corpora.length === 2) {
    const [a, b] = corpora;
    const onlyA = [...a.files].filter((f) => !b.files.has(f));
    const onlyB = [...b.files].filter((f) => !a.files.has(f));
    if (onlyA.length || onlyB.length) {
      out.push(
        `the two platforms ran different files — only on ${a.name}: ${onlyA.join(", ") || "none"}; ` +
          `only on ${b.name}: ${onlyB.join(", ") || "none"}`,
      );
    }
  }
  return out;
}

/** The table a clean log derives: each file's time on each platform, 0 for a file the run skipped whole, keys in
 *  order so a re-derivation diffs by value. */
export function tablesFrom(jobs) {
  const out = {};
  for (const platform of JOBS.values()) {
    const files = jobs.filter((job) => job.platform === platform).flatMap((job) => job.files);
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    out[platform] = Object.fromEntries(files.map((f) => [f.path, f.ms ?? 0]));
  }
  return out;
}

/** Against the files this checkout collects, both directions only reported: a file the log does not time stays out of
 *  the table, which the sequencer weighs as a typical file — the state of any branch that adds one — and a file the
 *  checkout no longer has is left out of it. A log cut short is refused before this, by its shards and summaries. */
export function corpusProblems(tables, collected) {
  const missing = new Set();
  const gone = new Set();
  for (const table of Object.values(tables)) {
    for (const file of collected) if (!(file in table)) missing.add(file);
    for (const file of Object.keys(table)) if (!collected.has(file)) gone.add(file);
  }
  return { missing: [...missing].sort(), gone: [...gone].sort() };
}

// --- the command -------------------------------------------------------------

function die(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

const argv = process.argv.slice(2);
function flag(name) {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("--")) die(`${name} needs a value`);
  return value;
}

function logText() {
  const file = flag("--log");
  if (file) {
    try {
      return readFileSync(file, "utf8");
    } catch (e) {
      die(`--log ${file}: ${e.message}`);
    }
  }
  const values = new Set(["--log", "--shards"].map(flag).filter(Boolean));
  const runId = argv.find((a) => !a.startsWith("--") && !values.has(a));
  if (!runId) die("give a ci.yml run id, or --log <file> — see the header");
  // Not piped into anything: a pipeline's status is its last command's, and a `gh` that could not read the run
  // would arrive here as an empty log rather than as a failure.
  const r = spawnSync("gh", ["run", "view", runId, "--log"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.error) die(`gh could not be started: ${r.error.message}`);
  if (r.status !== 0) die(`gh run view ${runId} exited ${r.status}: ${r.stderr.trim().split("\n")[0] ?? ""}`);
  return r.stdout;
}

/** The test files this checkout collects, asked of vitest itself rather than globbed here, so the include patterns
 *  have one home. */
function collected() {
  const scratch = mkdtempSync(join(tmpdir(), "urx-unit-weights-"));
  try {
    const out = join(scratch, "list.json");
    const bin = join(repo, "node_modules", "vitest", "vitest.mjs");
    const r = spawnSync(process.execPath, [bin, "list", "--filesOnly", `--json=${out}`], {
      cwd: repo,
      encoding: "utf8",
    });
    if (r.error) die(`vitest could not be started: ${r.error.message}`);
    if (r.status !== 0) die(`vitest list exited ${r.status}: ${r.stderr.trim().split("\n").slice(0, 4).join("\n")}`);
    return new Set(JSON.parse(readFileSync(out, "utf8")).map((entry) => fileKey(repo, entry.file)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function main() {
  const jobs = readLog(logText());
  const problems = logProblems(jobs);
  if (problems.length) die(`the log is not one complete, green run of the unit shards:\n  ${problems.join("\n  ")}`);
  const tables = tablesFrom(jobs);
  const files = collected();
  const { missing, gone } = corpusProblems(tables, files);
  if (missing.length) {
    console.log(
      `not in the log, so left out and weighed as a typical file: ${missing.length} file(s)\n  ` +
        missing.slice(0, 12).join("\n  "),
    );
  }
  if (gone.length) {
    console.log(`left out, not in this checkout: ${gone.join(", ")}`);
    for (const table of Object.values(tables)) for (const file of gone) delete table[file];
  }

  const shardsFlag = flag("--shards");
  if (shardsFlag !== null && !(Number.isInteger(Number(shardsFlag)) && Number(shardsFlag) >= 1)) {
    die(`--shards must be a positive integer, not "${shardsFlag}"`);
  }
  let current = null;
  try {
    current = readWeights();
  } catch {
    // No table yet, or one that does not parse: everything below is then a change.
  }
  // The plan shown is the one the sequencer makes over this checkout: every collected file, the ones the log does not
  // time at the table's median.
  const all = [...files].sort();
  for (const [name, platform] of JOBS) {
    const table = tables[platform];
    const keys = Object.keys(table);
    const count = Number(shardsFlag ?? jobs.find((job) => job.platform === platform).count);
    const fallback = unknownWeight(table);
    const weight = (key) => table[key] ?? fallback;
    const plan = cutShards(all, table, count);
    const shards = Array.from({ length: count }, (_, k) => {
      const mine = all.filter((_, at) => plan[at] === k);
      return { files: mine.length, ms: mine.reduce((s, key) => s + weight(key), 0) };
    });
    const total = keys.reduce((s, key) => s + table[key], 0);
    const heaviest = [...keys].sort((a, b) => table[b] - table[a]).slice(0, 3);
    const was = current?.[platform] ?? {};
    const changed = keys.filter((k) => was[k] !== table[k]).length;
    const dropped = Object.keys(was).filter((k) => !(k in table)).length;
    console.log(
      `\n${platform} (${name}): ${keys.length} files timed, ${(total / 1000).toFixed(0)} s in all; ` +
        `${changed} differ from the table, ${dropped} leave it`,
    );
    console.log(`  heaviest: ${heaviest.map((k) => `${k} ${(table[k] / 1000).toFixed(0)} s`).join(", ")}`);
    console.log(
      `  the ${all.length} files this checkout collects, cut ${count} ways: ` +
        shards.map((s) => `${(s.ms / 1000).toFixed(0)} s (${s.files} files)`).join(" / ") +
        ` — a file the table lacks counts as ${(fallback / 1000).toFixed(1)} s`,
    );
  }
  const text = JSON.stringify(tables, null, 2) + "\n";
  if (!argv.includes("--apply")) {
    console.log(`\nnothing written — --apply writes ${WEIGHTS_FILE.slice(repo.length + 1)}`);
    return;
  }
  writeFileSync(WEIGHTS_FILE, text);
  console.log(`\nwrote ${WEIGHTS_FILE.slice(repo.length + 1)}`);
}

/** Whether THIS module is the program, rather than something a test imported. */
function isEntry(url) {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntry(import.meta.url)) main();

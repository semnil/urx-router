// scripts/unit-shard-weights.mjs reads a ci.yml run's log into the table the unit shards are cut by, and refuses a
// log that is not one complete, green run. Each refusal is put in front of it here with a log built to need it; the
// committed table is held to the files vitest collects; and the command is run once end to end, without --apply.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { corpusProblems, logProblems, readLog, tablesFrom } from "./unit-shard-weights.mjs";
import { cutShards, fileKey, readWeights, WEIGHTS_FILE } from "./vitest-sequencer.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const vitestBin = path.join(repo, "node_modules", "vitest", "vitest.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unit-shard-weights-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const STEP = { frontend: "Run pnpm test:coverage", "unit-windows": "Run pnpm test" };

/** One shard job's lines as `gh run view --log` prints them, escapes written the way gh writes them. */
function job(name, k, n, files, { summary = true, total = files.length } = {}) {
  const at = (line) => `${name} (${k})\t${STEP[name]} --shard=${k}/${n}\t2026-01-01T00:00:00.0000000Z ${line}`;
  const lines = [at(`^[[33m RUN ^[[39m v5.1.2`)];
  for (const [file, ms, mark = "✓"] of files) {
    const timed = ms === null ? "" : ` ^[[32m${ms}^[[2mms^[[22m`;
    lines.push(at(` ^[[32m${mark}^[[39m ${file} ^[[2m(^[[22m3 tests^[[2m)^[[22m${timed}`));
    // A case under the file, which is indented further and is not a file.
    lines.push(at(`   ✓ src/elsewhere.test.ts (2 tests) 5ms`));
  }
  if (summary) lines.push(at(`^[[2m Test Files ^[[22m ^[[1m^[[32m${total} passed^[[39m^[[22m^[[90m (${total})^[[39m`));
  return lines;
}

const A = "src/a.test.ts";
const B = "src/b.test.ts";
const C = "scripts/c.test.mjs";
const S = "src/s.local.test.ts";

/** A clean run of two shards on each platform, with one file skipped whole. */
function cleanLog() {
  return [
    ...job("frontend", 1, 2, [
      [A, 3000],
      [S, null, "↓"],
    ]),
    ...job("frontend", 2, 2, [
      [B, 2000],
      [C, 10],
    ]),
    // A step outside the unit suite whose output looks like a finished file.
    `frontend (1)\tRun pnpm build\t2026-01-01T00:00:00.0000000Z  ✓ src/built.test.ts (1 tests) 9ms`,
    ...job("unit-windows", 1, 2, [
      [B, 1500],
      [S, null, "↓"],
    ]),
    ...job("unit-windows", 2, 2, [
      [A, 900],
      [C, 40],
    ]),
  ];
}

const problems = (lines) => logProblems(readLog(lines.join("\n")));

describe("reading a run's log", () => {
  it("takes each file's time per platform, a whole-file skip at 0, and nothing from other steps or cases", () => {
    const jobs = readLog(cleanLog().join("\n"));
    expect(logProblems(jobs)).toEqual([]);
    expect(tablesFrom(jobs)).toEqual({
      linux: { [C]: 10, [A]: 3000, [B]: 2000, [S]: 0 },
      win32: { [C]: 40, [A]: 900, [B]: 1500, [S]: 0 },
    });
    expect(Object.keys(tablesFrom(jobs).linux)).toEqual([C, A, B, S]);
  });

  it("reads a log whose escapes are the real character", () => {
    const real = cleanLog().map((line) => line.replaceAll("^[", "\x1b"));
    expect(tablesFrom(readLog(real.join("\n")))).toEqual(tablesFrom(readLog(cleanLog().join("\n"))));
  });

  it("reads a log whose steps gh could not name, by the header that opens each step", () => {
    // gh's form for such a run: every step column reads UNKNOWN STEP, and each step starts with the runner's own
    // `##[group]Run <command>` line.
    const unnamed = [];
    let last = "";
    for (const line of cleanLog()) {
      const [id, step, rest] = line.split("\t");
      if (`${id}\t${step}` !== last) {
        unnamed.push(`${id}\tUNKNOWN STEP\t2026-01-01T00:00:00.0000000Z ##[group]${step}`);
        last = `${id}\t${step}`;
      }
      unnamed.push(`${id}\tUNKNOWN STEP\t${rest}`);
    }
    const jobs = readLog(unnamed.join("\n"));
    expect(logProblems(jobs)).toEqual([]);
    expect(tablesFrom(jobs)).toEqual(tablesFrom(readLog(cleanLog().join("\n"))));
  });

  it("refuses a log with no unit shard job", () => {
    expect(problems([])).toEqual([
      expect.stringContaining("no `frontend (k)` job"),
      expect.stringContaining("no `unit-windows (k)` job"),
    ]);
  });

  it("refuses a shard that never printed its summary", () => {
    const log = cleanLog();
    const cut = log.findIndex((line) => line.startsWith("frontend (2)") && line.includes("Test Files"));
    log.splice(cut, 1);
    expect(problems(log)).toEqual([expect.stringContaining("frontend (2) never printed its summary")]);
  });

  it("refuses a shard whose summary counts other files than it finished", () => {
    const log = cleanLog().filter((line) => !(line.startsWith("frontend (2)") && line.includes(C)));
    expect(problems(log)).toEqual(
      expect.arrayContaining([expect.stringContaining("frontend (2) reports 2 files but the log finishes 1")]),
    );
  });

  it("refuses a run in which a file failed", () => {
    const log = cleanLog().filter((line) => !line.startsWith("unit-windows (2)"));
    log.push(
      ...job("unit-windows", 2, 2, [
        [A, 900, "❯"],
        [C, 40],
      ]),
    );
    expect(problems(log)).toEqual([expect.stringContaining(`unit-windows (2) failed (${A})`)]);
  });

  it("refuses a shard that is missing, and a split counted two ways", () => {
    const missing = cleanLog().filter((line) => !line.startsWith("unit-windows (2)"));
    expect(problems(missing)).toEqual(
      expect.arrayContaining([expect.stringContaining("unit-windows: shard 2 of 2 never ran")]),
    );
    const mixed = cleanLog().filter((line) => !line.startsWith("frontend (2)"));
    mixed.push(...job("frontend", 2, 3, [[B, 2000]]), ...job("frontend", 3, 3, [[C, 10]]));
    expect(problems(mixed)).toEqual(
      expect.arrayContaining([expect.stringContaining("frontend: the jobs split into 2 and 3")]),
    );
  });

  it("refuses a file that holds a job twice, whichever order the two runs were joined in", () => {
    const again = job("frontend", 1, 2, [
      [A, 2500],
      [S, null, "↓"],
    ]);
    for (const log of [
      [...cleanLog(), ...again],
      [...again, ...cleanLog()],
    ]) {
      expect(problems(log)).toEqual(expect.arrayContaining([expect.stringContaining("frontend (1) ends 2 times")]));
    }
    // …and the same job from a run cut another number of ways, whose step reads differently.
    expect(problems([...cleanLog(), ...job("frontend", 1, 3, [[A, 2500]])])).toEqual(
      expect.arrayContaining([expect.stringContaining("frontend (1) ran more than once in this file")]),
    );
  });

  it("refuses a file finished in two shards, and platforms that ran different files", () => {
    const log = cleanLog().filter((line) => !line.startsWith("frontend (2)"));
    log.push(
      ...job("frontend", 2, 2, [
        [B, 2000],
        [A, 10],
      ]),
    );
    expect(problems(log)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`frontend: ${A} finished in frontend (1) and in frontend (2)`),
        expect.stringContaining(`only on frontend: none; only on unit-windows: ${C}`),
      ]),
    );
  });
});

describe("against the files this checkout collects", () => {
  it("names what the log lacks and what the checkout no longer has", () => {
    const tables = { linux: { [A]: 1, [B]: 2 }, win32: { [A]: 1, [B]: 2 } };
    expect(corpusProblems(tables, new Set([A, C]))).toEqual({ missing: [C], gone: [B] });
  });

  // A stale key costs nothing when the suite runs, but it is how a rename shows: the renamed file is weighed as a
  // typical one until the table is re-derived.
  it("the committed table names only files vitest collects, as whole milliseconds", () => {
    const out = path.join(tmp, "list.json");
    const r = spawnSync(process.execPath, [vitestBin, "list", "--filesOnly", `--json=${out}`], {
      cwd: repo,
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    const collected = new Set(JSON.parse(fs.readFileSync(out, "utf8")).map((entry) => fileKey(repo, entry.file)));
    const weights = readWeights();
    expect(Object.keys(weights).sort()).toEqual(["linux", "win32"]);
    for (const table of Object.values(weights)) {
      expect(Object.keys(table).filter((file) => !collected.has(file))).toEqual([]);
      expect(Object.values(table).filter((ms) => !Number.isInteger(ms) || ms < 0)).toEqual([]);
    }
  });
});

describe("the command", () => {
  /** The command's result, and whether it changed the committed table — which is put back either way, so a case that
   *  fails here cannot leave the tree carrying a table derived from a log made up for the test. */
  const run = (...args) => {
    const before = fs.readFileSync(WEIGHTS_FILE, "utf8");
    try {
      const r = spawnSync(process.execPath, [path.join(repo, "scripts/unit-shard-weights.mjs"), ...args], {
        cwd: repo,
        encoding: "utf8",
      });
      return { ...r, wrote: fs.readFileSync(WEIGHTS_FILE, "utf8") !== before };
    } finally {
      if (fs.readFileSync(WEIGHTS_FILE, "utf8") !== before) fs.writeFileSync(WEIGHTS_FILE, before);
    }
  };

  it("refuses a partial log and writes nothing", () => {
    const log = path.join(tmp, "partial.log");
    fs.writeFileSync(log, cleanLog().slice(0, 4).join("\n"));
    const r = run("--log", log, "--apply");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("the log is not one complete, green run");
    expect(r.wrote).toBe(false);
  });

  // The plan printed is the one the sequencer makes: over every collected file, the one the log lacks included.
  it("prints the sequencer's plan over this checkout's files, names one the log lacks, and writes nothing without --apply", () => {
    const listed = path.join(tmp, "all.json");
    spawnSync(process.execPath, [vitestBin, "list", "--filesOnly", `--json=${listed}`], { cwd: repo });
    const all = JSON.parse(fs.readFileSync(listed, "utf8")).map((entry) => fileKey(repo, entry.file));
    const [lacking, ...files] = all;
    const halves = [files.filter((_, i) => i % 2), files.filter((_, i) => !(i % 2))];
    const table = Object.fromEntries(halves.flatMap((half) => half.map((file, i) => [file, 100 + i])));
    const sorted = [...all].sort();
    const plan = cutShards(sorted, table, 3);
    const counts = [0, 1, 2].map((k) => plan.filter((shard) => shard === k).length);
    const lines = ["frontend", "unit-windows"].flatMap((name) =>
      halves.flatMap((half, k) =>
        job(
          name,
          k + 1,
          2,
          half.map((file, i) => [file, 100 + i]),
        ),
      ),
    );
    const log = path.join(tmp, "whole.log");
    fs.writeFileSync(log, lines.join("\n"));
    const r = run("--log", log, "--shards", "3");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`weighed as a typical file: 1 file(s)\n  ${lacking}\n`);
    expect(r.stdout).toContain(`linux (frontend): ${files.length} files timed`);
    const cut = r.stdout.split("\n").filter((line) => line.includes(`the ${all.length} files this checkout collects`));
    expect(cut).toHaveLength(2);
    for (const line of cut) {
      expect(line.match(/\((\d+) files\)/g)).toEqual(counts.map((n) => `(${n} files)`));
    }
    expect(r.stdout).toContain("nothing written");
    expect(r.wrote).toBe(false);
  });
});

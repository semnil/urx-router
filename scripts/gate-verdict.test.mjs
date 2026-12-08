// The verdict step of the two merge gates, `ci-required` (ci.yml) and `race-required`
// (race.yml), run as GitHub runs it: the script out of the workflow, with a `needs` context
// built here. What it decides is whether a pull request may merge, and the case it exists for
// is a job no runner ever took, whose result in `needs` is neither `failure` nor `cancelled`.
// The lists the script walks are read from the workflow as well, so a job added to a gate is
// judged here without being named here.
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBlock } from "./workflow-block.test-util.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STEP = "Fail unless every job that had to run ran and passed";

// Skipped where the tools are absent, and the skip is named rather than silent.
const has = (command) => !spawnSync(command, ["--version"], { encoding: "utf8" }).error;
const toolsAvailable = has("bash") && has("jq");

/**
 * One gate: its script, and the two lists its step hands the script. The lists are read
 * from that step alone, up to the next step of the job: a variable written on another step
 * is one GitHub does not hand this script.
 */
function gateOf(file) {
  const text = readFileSync(join(ROOT, ".github/workflows", file), "utf8").replace(/\r\n/g, "\n");
  const from = text.indexOf(STEP);
  if (from < 0) throw new Error(`${file} has no step named "${STEP}"`);
  const item = /^( *)- /.exec(text.slice(text.lastIndexOf("\n", from) + 1));
  if (!item) throw new Error(`${file}: "${STEP}" is not the first key of a step`);
  const rest = text.slice(from);
  const next = rest.search(new RegExp(`^${item[1]}- `, "m"));
  const step = next < 0 ? rest : rest.slice(0, next);
  const listOf = (name) => {
    const match = new RegExp(`^\\s*${name}: (.+)$`, "m").exec(step);
    if (!match) throw new Error(`${file}: the step carries no ${name}`);
    return match[1].trim().split(/\s+/);
  };
  return { block: runBlock(text, STEP), jobs: listOf("JOBS"), skips: listOf("SKIPS") };
}

const PASSED = { result: "success", outputs: { ran: "true" } };
const SKIPPED = { result: "skipped", outputs: {} };

/** Run a gate's script over `needs`, with `preflight`'s or `detect`'s answer in `flag`. */
function verdict(gate, needs, flag) {
  const dir = mkdtempSync(join(tmpdir(), "urx-gate-verdict-"));
  const path = join(dir, "block.sh");
  writeFileSync(path, gate.block);
  const proc = spawnSync("bash", ["-e", path], {
    encoding: "utf8",
    cwd: dir,
    env: {
      ...process.env,
      NEEDS: typeof needs === "string" ? needs : JSON.stringify(needs, null, 2),
      JOBS: gate.jobs.join(" "),
      SKIPS: gate.skips.join(" "),
      SWITCH: flag,
    },
  });
  if (proc.error) throw new Error(`could not run the block: ${proc.error.message}`);
  return { status: proc.status, stdout: proc.stdout };
}

describe.skipIf(!toolsAvailable).each([
  ["ci.yml's ci-required", "ci.yml", "true"],
  ["race.yml's race-required", "race.yml", "true"],
])("%s", (_, file, runs) => {
  const gate = gateOf(file);
  const always = gate.jobs.filter((job) => !gate.skips.includes(job));
  const all = (entry) => Object.fromEntries(gate.jobs.map((job) => [job, entry]));
  // The run that leaves out the jobs the workflow may leave out: those skipped, the rest passed.
  const leftOut = () => ({ ...all(PASSED), ...Object.fromEntries(gate.skips.map((job) => [job, SKIPPED])) });
  const names = (out) => /Neither passed nor left out by design:(.*)/.exec(out)?.[1].trim().split(" ");

  it("judges a list with a job that always runs and a job that may be left out", () => {
    expect(always.length).toBeGreaterThan(0);
    expect(gate.skips.length).toBeGreaterThan(0);
    expect(gate.jobs).toEqual(expect.arrayContaining(gate.skips));
  });

  it("names no job twice in either list", () => {
    expect(new Set(gate.jobs).size).toBe(gate.jobs.length);
    expect(new Set(gate.skips).size).toBe(gate.skips.length);
  });

  it("passes a run in which every job ran and passed", () => {
    const r = verdict(gate, all(PASSED), runs);
    expect(r.stdout).not.toContain("::error::");
    expect(r.status).toBe(0);
  });

  it("passes a run that leaves out the jobs the workflow leaves out by design", () => {
    const r = verdict(gate, leftOut(), "false");
    expect(r.stdout).toContain("(left out by design)");
    expect(r.status).toBe(0);
  });

  // The job no runner took. Whatever word its result carries, it wrote no output.
  describe.each(gate.jobs)("with `%s` taken by no runner", (job) => {
    it.each([
      ["success", { result: "success", outputs: {} }],
      ["skipped", SKIPPED],
      ["an empty result", { result: "", outputs: {} }],
      ["no result", {}],
      ["null", null],
      ["cancelled", { result: "cancelled", outputs: {} }],
      ["failure", { result: "failure", outputs: {} }],
    ])("fails the run when its entry reads %s", (_, entry) => {
      const r = verdict(gate, { ...all(PASSED), [job]: entry }, runs);
      expect(r.status).toBe(1);
      expect(names(r.stdout)).toEqual([job]);
    });

    it("fails the run when the context does not carry it", () => {
      const needs = all(PASSED);
      delete needs[job];
      const r = verdict(gate, needs, runs);
      expect(r.status).toBe(1);
      expect(names(r.stdout)).toEqual([job]);
    });

    it("fails the run when it ran and failed", () => {
      const r = verdict(gate, { ...all(PASSED), [job]: { result: "failure", outputs: { ran: "true" } } }, runs);
      expect(r.status).toBe(1);
      expect(names(r.stdout)).toEqual([job]);
    });

    it("fails the run when it was cancelled after a runner took it", () => {
      const r = verdict(gate, { ...all(PASSED), [job]: { result: "cancelled", outputs: { ran: "true" } } }, runs);
      expect(r.status).toBe(1);
      expect(names(r.stdout)).toEqual([job]);
    });
  });

  // A skip is by design for the listed jobs alone, and only on the answer `false`.
  it.each(always)("fails a run that skipped `%s`, which no run leaves out", (job) => {
    const r = verdict(gate, { ...leftOut(), [job]: SKIPPED }, "false");
    expect(r.status).toBe(1);
    expect(names(r.stdout)).toEqual([job]);
  });

  it.each([
    ["true", runs],
    ["nothing", ""],
    ["FALSE", "FALSE"],
  ])("fails a run that skipped the jobs it may leave out when the answer was %s", (_, flag) => {
    const r = verdict(gate, leftOut(), flag);
    expect(r.status).toBe(1);
    expect(names(r.stdout)).toEqual(gate.jobs.filter((job) => gate.skips.includes(job)));
  });

  it("fails a run whose context cannot be read", () => {
    const r = verdict(gate, "not json", runs);
    expect(r.status).toBe(1);
    expect(names(r.stdout)).toEqual(gate.jobs);
  });

  it("prints what it read of every job on a run that passes", () => {
    const r = verdict(gate, all(PASSED), runs);
    for (const job of gate.jobs) expect(r.stdout).toContain(`${job}: result='success' ran='true' (passed)`);
  });
});

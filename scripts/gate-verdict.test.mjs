// The verdict step of the two merge gates, `ci-required` (ci.yml) and `race-required`
// (race.yml), run as GitHub runs it: the script out of the workflow, with a `needs` context
// built here. What it decides is whether a pull request may merge, and the case it exists for
// is a job no runner ever took, whose result in `needs` is neither `failure` nor `cancelled`.
// The lists the script walks are read from the workflow as well, so a job added to a gate is
// judged here without being named here. Each job a gate may leave out is left out on one answer
// of the job that decides the run's scope, `job=answer` in the step's `SKIPS`, and the script
// reads that answer out of every output of the deciding job, which the step hands it as
// `SWITCHES`; ci.yml leaves out its Rust jobs on one answer and its other jobs on another.
import { describe, expect, it, onTestFinished } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
 * One gate: its script, the two lists its step hands the script, and the answer each job in
 * `SKIPS` is left out on. The lists are read from that step alone, up to the next step of the
 * job: a variable written on another step is one GitHub does not hand this script.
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
  const entries = listOf("SKIPS");
  const on = Object.fromEntries(entries.map((entry) => entry.split("=")));
  return {
    block: runBlock(text, STEP),
    jobs: listOf("JOBS"),
    entries,
    skips: entries.map((entry) => entry.split("=")[0]),
    on,
    answers: [...new Set(Object.values(on))],
  };
}

const PASSED = { result: "success", outputs: { ran: "true" } };
const SKIPPED = { result: "skipped", outputs: {} };

/** Run a gate's script over `needs`, with `preflight`'s or `detect`'s outputs in `answers`: an
 *  object, or the text the step is handed in its place. */
function verdict(gate, needs, answers) {
  const dir = mkdtempSync(join(tmpdir(), "urx-gate-verdict-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "block.sh");
  writeFileSync(path, gate.block);
  const proc = spawnSync("bash", ["-e", path], {
    encoding: "utf8",
    cwd: dir,
    env: {
      ...process.env,
      NEEDS: typeof needs === "string" ? needs : JSON.stringify(needs, null, 2),
      JOBS: gate.jobs.join(" "),
      SKIPS: gate.entries.join(" "),
      SWITCHES: typeof answers === "string" ? answers : JSON.stringify(answers),
    },
  });
  if (proc.error) throw new Error(`could not run the block: ${proc.error.message}`);
  return { status: proc.status, stdout: proc.stdout };
}

describe.skipIf(!toolsAvailable).each([
  ["ci.yml's ci-required", "ci.yml"],
  ["race.yml's race-required", "race.yml"],
])("%s", (_, file) => {
  const gate = gateOf(file);
  const always = gate.jobs.filter((job) => !gate.skips.includes(job));
  const all = (entry) => Object.fromEntries(gate.jobs.map((job) => [job, entry]));
  /** Every answer `value`, beside an output no skip is left out on. */
  const answered = (value) => ({ ran: "true", ...Object.fromEntries(gate.answers.map((name) => [name, value])) });
  const runs = answered("true");
  const leftOutOn = (name) => gate.skips.filter((job) => gate.on[job] === name);
  // The run that leaves out `jobs`: those skipped, the rest passed.
  const leftOut = (jobs = gate.skips) => ({
    ...all(PASSED),
    ...Object.fromEntries(jobs.map((job) => [job, SKIPPED])),
  });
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

  it("names the answer each job it may leave out is left out on", () => {
    for (const entry of gate.entries) expect(entry).toMatch(/^[\w-]+=[\w-]+$/);
  });

  it("passes a run in which every job ran and passed", () => {
    const r = verdict(gate, all(PASSED), runs);
    expect(r.stdout).not.toContain("::error::");
    expect(r.status).toBe(0);
  });

  it("passes a run that leaves out the jobs the workflow leaves out by design", () => {
    const r = verdict(gate, leftOut(), answered("false"));
    expect(r.stdout).toContain("(left out by design)");
    expect(r.status).toBe(0);
  });

  // ci.yml's Rust jobs are left out on a pull request whose change is none of their inputs,
  // with every other job run: one answer false and the others true.
  it.each(gate.answers)("passes a run that leaves out the jobs on `%s` alone when that answer was false", (name) => {
    const r = verdict(gate, leftOut(leftOutOn(name)), { ...runs, [name]: "false" });
    expect(r.stdout).toContain("(left out by design)");
    expect(r.status).toBe(0);
  });

  // A skip is accepted on the job's own answer, never on another one's: an answer read for the
  // wrong job would let one job's scope leave out another.
  it.each(gate.answers)("fails a run that skipped the jobs on `%s` when only the other answers were false", (name) => {
    const r = verdict(gate, leftOut(leftOutOn(name)), { ...answered("false"), [name]: "true" });
    expect(r.status).toBe(1);
    expect(names(r.stdout)).toEqual(gate.jobs.filter((job) => gate.on[job] === name));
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
    const r = verdict(gate, { ...leftOut(), [job]: SKIPPED }, answered("false"));
    expect(r.status).toBe(1);
    expect(names(r.stdout)).toEqual([job]);
  });

  it.each([
    ["true", answered("true")],
    ["nothing", answered("")],
    ["FALSE", answered("FALSE")],
    ["missing", { ran: "true" }],
    ["unreadable", "not json"],
    ["handed no outputs at all", ""],
  ])("fails a run that skipped the jobs it may leave out when the answers were %s", (_, answers) => {
    const r = verdict(gate, leftOut(), answers);
    expect(r.status).toBe(1);
    expect(names(r.stdout)).toEqual(gate.jobs.filter((job) => gate.skips.includes(job)));
  });

  it("passes a run in which every job passed whatever the answers read", () => {
    expect(verdict(gate, all(PASSED), "not json").status).toBe(0);
  });

  it("fails a run whose context cannot be read", () => {
    const r = verdict(gate, "not json", runs);
    expect(r.status).toBe(1);
    expect(names(r.stdout)).toEqual(gate.jobs);
  });

  it("prints what it read of every job on a run that passes", () => {
    const r = verdict(gate, all(PASSED), runs);
    for (const job of always) expect(r.stdout).toContain(`${job}: result='success' ran='true' (passed)\n`);
    for (const job of gate.skips) {
      expect(r.stdout).toContain(`${job}: result='success' ran='true' (passed) ${gate.on[job]}='true'\n`);
    }
  });

  it("prints the answer each job was left out on", () => {
    const r = verdict(gate, leftOut(), answered("false"));
    for (const job of gate.skips) {
      expect(r.stdout).toContain(`${job}: result='skipped' ran='' (left out by design) ${gate.on[job]}='false'\n`);
    }
  });
});

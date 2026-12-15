// Whether a pull request changes a file the browser tiers beyond the ordinary one can answer for:
// ci.yml's `e2e-webkit` and `e2e-windows`, and race.yml's `race` and `race-webkit`. `preflight` and
// `detect` ask here with the pull request's changed files, and on `false` those jobs are left out of
// the run, with `ci-required` and `race-required` accepting their skip on that answer.
//
// The ordinary tier, ci.yml's `e2e`, reads the same files, and runs on every pull request anyway:
// `codecov/project` is a required context computed from its reports.
//
// An EXCLUSION, not a list of what to watch: every file is an input except those that provably
// reach none of what these jobs load. A watch list leaked three times in one sitting when race.yml
// was written that way (the leaks are listed beside its `detect`); the failure mode of a list is a
// dependency nobody added to it, the failure mode of this is a run nobody needed. What is left out:
//   - documentation, by the rule ci.yml's preflight decides `code` with (isDocumentation);
//   - the files under .github/ other than the actions these jobs use (.github/actions/) and the
//     workflow that declares the job asking: the other workflows, the repository's own
//     configuration (Dependabot, Codecov, CODEOWNERS, the templates, the merge-gate manifest) and
//     .github/tests/, which a workflow of its own runs;
//   - the unit-test files, src/**/*.test.ts and scripts/**/*.test.mjs. Nothing these jobs load
//     imports one: browser-inputs.test.mjs reads the imports of every file they can load.
//     A `*.test-util.ts` is not left out, since the E2E specs import some of them.
//
// `node scripts/browser-inputs.mjs [-z] <workflow>` reads paths from stdin, one a line (with `-z`,
// NUL-terminated, as `git diff -z` prints them), and prints `true` when one of them is an input of
// that workflow's browser jobs and `false` when none is. `<workflow>` is the asking workflow's own
// path, one of BROWSER_WORKFLOWS. A list with no path, or any other workflow, exits 1: the caller
// runs the jobs.
//
// Zero-dependency: neither `preflight` nor `detect` has a pnpm install.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The workflows whose jobs ask here, each by its own path. */
export const BROWSER_WORKFLOWS = [".github/workflows/ci.yml", ".github/workflows/race.yml"];

/** The generated model references are Markdown that skill-export.test.ts diffs against their
 *  generator, so ci.yml's preflight counts them as code. */
const MODEL_REFERENCE = ".claude/skills/urx-routing-planner/references/model-";

/** Documentation, as ci.yml's preflight reads it when it decides `code`: `docs/*` or `*.md`, apart
 *  from the generated model references. browser-inputs.test.mjs holds the two equal. */
export function isDocumentation(path) {
  if (path.startsWith(MODEL_REFERENCE) && path.endsWith(".md")) return false;
  return path.startsWith("docs/") || path.endsWith(".md");
}

/** A unit-test file: the unit suite runs it, and nothing a browser tier loads imports it. */
export const isUnitTest = (path) => /^src\/.+\.test\.ts$/.test(path) || /^scripts\/.+\.test\.mjs$/.test(path);

/** Whether `path`, relative to the repository root, is an input of the browser jobs `workflow`
 *  declares. */
export function isBrowserInput(path, workflow) {
  if (isDocumentation(path)) return false;
  if (path.startsWith(".github/")) return path.startsWith(".github/actions/") || path === workflow;
  return !isUnitTest(path);
}

/** `true` or `false` for a list of changed paths; null when the list holds no path or the workflow
 *  is not one of BROWSER_WORKFLOWS. */
export function touchesBrowser(paths, workflow) {
  if (!BROWSER_WORKFLOWS.includes(workflow)) return null;
  const listed = paths.filter((path) => path !== "");
  if (listed.length === 0) return null;
  return listed.some((path) => isBrowserInput(path, workflow));
}

function isEntry(url) {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const nul = args[0] === "-z";
  const workflow = nul ? args[1] : args[0];
  const input = readFileSync(0, "utf8");
  // A NUL-terminated path is taken as it is; a line loses the whitespace around it, a CR included.
  const paths = nul ? input.split("\0") : input.split("\n").map((path) => path.trim());
  const answer = touchesBrowser(paths, workflow);
  if (answer === null) {
    console.error(
      BROWSER_WORKFLOWS.includes(workflow)
        ? "no changed path on stdin"
        : `not a workflow this answers for: ${workflow ?? "(none)"} — one of ${BROWSER_WORKFLOWS.join(", ")}`,
    );
    process.exit(1);
  }
  console.log(String(answer));
}

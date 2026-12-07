// Whether a push to main may skip the jobs that would only repeat a pull request's CI run.
//
// `ci-required` in ci.yml leaves two markers, each an artifact whose name is what it says:
//   - on a pull request's run that passed with every job run, one named for the tree the run
//     checked out;
//   - on a push's run whose Rust jobs passed, one named for the state of CACHE_KEY_INPUTS in the
//     pushed commit.
// `preflight` asks here on a push, and on `true` it skips those jobs.
//
// The answer is `true` when all of these hold:
//   - the pushed commit is a merge of two parents;
//   - a marker named for the pushed commit's tree has not expired and was uploaded by a run whose
//     head is the merge's second parent, the pull request that was merged;
//   - a marker named for the pushed commit's cache state has not expired and was uploaded by a run
//     of this repository on the pushed branch.
//
// `node scripts/tested-tree.mjs` prints `true` or `false` on stdout and why on stderr, and exits 1
// when the commit or a marker list cannot be read. `node scripts/tested-tree.mjs cache-state`
// prints the cache state of HEAD, which is what `ci-required` names the second marker after.
//
// Zero-dependency: `preflight` has no pnpm install.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The artifact `ci-required` uploads for a pull request's run on `tree`. */
export const markerName = (tree) => `tested-tree-${tree}`;

/** The artifact `ci-required` uploads for a push's run whose Rust jobs passed on `state`. */
export const cacheMarkerName = (state) => `rust-cache-${state}`;

// The files that key the Rust test cache: `rust-macos` and `rust-windows` are the only jobs that
// save it, and a pull request restores it from main. ci.yml is among them for the `CARGO_*`
// variables it sets on those jobs, which the key folds in. The key folds in the runner's rustc as
// well, which no file here states: a toolchain release moves it with the cache state unchanged.
export const CACHE_KEY_INPUTS = [
  ".github/workflows/ci.yml",
  "src-tauri/.cargo/config.toml",
  "src-tauri/Cargo.lock",
  "src-tauri/Cargo.toml",
];

const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The tree and parents of a commit, from `git cat-file -p <commit>`. A shallow clone prints the
 *  parents it does not hold as well. */
export function readCommit(text) {
  const header = text.split("\n\n", 1)[0].split("\n");
  const ids = (key) =>
    header
      .filter((line) => line.startsWith(`${key} `))
      .map((line) => line.slice(key.length + 1).trim())
      .filter((id) => OBJECT_ID.test(id));
  const [tree] = ids("tree");
  if (tree === undefined) throw new Error("the commit names no tree");
  return { tree, parents: ids("parent") };
}

/** The state of CACHE_KEY_INPUTS in a commit, from `git ls-tree <commit> -- <CACHE_KEY_INPUTS>`:
 *  one id that changes when the content of any of them does. */
export function cacheState(listing) {
  const blobs = new Map();
  for (const line of listing.split("\n")) {
    const entry = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
    if (entry !== null && OBJECT_ID.test(entry[1])) blobs.set(entry[2], entry[1]);
  }
  const hash = createHash("sha256");
  for (const file of CACHE_KEY_INPUTS) {
    const blob = blobs.get(file);
    if (blob === undefined) throw new Error(`the commit holds no ${file}`);
    hash.update(`${blob}\n`);
  }
  return hash.digest("hex");
}

/** Why this push runs every job whatever markers exist, or `null`. */
export function refusal({ commit }) {
  if (commit.parents.length !== 2) {
    return `the pushed commit has ${commit.parents.length} parent(s) — not the merge of one pull request`;
  }
  return null;
}

/** The marker among `artifacts` (the REST shape) that says the merged pull request's run passed on
 *  this commit's tree, or `undefined`. A run on that head runs the workflows of that head, so what
 *  can leave the marker is what the merge itself brings to main. */
export function markerFor({ commit, artifacts }) {
  const [, merged] = commit.parents;
  return artifacts.find(
    (artifact) =>
      artifact.name === markerName(commit.tree) &&
      artifact.expired === false &&
      artifact.workflow_run?.head_sha === merged,
  );
}

/** The marker among `artifacts` that says the Rust jobs passed on `branch` with the cache key
 *  inputs in `state`, or `undefined`. A run of this repository on that branch is one the branch's
 *  own ci.yml drove: a pull request's run carries its own branch's name, or another repository's
 *  id. */
export function cacheMarkerFor({ state, branch, artifacts }) {
  return artifacts.find((artifact) => {
    const run = artifact.workflow_run;
    return (
      artifact.name === cacheMarkerName(state) &&
      artifact.expired === false &&
      run?.head_branch === branch &&
      Number.isInteger(run.repository_id) &&
      run.repository_id === run.head_repository_id
    );
  });
}

function runCommand(command, args) {
  const r = spawnSync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new Error(`${command}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${r.stderr.trim() || `exit ${r.status}`}`);
  return r.stdout;
}

/** The artifacts named `name`, as GitHub lists them. */
function artifactsNamed({ name, repository, run }) {
  const listed = JSON.parse(run("gh", ["api", `repos/${repository}/actions/artifacts?name=${name}&per_page=100`]));
  if (!Array.isArray(listed.artifacts)) throw new Error("the artifact list carries no `artifacts`");
  return listed.artifacts;
}

/** The cache state of HEAD. `run(command, args)` returns the command's stdout and throws when it
 *  fails. */
export function cacheStateOfHead(run = runCommand) {
  return cacheState(run("git", ["ls-tree", "HEAD", "--", ...CACHE_KEY_INPUTS]));
}

/** The answer and its reason, for HEAD pushed to `branch` of `repository`. `run` as above. */
export function skipDecision({ repository, branch, run = runCommand }) {
  const commit = readCommit(run("git", ["cat-file", "-p", "HEAD"]));
  const refused = refusal({ commit });
  if (refused !== null) return { skip: false, why: refused };
  const tested = markerName(commit.tree);
  const marker = markerFor({ commit, artifacts: artifactsNamed({ name: tested, repository, run }) });
  if (marker === undefined) {
    return { skip: false, why: `no marker ${tested} from a run on ${commit.parents[1]}` };
  }
  const state = cacheStateOfHead(run);
  const saved = cacheMarkerName(state);
  const cache = cacheMarkerFor({ state, branch, artifacts: artifactsNamed({ name: saved, repository, run }) });
  if (cache === undefined) {
    return { skip: false, why: `no marker ${saved} from a run on ${branch} — its Rust jobs save the test cache` };
  }
  return {
    skip: true,
    why: `run ${marker.workflow_run.id} passed on tree ${commit.tree}; run ${cache.workflow_run.id} saved the Rust test cache`,
  };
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

if (isEntry(import.meta.url)) {
  try {
    if (process.argv[2] === "cache-state") {
      console.log(cacheStateOfHead());
    } else {
      const repository = process.env.GITHUB_REPOSITORY;
      const branch = process.env.GITHUB_REF_NAME;
      if (!repository) throw new Error("GITHUB_REPOSITORY is not set");
      if (!branch) throw new Error("GITHUB_REF_NAME is not set");
      const { skip, why } = skipDecision({ repository, branch });
      console.error(why);
      console.log(String(skip));
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

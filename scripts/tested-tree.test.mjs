// scripts/tested-tree.mjs answers whether a push to main may skip the jobs that would only repeat a
// pull request's run. `true` skips the Rust, WebKit and Windows jobs with `ci-required` still green,
// so every way of answering it for a tree no run passed on is a silent skip of the jobs that would
// have caught the change, and every way of answering it for cache key inputs no run on main has
// built leaves main without the Rust test cache a pull request restores.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CACHE_KEY_INPUTS,
  cacheMarkerFor,
  cacheMarkerName,
  cacheState,
  markerFor,
  markerName,
  readCommit,
  refusal,
  skipDecision,
} from "./tested-tree.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOW = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8").replace(/\r\n/g, "\n");

const TREE = "8b1bb4e2c8d50a5009a60914395ad33f17215afe";
const BASE = "77b9d7d671eba62c4b641905f6bac06c844dd1df";
const MERGED = "1e41cc0644b44223e8df98e4784572cd30510ad5";
const OTHER = "0000000000000000000000000000000000000001";
const REPOSITORY_ID = 11;

/** `git ls-tree HEAD -- <CACHE_KEY_INPUTS>`, with `blobs` naming the id of a file by its path. */
const listing = (blobs = {}) =>
  CACHE_KEY_INPUTS.map((file, i) => `100644 blob ${blobs[file] ?? String(i + 2).repeat(40)}\t${file}`).join("\n") +
  "\n";
const STATE = cacheState(listing());

const commitText = (parents = [BASE, MERGED], tree = TREE) =>
  [`tree ${tree}`, ...parents.map((p) => `parent ${p}`), "author A <a@example.invalid> 1 +0000", "", "Merge"].join(
    "\n",
  );

const marker = (over = {}) => ({
  name: markerName(TREE),
  expired: false,
  workflow_run: { id: 7, head_sha: MERGED },
  ...over,
});

const cacheMarker = (over = {}) => ({
  name: cacheMarkerName(STATE),
  expired: false,
  workflow_run: { id: 9, head_branch: "main", repository_id: REPOSITORY_ID, head_repository_id: REPOSITORY_ID },
  ...over,
});

const artifactsUrl = (name) => `repos/owner/repo/actions/artifacts?name=${name}&per_page=100`;

/** `run` for skipDecision: git prints `commit` and `tree`, gh answers the artifacts of the name it
 *  was asked for (or throws `gh` on the call numbered `failAt`), and every call is recorded. */
function fake({
  commit = commitText(),
  tree = listing(),
  artifacts = [marker()],
  caches = [cacheMarker()],
  gh,
  failAt = 1,
} = {}) {
  const calls = [];
  let asked = 0;
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (command === "git") return args[0] === "ls-tree" ? tree : commit;
    asked += 1;
    if (gh !== undefined && asked === failAt) throw gh;
    const found = args[1].includes(`name=${cacheMarkerName("")}`) ? caches : artifacts;
    return JSON.stringify({ total_count: found.length, artifacts: found });
  };
  return { run, calls };
}

const ask = (options = {}) => {
  const f = fake(options);
  return { ...skipDecision({ repository: "owner/repo", branch: "main", run: f.run }), calls: f.calls };
};

describe("readCommit", () => {
  it("reads the tree and both parents of a merge", () => {
    expect(readCommit(commitText())).toEqual({ tree: TREE, parents: [BASE, MERGED] });
  });

  // The message is the committer's text: a line there that reads like a header is not one.
  it("stops at the end of the header", () => {
    const text = `tree ${TREE}\nparent ${BASE}\nauthor A <a@example.invalid> 1 +0000\n\nparent ${MERGED}\n`;
    expect(readCommit(text).parents).toEqual([BASE]);
  });

  it("refuses a commit that names no tree", () => {
    expect(() => readCommit(`parent ${BASE}\n\nmessage\n`)).toThrow("names no tree");
  });
});

describe("refusal", () => {
  it("has none for the merge of one pull request", () => {
    expect(refusal({ commit: { tree: TREE, parents: [BASE, MERGED] } })).toBeNull();
  });

  it.each([
    ["a direct or squashed commit", [BASE]],
    ["a root commit", []],
    ["an octopus merge", [BASE, MERGED, OTHER]],
  ])("refuses %s", (_, parents) => {
    expect(refusal({ commit: { tree: TREE, parents } })).toContain(`${parents.length} parent(s)`);
  });
});

describe("cacheState", () => {
  it("is one id for one content of the cache key inputs", () => {
    expect(STATE).toMatch(/^[0-9a-f]{64}$/);
    expect(cacheState(listing())).toBe(STATE);
  });

  it.each(CACHE_KEY_INPUTS)("changes when %s does", (file) => {
    expect(cacheState(listing({ [file]: "a".repeat(40) }))).not.toBe(STATE);
  });

  // Two inputs trading contents is a change to both, not none.
  it("changes when two inputs trade contents", () => {
    const [first, second] = CACHE_KEY_INPUTS;
    const traded = listing({ [first]: "3".repeat(40), [second]: "2".repeat(40) });
    expect(cacheState(traded)).not.toBe(STATE);
  });

  it("does not depend on the order git lists them in", () => {
    const reversed = listing().trimEnd().split("\n").reverse().join("\n");
    expect(cacheState(reversed)).toBe(STATE);
  });

  it.each(CACHE_KEY_INPUTS)("refuses a commit that holds no %s", (file) => {
    const without = listing()
      .split("\n")
      .filter((line) => !line.endsWith(`\t${file}`))
      .join("\n");
    expect(() => cacheState(without)).toThrow(`holds no ${file}`);
  });

  // A directory or a submodule under an input's name is not the file.
  it("reads only a blob as the input", () => {
    const [first] = CACHE_KEY_INPUTS;
    const asTree = listing().replace(
      `100644 blob ${"2".repeat(40)}\t${first}`,
      `040000 tree ${"2".repeat(40)}\t${first}`,
    );
    expect(() => cacheState(asTree)).toThrow(`holds no ${first}`);
  });
});

describe("markerFor", () => {
  const commit = { tree: TREE, parents: [BASE, MERGED] };

  it("finds the merged pull request's marker for the tree", () => {
    expect(markerFor({ commit, artifacts: [marker()] })).toEqual(marker());
  });

  it.each([
    ["for another tree", { name: markerName(OTHER) }],
    ["under another name that carries the tree", { name: `coverage-${TREE}` }],
    ["that has expired", { expired: true }],
    ["from a run on another head", { workflow_run: { id: 7, head_sha: OTHER } }],
    ["from a run on the first parent", { workflow_run: { id: 7, head_sha: BASE } }],
    ["that names no run", { workflow_run: null }],
  ])("passes over a marker %s", (_, over) => {
    expect(markerFor({ commit, artifacts: [marker(over)] })).toBeUndefined();
  });

  it("finds it among others of the same name", () => {
    const artifacts = [marker({ workflow_run: { id: 1, head_sha: OTHER } }), marker({ expired: true }), marker()];
    expect(markerFor({ commit, artifacts })?.workflow_run.id).toBe(7);
  });
});

describe("cacheMarkerFor", () => {
  const find = (artifacts) => cacheMarkerFor({ state: STATE, branch: "main", artifacts });

  it("finds the marker a run on the branch left for the state", () => {
    expect(find([cacheMarker()])).toEqual(cacheMarker());
  });

  const run = (over) => ({ workflow_run: { ...cacheMarker().workflow_run, ...over } });
  it.each([
    ["for another state", { name: cacheMarkerName("f".repeat(64)) }],
    ["under another name that carries the state", { name: `tested-tree-${STATE}` }],
    ["that has expired", { expired: true }],
    ["from a run on another branch", run({ head_branch: "feat/x" })],
    ["from a fork's branch of the same name", run({ head_repository_id: REPOSITORY_ID + 1 })],
    ["from a run that names no repository", run({ repository_id: undefined, head_repository_id: undefined })],
    ["that names no run", { workflow_run: null }],
  ])("passes over a marker %s", (_, over) => {
    expect(find([cacheMarker(over)])).toBeUndefined();
  });

  it("finds it among others of the same name", () => {
    const artifacts = [
      cacheMarker(run({ id: 1, head_branch: "feat/x" })),
      cacheMarker({ expired: true }),
      cacheMarker(),
    ];
    expect(find(artifacts)?.workflow_run.id).toBe(9);
  });
});

describe("skipDecision", () => {
  it("answers true for a tested tree whose cache key inputs a run on the branch has built", () => {
    const r = ask();
    expect(r.skip).toBe(true);
    expect(r.why).toContain("run 7");
    expect(r.why).toContain("run 9");
    expect(r.calls).toEqual([
      ["git", "cat-file", "-p", "HEAD"],
      ["gh", "api", artifactsUrl(markerName(TREE))],
      ["git", "ls-tree", "HEAD", "--", ...CACHE_KEY_INPUTS],
      ["gh", "api", artifactsUrl(cacheMarkerName(STATE))],
    ]);
  });

  it("answers false when the tree has no marker", () => {
    const r = ask({ artifacts: [] });
    expect(r.skip).toBe(false);
    expect(r.why).toContain(markerName(TREE));
  });

  it("answers false for a tree marker from another head", () => {
    expect(ask({ artifacts: [marker({ workflow_run: { id: 7, head_sha: OTHER } })] }).skip).toBe(false);
  });

  it("answers false for a tested tree whose cache state has no marker", () => {
    const r = ask({ caches: [] });
    expect(r.skip).toBe(false);
    expect(r.why).toContain(cacheMarkerName(STATE));
  });

  // The marker of the state before a change to an input is not this commit's.
  it.each(CACHE_KEY_INPUTS)("answers false for a tested tree that changed %s since the cache marker", (file) => {
    const r = ask({ tree: listing({ [file]: "a".repeat(40) }) });
    expect(r.skip).toBe(false);
    expect(r.why).not.toContain(cacheMarkerName(STATE));
  });

  it("answers false for a cache marker from another branch's run", () => {
    const other = { ...cacheMarker().workflow_run, head_branch: "feat/x" };
    expect(ask({ caches: [cacheMarker({ workflow_run: other })] }).skip).toBe(false);
  });

  // A refused push asks GitHub nothing: the answer is already decided.
  it("lists no artifacts for a commit that is not a merge", () => {
    const r = ask({ commit: commitText([BASE]) });
    expect(r.skip).toBe(false);
    expect(r.calls).toEqual([["git", "cat-file", "-p", "HEAD"]]);
  });

  it.each([
    ["tree", 1],
    ["cache", 2],
  ])("throws when the %s marker list cannot be read", (_, failAt) => {
    expect(() => ask({ gh: new Error("gh: HTTP 403"), failAt })).toThrow("HTTP 403");
  });

  it("throws on an answer that carries no artifact list", () => {
    const run = (command) => (command === "git" ? commitText() : JSON.stringify({ message: "Not Found" }));
    expect(() => skipDecision({ repository: "owner/repo", branch: "main", run })).toThrow("no `artifacts`");
  });

  it("throws for a commit that holds no cache key input", () => {
    expect(() => ask({ tree: "" })).toThrow("holds no");
  });
});

describe("ci.yml and the script agree", () => {
  const gate = WORKFLOW.slice(WORKFLOW.indexOf("\n  ci-required:\n"));
  const verdict = gate.indexOf("exit 1");

  // An upload and its lookup meet only through the artifact's name.
  it("uploads each marker under the name the script looks for", () => {
    const names = [...WORKFLOW.matchAll(/^\s*name: ((?:tested-tree|rust-cache)-.*)$/gm)].map((m) => m[1]);
    expect(names).toEqual([
      markerName("${{ needs.preflight.outputs.tree }}"),
      cacheMarkerName("${{ needs.preflight.outputs.cache }}"),
    ]);
  });

  // A marker left ahead of the gate's verdict would speak for a run that failed.
  it.each(["tested-tree", "rust-cache"])("leaves the %s marker only past the step that fails the gate", (marker) => {
    const steps = [...gate.matchAll(new RegExp(marker, "g"))].map((m) => m.index);
    expect(verdict).toBeGreaterThan(0);
    expect(steps.length).toBeGreaterThan(0);
    expect(Math.min(...steps)).toBeGreaterThan(verdict);
  });

  it("names the tree from the commit the script reads", () => {
    expect(WORKFLOW).toContain(`run: echo "tree=$(git rev-parse 'HEAD^{tree}')" >> "$GITHUB_OUTPUT"`);
    expect(WORKFLOW).toContain("tree: ${{ steps.tree.outputs.tree }}");
  });

  it("names the cache state as the script computes it", () => {
    expect(WORKFLOW).toContain(`run: echo "state=$(node scripts/tested-tree.mjs cache-state)" >> "$GITHUB_OUTPUT"`);
    expect(WORKFLOW).toContain("cache: ${{ steps.cache.outputs.state }}");
  });

  // The two steps of a marker run on one condition: a file written with nothing to upload it, or
  // an upload with no file, is no marker.
  const conditions = (word) =>
    [...gate.slice(verdict).matchAll(/\n {8}if: (>-\n(?: {10}.*\n)+|.*\n)/g)]
      .map((m) => m[1].replace(/^>-\n/, "").replace(/\s+/g, " ").trim())
      .filter((condition) => condition.includes(word));

  it("leaves the tree marker on a pull request's run that skipped no code job", () => {
    const expected = "github.event_name == 'pull_request' && needs.preflight.outputs.code == 'true'";
    expect(conditions("pull_request")).toEqual([expected, expected]);
  });

  // `success`, not "not failed": a Rust job a tested push skipped saved nothing.
  it("leaves the cache marker on a push whose Rust jobs both passed", () => {
    const expected =
      "github.event_name == 'push' && needs.preflight.outputs.cache != ''" +
      " && needs['rust-macos'].result == 'success' && needs['rust-windows'].result == 'success'";
    expect(conditions("push")).toEqual([expected, expected]);
  });

  it("carries no other condition past the gate's verdict", () => {
    expect(conditions("")).toHaveLength(4);
  });

  it.each(CACHE_KEY_INPUTS)("%s exists", (file) => {
    expect(() => readFileSync(join(ROOT, file))).not.toThrow();
  });

  // The cache the marker speaks for is the one these two jobs save, under the key these files
  // feed: a third job saving it, or a workspace elsewhere, is a state the marker does not name.
  it("the Rust jobs are the two that save the test cache, from src-tauri", () => {
    const jobs = WORKFLOW.slice(WORKFLOW.indexOf("\njobs:\n")).split(/^ {2}(?=[a-z0-9-]+:\n)/m);
    const saving = jobs.filter((job) => job.includes("swatinem/rust-cache@")).map((job) => job.split(":", 1)[0]);
    expect(saving).toEqual(["rust-macos", "rust-windows"]);
    expect([...WORKFLOW.matchAll(/^ {10}workspaces: (.*)$/gm)].map((m) => m[1])).toEqual(["src-tauri", "src-tauri"]);
  });
});

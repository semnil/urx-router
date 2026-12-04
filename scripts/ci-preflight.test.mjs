// ci.yml's `preflight` step, run as GitHub runs it, against a stubbed `gh` that answers from a
// fixture file list. What it decides is `code`: false skips the build, the WebKit tier and the
// Windows jobs with `ci-required` still green, so every way of reading a code change as
// documentation is a silent skip of the jobs that would have caught it.
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBlock } from "./workflow-block.test-util.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEXT = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8").replace(/\r\n/g, "\n");
const BLOCK = runBlock(TEXT, "A TRUNCATED list is the same hazard");

// Skipped where the tools are absent, and the skip is named rather than silent.
const has = (command) => !spawnSync(command, ["--version"], { encoding: "utf8" }).error;
const toolsAvailable = has("bash") && has("jq");

/** Run the block for a pull request whose file list is `files` (the REST shape: `filename`, and
 *  `previous_filename` on a rename). `declared` is the pull request's own `changed_files`. */
function preflight(files, declared = files.length) {
  const dir = mkdtempSync(join(tmpdir(), "urx-ci-preflight-"));
  mkdirSync(join(dir, "bin"));
  const q = JSON.stringify;
  writeFileSync(join(dir, "files.json"), JSON.stringify(files));
  writeFileSync(join(dir, "pull.json"), JSON.stringify({ changed_files: declared }));
  // `gh api <path> [--paginate] -q <filter>`: the filter is applied to the fixture the path names,
  // as gh applies it to the answer.
  writeFileSync(
    join(dir, "bin", "gh"),
    [
      "#!/bin/bash",
      'path=""; filter="."',
      'while [[ $# -gt 0 ]]; do case "$1" in -q) filter="$2"; shift 2 ;; api|--paginate) shift ;; *) path="$1"; shift ;; esac; done',
      `if [[ "$path" == */files ]]; then src=${q(join(dir, "files.json"))}; else src=${q(join(dir, "pull.json"))}; fi`,
      'jq -r "$filter" "$src"',
    ].join("\n"),
    { mode: 0o755 },
  );
  const out = join(dir, "outputs");
  writeFileSync(out, "");
  const path = join(dir, "block.sh");
  writeFileSync(path, BLOCK);
  const proc = spawnSync("bash", ["-e", path], {
    encoding: "utf8",
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_OUTPUT: out,
      REPO: "semnil/urx-router",
      PR: "1",
    },
  });
  if (proc.error) throw new Error(`could not run the block: ${proc.error.message}`);
  return { status: proc.status, stdout: proc.stdout, outputs: readFileSync(out, "utf8") };
}

describe.skipIf(!toolsAvailable)("ci.yml's preflight", () => {
  it("skips the code jobs for a change to documentation alone", () => {
    const r = preflight([{ filename: "docs/en/architecture.md" }, { filename: "README.md" }]);
    expect(r.status).toBe(0);
    expect(r.outputs).toBe("code=false\n");
  });

  it("runs them for a change to code", () => {
    expect(preflight([{ filename: "docs/en/architecture.md" }, { filename: "src/main.ts" }]).outputs).toBe(
      "code=true\n",
    );
  });

  // A rename is listed at its destination alone: moving a module into docs/ prints one
  // documentation path, and the file it left is what says code changed.
  it("runs them for code moved into the documentation", () => {
    const r = preflight([{ filename: "docs/old-main.md", previous_filename: "src-tauri/src/lib.rs" }]);
    expect(r.status).toBe(0);
    expect(r.outputs).toBe("code=true\n");
  });

  // The ceiling and the pull request's own count are counts of entries: a rename is one entry
  // whatever two names it carries, so adding the old name must not trip the count check.
  it("counts a renamed file once against the pull request's own count", () => {
    const r = preflight([{ filename: "docs/b.md", previous_filename: "docs/a.md" }], 1);
    expect(r.stdout).not.toContain("declares");
    expect(r.outputs).toBe("code=false\n");
  });
});

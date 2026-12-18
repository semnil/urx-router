// ci.yml's `preflight` step, run as GitHub runs it, against a stubbed `gh` that answers from a
// fixture file list. What it decides is `code`: false skips the build, the WebKit tier and the
// Windows jobs with `ci-required` still green, so every way of reading a code change as
// documentation is a silent skip of the jobs that would have caught it. On a push it is false as
// well when scripts/tested-tree.mjs answers that the push may skip them; the script is stubbed
// here, and its own answers are held by scripts/tested-tree.test.mjs.
//
// It decides `rust` as well, which skips the two Rust jobs alone. On a pull request it is the
// answer of scripts/rust-inputs.mjs, the real script unless a case stubs it, whose own answers are
// held by scripts/rust-inputs.test.mjs; on a push it is `code`. `browser`, which skips the WebKit
// and Windows E2E jobs, is decided the same way by scripts/browser-inputs.mjs, held by
// scripts/browser-inputs.test.mjs.
import { describe, expect, it, onTestFinished } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** A script standing in for one of the block's: it notes that it ran, with its arguments, then
 *  prints `answer` and exits `status`. */
const stub = (asked, { answer, status = 0 }) =>
  [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(asked)}, process.argv.slice(2).join(" "));`,
    `console.log(${JSON.stringify(answer)});`,
    `process.exit(${status});`,
  ].join("\n");

/** Run the block for a pull request whose file list is `files` (the REST shape: `filename`, and
 *  `previous_filename` on a rename). `declared` is the pull request's own `changed_files`.
 *  `push` runs it for a push with that file list instead, with a scripts/tested-tree.mjs that
 *  prints `push.answer` and exits `push.status`; `asked` is whether the block ran it. `rust`
 *  stands a scripts/rust-inputs.mjs in for the real one the same way, and `rustAsked` is whether
 *  the block ran it; without `rust` the real script answers. `browser` and `browserAsked` are the
 *  same for scripts/browser-inputs.mjs, and `browserArgs` is what the block passed it. */
function preflight(files, declared = files.length, push, rust, browser) {
  const dir = mkdtempSync(join(tmpdir(), "urx-ci-preflight-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "scripts"));
  const q = JSON.stringify;
  writeFileSync(join(dir, "files.json"), JSON.stringify(files));
  writeFileSync(join(dir, "pull.json"), JSON.stringify({ changed_files: declared }));
  writeFileSync(join(dir, "compare.json"), JSON.stringify({ files }));
  const asked = join(dir, "asked");
  const rustAsked = join(dir, "rust-asked");
  const browserAsked = join(dir, "browser-asked");
  for (const [name, given, noted] of [
    ["rust-inputs.mjs", rust, rustAsked],
    ["browser-inputs.mjs", browser, browserAsked],
  ]) {
    const path = join(dir, "scripts", name);
    if (given) writeFileSync(path, stub(noted, given));
    else copyFileSync(join(ROOT, "scripts", name), path);
  }
  writeFileSync(
    join(dir, "scripts", "tested-tree.mjs"),
    stub(asked, { answer: push?.answer ?? "", status: push?.status }),
  );
  // `gh api <path> [--paginate] -q <filter>`: the filter is applied to the fixture the path names,
  // as gh applies it to the answer.
  writeFileSync(
    join(dir, "bin", "gh"),
    [
      "#!/bin/bash",
      'path=""; filter="."',
      'while [[ $# -gt 0 ]]; do case "$1" in -q) filter="$2"; shift 2 ;; api|--paginate) shift ;; *) path="$1"; shift ;; esac; done',
      `if [[ "$path" == */files ]]; then src=${q(join(dir, "files.json"))}; elif [[ "$path" == */compare/* ]]; then src=${q(join(dir, "compare.json"))}; else src=${q(join(dir, "pull.json"))}; fi`,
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
      GITHUB_EVENT_NAME: push ? "push" : "pull_request",
      GITHUB_OUTPUT: out,
      REPO: "semnil/urx-router",
      PR: push ? "" : "1",
      BEFORE: "0".repeat(40),
      AFTER: "1".repeat(40),
    },
  });
  if (proc.error) throw new Error(`could not run the block: ${proc.error.message}`);
  return {
    status: proc.status,
    stdout: proc.stdout,
    outputs: readFileSync(out, "utf8"),
    asked: existsSync(asked),
    rustAsked: existsSync(rustAsked),
    browserAsked: existsSync(browserAsked),
    browserArgs: existsSync(browserAsked) ? readFileSync(browserAsked, "utf8") : null,
  };
}

describe.skipIf(!toolsAvailable)("ci.yml's preflight", () => {
  it("skips the code jobs for a change to documentation alone", () => {
    const r = preflight([{ filename: "docs/en/architecture.md" }, { filename: "README.md" }]);
    expect(r.status).toBe(0);
    expect(r.outputs).toBe("code=false\nrust=false\nbrowser=false\n");
  });

  it("runs them for a change to code", () => {
    expect(preflight([{ filename: "docs/en/architecture.md" }, { filename: "src/main.ts" }]).outputs).toBe(
      "code=true\nrust=false\nbrowser=true\n",
    );
  });

  // A rename is listed at its destination alone: moving a module into docs/ prints one
  // documentation path, and the file it left is what says code changed.
  it("runs them for code moved into the documentation", () => {
    const r = preflight([{ filename: "docs/old-main.md", previous_filename: "src-tauri/src/lib.rs" }]);
    expect(r.status).toBe(0);
    expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
  });

  // The ceiling and the pull request's own count are counts of entries: a rename is one entry
  // whatever two names it carries, so adding the old name must not trip the count check.
  it("counts a renamed file once against the pull request's own count", () => {
    const r = preflight([{ filename: "docs/b.md", previous_filename: "docs/a.md" }], 1);
    expect(r.stdout).not.toContain("declares");
    expect(r.outputs).toBe("code=false\nrust=false\nbrowser=false\n");
  });

  it("does not ask whether a pull request's run may skip them", () => {
    const r = preflight([{ filename: "src/main.ts" }], 1);
    expect(r.asked).toBe(false);
    expect(r.outputs).toBe("code=true\nrust=false\nbrowser=true\n");
  });

  describe("the Rust jobs on a pull request", () => {
    it("leaves them out for a change to code that is none of their inputs", () => {
      const r = preflight([{ filename: "src/main.ts" }, { filename: "e2e/inventory.spec.ts" }]);
      expect(r.status).toBe(0);
      expect(r.outputs).toBe("code=true\nrust=false\nbrowser=true\n");
      expect(r.stdout).toContain("none of these is an input of the Rust jobs");
    });

    it.each([
      ["the crate", [{ filename: "src-tauri/src/lib.rs" }]],
      ["the transport crate's submodule", [{ filename: "vendor/urx-device" }]],
      ["the fixture the crate compiles in", [{ filename: "src/core/package-records.fixture.json" }]],
      ["the job definition", [{ filename: ".github/workflows/ci.yml" }]],
      ["the lockfile", [{ filename: "pnpm-lock.yaml" }]],
      ["a file moved out of the crate", [{ filename: "src/moved.json", previous_filename: "src-tauri/moved.json" }]],
    ])("runs them for a change to %s", (_, files) => {
      const r = preflight([{ filename: "src/main.ts" }, ...files]);
      expect(r.status).toBe(0);
      expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
    });

    it("does not ask for a change to documentation alone", () => {
      const r = preflight([{ filename: "docs/en/architecture.md" }], undefined, undefined, { answer: "true" });
      expect(r.rustAsked).toBe(false);
      expect(r.outputs).toBe("code=false\nrust=false\nbrowser=false\n");
    });

    it("leaves them out when the script answers false", () => {
      const r = preflight([{ filename: "src/main.ts" }], undefined, undefined, { answer: "false" });
      expect(r.rustAsked).toBe(true);
      expect(r.outputs).toBe("code=true\nrust=false\nbrowser=true\n");
    });

    it.each([
      ["answers true", { answer: "true" }],
      ["prints nothing", { answer: "" }],
      ["prints something else", { answer: "FALSE" }],
      ["fails", { answer: "", status: 1 }],
      ["prints false and fails", { answer: "false", status: 1 }],
    ])("runs them when the script %s", (_, rust) => {
      const r = preflight([{ filename: "src/main.ts" }], undefined, undefined, rust);
      expect(r.status).toBe(0);
      expect(r.rustAsked).toBe(true);
      expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
    });

    // Every way of not reading the list in full runs everything, the Rust jobs with the rest.
    it.each([
      ["could not be read", [], 0],
      ["disagrees with the pull request's own count", [{ filename: "src/main.ts" }], 2],
    ])("runs them when the file list %s", (_, files, declared) => {
      const r = preflight(files, declared, undefined, { answer: "false" });
      expect(r.rustAsked).toBe(false);
      expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
    });

    it("runs them when the file list reached the endpoint's ceiling", () => {
      const files = Array.from({ length: 3000 }, (_, i) => ({ filename: `src/f${i}.ts` }));
      const r = preflight(files, undefined, undefined, { answer: "false" });
      expect(r.rustAsked).toBe(false);
      expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
    });
  });

  describe("the WebKit and Windows E2E jobs on a pull request", () => {
    it.each([
      ["a unit test", [{ filename: "src/core/plan.test.ts" }], "rust=false"],
      ["a scripts test", [{ filename: "scripts/check-merge-gates.test.mjs" }], "rust=false"],
      [
        "another workflow and its documentation",
        [{ filename: ".github/workflows/release.yml" }, { filename: "docs/en/architecture.md" }],
        "rust=false",
      ],
      ["the repository's configuration", [{ filename: ".github/dependabot.yml" }], "rust=false"],
    ])("leaves them out for a change to %s alone", (_, files, rust) => {
      const r = preflight(files);
      expect(r.status).toBe(0);
      expect(r.outputs).toBe(`code=true\n${rust}\nbrowser=false\n`);
      expect(r.stdout).toContain("none of these is an input of the WebKit and Windows E2E jobs");
    });

    it.each([
      ["this workflow", [{ filename: ".github/workflows/ci.yml" }], "rust=true"],
      ["an action it uses", [{ filename: ".github/actions/install-browsers/action.yml" }], "rust=false"],
      ["a spec", [{ filename: "e2e/inventory.spec.ts" }], "rust=false"],
      ["a test utility the specs import", [{ filename: "src/main.device.test-util.ts" }], "rust=false"],
      [
        "a module moved into a unit test",
        [{ filename: "src/core/plan.test.ts", previous_filename: "src/core/plan-old.ts" }],
        "rust=false",
      ],
    ])("runs them for a change to %s", (_, files, rust) => {
      const r = preflight(files);
      expect(r.status).toBe(0);
      expect(r.outputs).toBe(`code=true\n${rust}\nbrowser=true\n`);
    });

    it("asks with this workflow's own path", () => {
      const r = preflight([{ filename: "src/main.ts" }], undefined, undefined, undefined, { answer: "false" });
      expect(r.browserArgs).toBe(".github/workflows/ci.yml");
      expect(r.outputs).toBe("code=true\nrust=false\nbrowser=false\n");
    });

    it("does not ask for a change to documentation alone", () => {
      const r = preflight([{ filename: "docs/en/architecture.md" }], undefined, undefined, undefined, {
        answer: "true",
      });
      expect(r.browserAsked).toBe(false);
      expect(r.outputs).toBe("code=false\nrust=false\nbrowser=false\n");
    });

    it.each([
      ["answers true", { answer: "true" }],
      ["prints nothing", { answer: "" }],
      ["prints something else", { answer: "FALSE" }],
      ["fails", { answer: "", status: 1 }],
      ["prints false and fails", { answer: "false", status: 1 }],
    ])("runs them when the script %s", (_, browser) => {
      const r = preflight([{ filename: "src/main.ts" }], undefined, undefined, undefined, browser);
      expect(r.status).toBe(0);
      expect(r.browserAsked).toBe(true);
      expect(r.outputs).toBe("code=true\nrust=false\nbrowser=true\n");
    });

    it("runs them when the file list could not be read", () => {
      const r = preflight([], 0, undefined, undefined, { answer: "false" });
      expect(r.browserAsked).toBe(false);
      expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
    });
  });

  describe("on a push", () => {
    const CODE = [{ filename: "src/main.ts" }, { filename: "docs/b.md", previous_filename: "src/a.ts" }];

    it("skips the code jobs when the script answers true", () => {
      const r = preflight(CODE, undefined, { answer: "true" });
      expect(r.status).toBe(0);
      expect(r.asked).toBe(true);
      expect(r.outputs).toBe("code=false\nrust=false\nbrowser=false\n");
      expect(r.stdout).toContain("already passed on this tree");
    });

    it.each([
      ["answers false", { answer: "false" }],
      ["prints nothing", { answer: "" }],
      ["prints something else", { answer: "TRUE" }],
      ["fails", { answer: "", status: 1 }],
      ["prints true and fails", { answer: "true", status: 1 }],
    ])("runs them when the script %s", (_, push) => {
      const r = preflight(CODE, undefined, push);
      expect(r.status).toBe(0);
      expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
    });

    it("does not ask for a change to documentation alone", () => {
      const r = preflight([{ filename: "docs/en/architecture.md" }], undefined, { answer: "true" });
      expect(r.asked).toBe(false);
      expect(r.outputs).toBe("code=false\nrust=false\nbrowser=false\n");
    });

    // An unreadable list ends the block before the script is reached.
    it("does not ask when the file list could not be read", () => {
      const r = preflight([], undefined, { answer: "true" });
      expect(r.asked).toBe(false);
      expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
    });

    // A push runs the Rust jobs on every change to code, which is what saves main's test cache
    // and meets a new Rust toolchain on main; the Rust-input list is not asked.
    it("runs the Rust jobs for a change to code that is none of their inputs", () => {
      const r = preflight([{ filename: "src/main.ts" }], undefined, { answer: "false" }, { answer: "false" });
      expect(r.rustAsked).toBe(false);
      expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
    });

    // The WebKit and Windows E2E jobs take `code` on a push as well.
    it("runs the WebKit and Windows E2E jobs for a change to code that is none of their inputs", () => {
      const r = preflight([{ filename: "src/core/plan.test.ts" }], undefined, { answer: "false" }, undefined, {
        answer: "false",
      });
      expect(r.browserAsked).toBe(false);
      expect(r.outputs).toBe("code=true\nrust=true\nbrowser=true\n");
    });
  });
});

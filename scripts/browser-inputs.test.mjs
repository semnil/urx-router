// scripts/browser-inputs.mjs answers whether a pull request changes an input of the browser tiers
// beyond the ordinary one. `false` leaves ci.yml's `e2e-webkit` and `e2e-windows`, or race.yml's
// `race` and `race-webkit`, out with the merge gates still green, so every file the exclusion drops
// that one of those jobs loads is a change they would have answered for and were never asked about.
// What they load is read here out of the sources themselves, so a new import of a left-out file
// fails this test until the exclusion stops leaving it out.
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { runBlock } from "./workflow-block.test-util.mjs";
import { BROWSER_WORKFLOWS, isBrowserInput, isDocumentation, isUnitTest, touchesBrowser } from "./browser-inputs.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "browser-inputs.mjs");
const CI = ".github/workflows/ci.yml";
const RACE = ".github/workflows/race.yml";

const read = (path) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");

// Tracked files and new ones not yet added, as a pull request would list them once committed.
const LISTED = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: ROOT, encoding: "utf8" })
  .stdout.split("\0")
  .filter(Boolean);
const EXISTS = new Set(LISTED);

const has = (command) => !spawnSync(command, ["--version"], { encoding: "utf8" }).error;

// --- what the browser tiers load --------------------------------------------------------------

const CODE = /\.(?:ts|mts|cts|mjs|cjs|js)$/;

// Comments taken out, so a path a comment names is not read as one the file loads. Coarse: a `//`
// preceded by whitespace or by nothing ends the line, a `/* … */` goes whole.
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

/** The files a browser tier can load: the E2E tree, the two configs it runs under, and every file
 *  of the app and of scripts/ that the exclusion keeps. */
const LOADABLE = LISTED.filter(
  (path) =>
    CODE.test(path) &&
    (path.startsWith("e2e/") ||
      path === "playwright.config.ts" ||
      path === "vite.config.ts" ||
      ((path.startsWith("src/") || path.startsWith("scripts/")) && isBrowserInput(path, CI))),
);

/** The listed file a relative specifier names from `from`, or null when it names none. */
function resolveSpecifier(from, specifier) {
  const bare = specifier.replace(/[?#].*$/, "");
  const base = posix.normalize(posix.join(posix.dirname(from), bare));
  const candidates = [base];
  if (base.endsWith(".js")) candidates.push(base.replace(/\.js$/, ".ts"));
  for (const ext of [".ts", ".mts", ".mjs", ".js", ".json"]) candidates.push(base + ext);
  for (const index of ["index.ts", "index.mjs", "index.js"]) candidates.push(posix.join(base, index));
  return candidates.find((candidate) => EXISTS.has(candidate)) ?? null;
}

const SPECIFIERS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bnew\s+URL\(\s*["'`]([^"'`$]+)["'`]\s*,\s*import\.meta\.url/g,
];

/** Each relative module a loadable file imports, and each file it names by `new URL(…, import.meta.url)`. */
function imports() {
  const found = [];
  for (const file of LOADABLE) {
    const text = code(read(file));
    for (const pattern of SPECIFIERS) {
      for (const m of text.matchAll(pattern)) {
        if (!m[1].startsWith(".")) continue;
        found.push({ from: file, specifier: m[1], path: resolveSpecifier(file, m[1]) });
      }
    }
  }
  return found;
}

// A string a test harness file could read a left-out file by: a path into docs/ or into .github/
// other than its actions, a Markdown or unit-test file, or the bare directory name a `join` starts
// from.
const LEFT_OUT_LITERAL = /^(?:docs|\.github)$|(?:^|\/)docs\/|(?:^|\/)\.github\/(?!actions\/)|\.md$|\.test\.(?:ts|mjs)$/;

/** Each string literal in the E2E tree and its two configs that names a left-out location. Those
 *  files run in Node, where they can read the repository; the app's own sources run in the page,
 *  which reaches a file only by an import. */
function leftOutLiterals() {
  const found = [];
  for (const file of LOADABLE.filter((path) => !path.startsWith("src/") && !path.startsWith("scripts/"))) {
    for (const m of code(read(file)).matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
      if (LEFT_OUT_LITERAL.test(m[2])) found.push(`${file}: ${m[0]}`);
    }
  }
  return found;
}

describe("what the browser tiers load", () => {
  const found = imports();

  it("is read from the sources, which import the app and the shared test utilities", () => {
    // The scan is held to what it has to find: the specs import the app, a shared fixture and a
    // `*.test-util.ts`, the one kind of test file the exclusion keeps for that reason.
    expect(found.filter((i) => i.from.startsWith("e2e/") && i.path?.startsWith("src/")).length).toBeGreaterThan(10);
    expect(found.map((i) => i.path)).toContain("e2e/fixtures.ts");
    expect(found.some((i) => i.from.startsWith("e2e/") && /\.test-util\.ts$/.test(i.path ?? ""))).toBe(true);
  });

  it("imports no file the exclusion leaves out", () => {
    const leaks = found.filter((i) => i.path !== null && !isBrowserInput(i.path, CI));
    expect(leaks.map((i) => `${i.from} imports ${i.path}`)).toEqual([]);
  });

  it("names no left-out file in the E2E tree or its configs", () => {
    expect(leftOutLiterals()).toEqual([]);
  });
});

// --- the workflows that ask -------------------------------------------------------------------

const WORKFLOWS = LISTED.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path));

describe("the workflows that ask", () => {
  it("are the ones the script answers for", () => {
    const callers = WORKFLOWS.filter((path) => read(path).includes("scripts/browser-inputs.mjs"));
    expect(callers.sort()).toEqual([...BROWSER_WORKFLOWS].sort());
  });

  // The workflow that declares the job is an input of it; an answer asked for another workflow's
  // path leaves this one's own changes out.
  it.each(BROWSER_WORKFLOWS)("%s names itself", (workflow) => {
    const calls = [...read(workflow).matchAll(/\bnode\s+scripts\/browser-inputs\.mjs((?:\s+-z)?)\s+([^\s)<|;]+)/g)];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call[2]).toBe(workflow);
  });

  // A local reusable workflow or an action outside .github/actions/ would be a file the jobs run
  // that the exclusion drops.
  it.each(BROWSER_WORKFLOWS)("%s uses no local file but the actions", (workflow) => {
    const local = [...read(workflow).matchAll(/^\s*(?:-\s+)?uses:\s*["']?(\.\/[^\s"'#]+)/gm)].map((m) => m[1]);
    expect(local.length).toBeGreaterThan(0);
    expect(local.filter((path) => !path.startsWith("./.github/actions/"))).toEqual([]);
  });
});

// --- documentation, as ci.yml's preflight decides it --------------------------------------------

/** ci.yml's preflight `case` over `paths`, run by bash: each path's `code` as the block sets it. */
function preflightCase(paths) {
  const block = runBlock(read(CI), "A TRUNCATED list is the same hazard");
  const arms = block.match(/\n( *)case "\$\{file\}" in\n([\s\S]*?)\n\1esac\n/);
  if (!arms) throw new Error("no `case` over the changed files in ci.yml's preflight");
  const script = [
    "while IFS= read -r -d '' file; do",
    "  code=false",
    '  case "${file}" in',
    arms[2],
    "  esac",
    '  printf \'%s\\t%s\\n\' "${file}" "${code}"',
    "done",
  ].join("\n");
  const r = spawnSync("bash", ["-c", script], { input: paths.map((p) => `${p}\0`).join(""), encoding: "utf8" });
  if (r.status !== 0) throw new Error(`the case did not run: ${r.stderr}`);
  return new Map(
    r.stdout
      .trimEnd()
      .split("\n")
      .map((line) => line.split("\t")),
  );
}

describe.skipIf(!has("bash"))("documentation", () => {
  // `code` is what the browser answer is asked under: a file the script read as documentation and
  // the preflight as code would be one the browser jobs skip on a run that changed code.
  it("is what ci.yml's preflight reads as not code, over every file and the edges of its patterns", () => {
    const edges = [
      "docs",
      "docs/",
      "docs/a.ts",
      "src/docs/a.ts",
      "a.md",
      "a/b.md",
      "a.MD",
      "a.md.orig",
      "a.md/b.ts",
      ".md",
      ".claude/skills/urx-routing-planner/references/model-urx22.md",
      ".claude/skills/urx-routing-planner/references/model-x/y.md",
      ".claude/skills/urx-routing-planner/references/model-urx22.json",
      ".claude/skills/urx-routing-planner/references/plan-schema.md",
      ".claude/skills/urx-routing-planner/model-urx22.md",
    ];
    const paths = [...LISTED, ...edges];
    const decided = preflightCase(paths);
    const differ = paths.filter((path) => decided.get(path) !== String(!isDocumentation(path)));
    expect(differ).toEqual([]);
  });
});

// --- the answer -------------------------------------------------------------------------------

describe("the inputs of the browser jobs", () => {
  it.each([
    "src/main.ts",
    "src/core/control/params.ts",
    "src/core/control/processing-factory.test-util.ts",
    "src/main.device.test-util.ts",
    "e2e/inventory.spec.ts",
    "e2e/race/skip-ledger.json",
    "e2e/image/Dockerfile",
    "playwright.config.ts",
    "vite.config.ts",
    "index.html",
    "package.json",
    "pnpm-lock.yaml",
    "vendor/urx-lcd-sim",
    ".gitmodules",
    ".env.trace",
    "scripts/e2e-serve.mjs",
    "scripts/check-merge-gates.mjs",
    "scripts/workflow-block.test-util.mjs",
    ".github/actions/install-browsers/action.yml",
    ".github/actions/playwright-version/action.yml",
    ".claude/skills/urx-routing-planner/references/model-urx22.md",
    "src/a.test.tsx",
    "e2e/a.test.ts",
  ])("counts %s for either workflow", (path) => {
    expect(isBrowserInput(path, CI)).toBe(true);
    expect(isBrowserInput(path, RACE)).toBe(true);
  });

  it.each([
    "docs/en/architecture.md",
    "README.md",
    "AGENTS.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".github/dependabot.yml",
    ".github/codecov.yml",
    ".github/required-checks.json",
    ".github/CODEOWNERS",
    ".github/tests/issue-auto-assign.test.cjs",
    ".github/workflows/release.yml",
    ".github/workflows/docs.yml",
    "src/core/plan.test.ts",
    "src/core/control/params.audit.test.ts",
    "src/models/skill-export.test.ts",
    "scripts/check-merge-gates.test.mjs",
  ])("does not count %s", (path) => {
    expect(isBrowserInput(path, CI)).toBe(false);
    expect(isBrowserInput(path, RACE)).toBe(false);
  });

  it("counts the asking workflow and not the other one", () => {
    expect(isBrowserInput(CI, CI)).toBe(true);
    expect(isBrowserInput(RACE, CI)).toBe(false);
    expect(isBrowserInput(RACE, RACE)).toBe(true);
    expect(isBrowserInput(CI, RACE)).toBe(false);
  });

  it("reads a unit-test file by where it lives and how it ends", () => {
    expect(isUnitTest("src/a.test.ts")).toBe(true);
    expect(isUnitTest("scripts/a/b.test.mjs")).toBe(true);
    expect(isUnitTest("src/a.test-util.ts")).toBe(false);
    expect(isUnitTest("src/a.test.ts.orig")).toBe(false);
    expect(isUnitTest("e2e/a.test.ts")).toBe(false);
    expect(isUnitTest("scripts/a.test.ts")).toBe(false);
  });

  it("answers for a list by its inputs", () => {
    expect(touchesBrowser(["docs/en/architecture.md", "src/core/plan.test.ts"], CI)).toBe(false);
    expect(touchesBrowser(["docs/en/architecture.md", "src/core/plan.ts"], CI)).toBe(true);
    expect(touchesBrowser([".github/workflows/race.yml"], CI)).toBe(false);
    expect(touchesBrowser([".github/workflows/race.yml"], RACE)).toBe(true);
    expect(touchesBrowser(["", ""], CI)).toBe(null);
    expect(touchesBrowser(["src/main.ts"], ".github/workflows/docs.yml")).toBe(null);
    expect(touchesBrowser(["src/main.ts"], undefined)).toBe(null);
  });
});

describe("node scripts/browser-inputs.mjs", () => {
  const run = (args, input) => spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: "utf8" });

  it("prints true for a list with an input", () => {
    const r = run([CI], "docs/en/architecture.md\nsrc/main.ts\n");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("true\n");
  });

  it("prints false for a list with none", () => {
    const r = run([CI], "docs/en/architecture.md\r\nsrc/core/plan.test.ts\r\n.github/workflows/race.yml\r\n");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("false\n");
  });

  it("reads a NUL-terminated list with -z, taking each path as it is", () => {
    expect(run(["-z", RACE], "docs/a.md\0.github/workflows/race.yml\0").stdout).toBe("true\n");
    expect(run(["-z", RACE], "docs/a.md\0src/a.test.ts\0").stdout).toBe("false\n");
    // A name that ends in a newline is not Markdown, though its first line is.
    expect(run(["-z", RACE], "a.md\n\0").stdout).toBe("true\n");
  });

  it.each([
    ["a list with no path", [CI], "\n\n"],
    ["an empty NUL-terminated list", ["-z", RACE], ""],
    ["no workflow", [], "src/main.ts\n"],
    ["a workflow it does not answer for", [".github/workflows/docs.yml"], "docs/a.md\n"],
  ])("fails on %s, which its caller reads as running the jobs", (_, args, input) => {
    const r = run(args, input);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
  });
});

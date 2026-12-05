// Pins where release.yml lets the signing material go. The build jobs (`build-macos`,
// `build-windows`, one per platform) hold the updater
// signing key, the Developer ID certificate, the notarization credentials and a token that
// can write releases; this file holds that no third-party build code runs in that job, so
// none of it can read the keys or leave something behind for the step that holds them.
// Steps of one job share a workspace, an install and an environment; separate jobs start
// from separate VMs and share only what is handed over as an artifact or restored from a
// cache.
//
// The rules, each a property of the workflow text:
//   - the workflow-level `permissions` grant nothing beyond read, and only `create-release`,
//     the build jobs and `verify-draft` grant `contents: write` — `verify-draft` holds it only to
//     read the draft Release, which GitHub hides from a read-only token, and it names no
//     secret and runs no build code, so it joins the write-holders rather than being refused —
//     and a checkout in any of them leaves no token in the git configuration;
//   - no job but a build job names a secret, and in one only the tauri-action step that runs on
//     a release tag alone does; the Apple signing and notarization secrets (`secrets.MACOS_*`)
//     only build-macos's, since nothing else signs or notarizes for macOS;
//   - a build job names the `release` environment, which holds the signing material and admits
//     `v*` tags alone, on a release tag and `packaging-check` otherwise; its other tauri-action
//     step, the packaging check, runs off a tag and turns the updater artifacts off with
//     src-tauri/tauri.packaging-check.conf.json, since the Tauri CLI refuses to bundle them
//     without the updater key;
//   - each platform's compile job builds the binary — `tauri build --no-bundle` — and hands it
//     to the same platform's build job as an artifact that job downloads; on macOS the build
//     job restores the executable bit an artifact drops before the bundle copies the binary
//     into the .app;
//   - a build job runs no build: no `tauri build`, `cargo build` / `cargo test`, or package
//     manager `build` / `test` script, every install carries `--ignore-scripts`, nothing
//     restores a cache, and the checkout leaves no token in the git configuration;
//   - tauri-action's `tauriScript` is scripts/tauri-bundle.mjs, which turns the `build` it is
//     asked for into `bundle` and refuses anything else.
//
// Every workflow rule is also shown the arrangement it refuses, built by mutating the real
// workflow, beside the real workflow it is a mutation of: a rule that only ever sees good
// input can be one that never fires.

import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleArgs } from "./tauri-bundle.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const RELEASE = ".github/workflows/release.yml";
const SHIM = "scripts/tauri-bundle.mjs";
// LF line ends, whatever line ends the checkout wrote (`core.autocrlf` writes CRLF).
const read = (path) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");

// Each platform's compile job and the build job that packages its binary.
const PAIRS = [
  { compile: "compile-macos", build: "build-macos", app: true },
  { compile: "compile-windows", build: "build-windows", app: false },
];
const BUILD_JOBS = new Set(PAIRS.map((p) => p.build));
// The one job that signs and notarizes for macOS, and the secrets only it may name.
const APPLE_SIGNER = "build-macos";
const APPLE_SECRET = /\bsecrets\.MACOS_/;
const WRITERS = new Set(["create-release", ...BUILD_JOBS, "verify-draft"]);
// A build job takes the signing material from the `release` environment on a release tag alone.
const ON_TAG = "needs.check-tag.outputs.validTag == 'true'";
const OFF_TAG = "needs.check-tag.outputs.validTag != 'true'";
const ENVIRONMENT = `\${{ ${ON_TAG} && 'release' || 'packaging-check' }}`;
const PACKAGING_CONFIG = "src-tauri/tauri.packaging-check.conf.json";

// --- reading the workflow ----------------------------------------------------------------

const indentOf = (line) => line.search(/\S/);
const value = (line) =>
  line
    .slice(line.indexOf(":") + 1)
    .replace(/\s+#.*$/, "")
    .trim();

// The lines a key at `indent` owns: those after it indented further, up to the first that is not.
function owned(lines, at) {
  const indent = indentOf(lines[at]);
  const out = [];
  for (const line of lines.slice(at + 1)) {
    if (indentOf(line) <= indent) break;
    out.push(line);
  }
  return out;
}

// `key:` at exactly `indent`, as the lines it owns, or null when absent.
function section(lines, key, indent) {
  const at = lines.findIndex((l) => indentOf(l) === indent && l.trim().startsWith(`${key}:`));
  return at < 0 ? null : { line: lines[at], body: owned(lines, at) };
}

function parse(text) {
  // Comment-only and blank lines carry nothing either question reads.
  const lines = text.split("\n").filter((l) => l.trim() !== "" && !/^\s*#/.test(l));
  const jobsAt = lines.findIndex((l) => l === "jobs:");
  const jobs = new Map();
  let name = null;
  for (const line of lines.slice(jobsAt + 1)) {
    const header = /^ {2}([\w-]+):\s*$/.exec(line);
    if (header) jobs.set((name = header[1]), []);
    else if (name) jobs.get(name).push(line);
  }
  return { top: lines.slice(0, jobsAt), jobs };
}

// Each step of a job, with its first line's `- ` turned into indentation so every key of the
// step sits at one column.
function steps(jobLines) {
  const stepsAt = jobLines.findIndex((l) => /^ {4}steps:\s*$/.test(l));
  if (stepsAt < 0) return [];
  const out = [];
  for (const line of owned(jobLines, stepsAt)) {
    if (/^ {6}- /.test(line)) out.push([line.replace(/^( {6})- /, "$1  ")]);
    else out.at(-1)?.push(line);
  }
  return out.map((lines) => {
    const uses = section(lines, "uses", 8);
    const run = section(lines, "run", 8);
    const withs = section(lines, "with", 8);
    const input = (key) => {
      const hit = withs && section(withs.body, key, 10);
      return hit ? value(hit.line) : null;
    };
    const runText = run ? [value(run.line), ...run.body.map((l) => l.trim())].join("\n").replace(/^[|>]\n/, "") : null;
    const cond = section(lines, "if", 8);
    return {
      uses: uses ? value(uses.line) : null,
      run: runText,
      cond: cond ? value(cond.line) : null,
      secrets: namesSecret(lines),
      input,
    };
  });
}

const namesSecret = (lines) => lines.some((l) => /\bsecrets\./.test(l) || /^\s*secrets:\s*inherit\b/.test(l));
// A `permissions` block grants contents: write through its own line (`write-all`) or a scope under it.
const grantsWrite = (permissions) =>
  !!permissions &&
  (value(permissions.line) === "write-all" || permissions.body.some((l) => /^\s*contents:\s*write\b/.test(l)));
const needsOf = (jobLines) => {
  const needs = section(jobLines, "needs", 4);
  return needs
    ? value(needs.line)
        .replace(/[[\]]/g, "")
        .split(",")
        .map((s) => s.trim())
    : [];
};

// A step that runs build code: a compile, a frontend build or a test run.
const BUILDS = /\btauri\s+build\b|\bcargo\s+(?:build|test|run)\b|\b(?:pnpm|npm|yarn)\s+(?:run\s+)?(?:build|test)\b/;
const INSTALLS = /\b(?:pnpm|npm|yarn)\s+(?:install|ci|i)\b/;
const CACHES = /^(?:actions\/cache|swatinem\/rust-cache)@/;

/** Every way `text` (release.yml) lets third-party build code reach the signing material. */
function exposures(text) {
  const found = [];
  const { top, jobs } = parse(text);

  if (namesSecret(section(top, "env", 0)?.body ?? [])) found.push("the workflow env names a secret");
  const topPermissions = section(top, "permissions", 0);
  if (!topPermissions) found.push("the workflow declares no top-level permissions");
  else if (value(topPermissions.line) === "write-all") found.push("the workflow grants write-all to every job");
  for (const line of topPermissions?.body ?? []) {
    if (value(line) === "write") found.push(`the workflow grants ${line.trim()} to every job`);
  }
  for (const [job, lines] of jobs) {
    const writes = grantsWrite(section(lines, "permissions", 4));
    if (writes && !WRITERS.has(job)) found.push(`job ${job} grants contents: write`);
    // Nothing in this workflow pushes, so a token that can write has no use in the git configuration.
    const checkouts = steps(lines).filter((s) => s.uses?.startsWith("actions/checkout@"));
    if (writes && checkouts.some((s) => s.input("persist-credentials") !== "false")) {
      found.push(`job ${job}'s checkout leaves a token that can write in the git configuration`);
    }
    if (!BUILD_JOBS.has(job) && namesSecret(lines)) found.push(`job ${job} names a secret`);
    if (job !== APPLE_SIGNER && lines.some((l) => APPLE_SECRET.test(l))) found.push(`job ${job} names an Apple secret`);
  }
  for (const pair of PAIRS) found.push(...pairExposures(jobs, pair));
  return found;
}

/** What one platform's compile and build jobs let through, each finding naming its job. */
function pairExposures(jobs, { compile: compileName, build: buildName, app }) {
  const found = [];
  const compile = jobs.get(compileName);
  const build = jobs.get(buildName);
  if (!compile) found.push(`no ${compileName} job`);
  if (!build) return [...found, `no ${buildName} job`];
  if (namesSecret(section(build, "env", 4)?.body ?? [])) found.push(`the ${buildName} job's env names a secret`);

  const compileSteps = compile ? steps(compile) : [];
  if (compile && !compileSteps.some((s) => /\btauri\s+build\b/.test(s.run ?? "") && /--no-bundle\b/.test(s.run))) {
    found.push(`${compileName} does not build the binary with tauri build --no-bundle`);
  }
  const handed = compileSteps.find((s) => s.uses?.startsWith("actions/upload-artifact@"))?.input("name");
  if (compile && !handed) found.push(`${compileName} uploads no artifact`);

  if (!needsOf(build).includes(compileName)) found.push(`${buildName} does not need ${compileName}`);
  const all = steps(build);
  if (handed && !all.some((s) => s.uses?.startsWith("actions/download-artifact@") && s.input("name") === handed)) {
    found.push(`${buildName} does not download ${handed}`);
  }

  const checkout = all.find((s) => s.uses?.startsWith("actions/checkout@"));
  if (checkout?.input("persist-credentials") !== "false") {
    found.push(`the ${buildName} job's checkout leaves the token in the git configuration`);
  }
  if (value(section(build, "environment", 4)?.line ?? ":") !== ENVIRONMENT) {
    found.push(`${buildName} does not name the release environment on a release tag alone`);
  }
  const isBundle = (s) => s.uses?.startsWith("tauri-apps/tauri-action@");
  const bundleAt = all.findIndex(isBundle);
  // The release's step, the only one that may name a secret, and the packaging check's.
  const releaseAt = all.findIndex((s) => isBundle(s) && s.cond === ON_TAG);
  const packageAt = all.findIndex((s) => isBundle(s) && s.cond === OFF_TAG);
  for (const [i, step] of all.entries()) {
    const label = `${buildName} step ${i + 1} (${step.uses ?? step.run})`;
    if (step.secrets && i !== releaseAt) found.push(`${label} holds a secret`);
    if (BUILDS.test(step.run ?? "")) found.push(`${label} runs a build`);
    if (INSTALLS.test(step.run ?? "") && !/--ignore-scripts\b/.test(step.run)) {
      found.push(`${label} installs with install scripts on`);
    }
    if (CACHES.test(step.uses ?? "") || (step.uses?.startsWith("actions/setup-node@") && step.input("cache"))) {
      found.push(`${label} restores a cache`);
    }
  }
  if (bundleAt < 0) return [...found, `no tauri-action step in ${buildName}`];
  for (const [i, step] of all.entries()) {
    if (isBundle(step) && step.input("tauriScript") !== `node ${SHIM}`) {
      found.push(`${buildName} step ${i + 1}, a tauri-action, does not run the Tauri CLI through ${SHIM}`);
    }
    if (isBundle(step) && i !== releaseAt && i !== packageAt) {
      found.push(`${buildName} step ${i + 1}, a tauri-action, runs on neither a release tag alone nor off one`);
    }
  }
  if (releaseAt < 0) found.push(`${buildName} has no tauri-action step that runs on a release tag alone`);
  if (packageAt < 0) found.push(`${buildName} has no tauri-action step for the packaging check`);
  else if (!(all[packageAt].input("args") ?? "").split(/\s+/).join(" ").includes(`--config ${PACKAGING_CONFIG}`)) {
    found.push(`${buildName}'s packaging check does not turn the updater artifacts off with ${PACKAGING_CONFIG}`);
  }
  // An artifact's files arrive with mode 644, so the macOS binary needs its executable bit
  // back before the bundle copies it into the .app.
  if (app) {
    const downloadAt = all.findIndex(
      (s) => s.uses?.startsWith("actions/download-artifact@") && s.input("name") === handed,
    );
    const chmodAt = all.findIndex((s) => /\bchmod \+x\b.*urx-router/.test(s.run ?? ""));
    if (chmodAt < 0 || chmodAt < downloadAt || chmodAt > bundleAt) {
      found.push(`${buildName} does not restore the binary's executable bit between the download and the bundle`);
    }
  }
  return found;
}

// --- cases -------------------------------------------------------------------------------

const WORKFLOW = read(RELEASE);

// A mutation that does not change the text would pass every case below vacuously.
function mutate(text, from, to) {
  const out = text.replace(from, to);
  expect(out, `mutation did not apply: ${from}`).not.toBe(text);
  return out;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// One job's lines in the raw text, from its header to the next job's.
const jobText = (text, name) => new RegExp(`^ {2}${name}:\\n[\\s\\S]*?(?=^ {2}[\\w-]+:\\n)`, "m").exec(text)[0];
const inJob = (name, from, to) => (text) => {
  const job = jobText(text, name);
  return text.replace(job, mutate(job, from, to));
};

describe("release.yml keeps third-party build code away from the signing material", () => {
  it("holds on the workflow as it stands", () => {
    expect(exposures(WORKFLOW)).toEqual([]);
  });

  it("refuses contents: write beyond create-release, the build jobs and verify-draft", () => {
    const wide = mutate(WORKFLOW, /^permissions:\n {2}contents: read$/m, "permissions:\n  contents: write");
    expect(exposures(wide)).toContain("the workflow grants contents: write to every job");
    const all = mutate(WORKFLOW, /^permissions:\n {2}contents: read$/m, "permissions: write-all");
    expect(exposures(all)).toContain("the workflow grants write-all to every job");
    for (const { compile } of PAIRS) {
      const text = inJob(compile, /^( {4}permissions:\n {6}contents: )read$/m, "$1write")(WORKFLOW);
      expect(exposures(text)).toContain(`job ${compile} grants contents: write`);
    }
    const gate = mutate(WORKFLOW, /^ {2}release-gate:\n/m, "  release-gate:\n    permissions: write-all\n");
    expect(exposures(gate)).toContain("job release-gate grants contents: write");
  });

  it.each([...WRITERS].map((job) => [job]))("refuses a %s checkout that persists a token that can write", (job) => {
    const text = inJob(job, /\n\s*persist-credentials: false/, "")(WORKFLOW);
    expect(exposures(text)).toContain(`job ${job}'s checkout leaves a token that can write in the git configuration`);
  });

  it("refuses a secret anywhere but a build job's tauri-action step", () => {
    const licenses = mutate(
      WORKFLOW,
      /^( {4})uses: \.\/\.github\/workflows\/licenses\.yml\n/m,
      "$1uses: ./.github/workflows/licenses.yml\n$1secrets: inherit\n",
    );
    expect(exposures(licenses)).toContain("job licenses names a secret");
    for (const { compile, build } of PAIRS) {
      const compiled = inJob(
        compile,
        /^( {6})- run: pnpm tauri build --no-bundle(.*)\n/m,
        "$1- run: pnpm tauri build --no-bundle$2\n$1  env:\n$1    TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}\n",
      )(WORKFLOW);
      expect(exposures(compiled)).toContain(`job ${compile} names a secret`);
      const install = inJob(
        build,
        /^( {6})- run: pnpm install (.*)\n/m,
        "$1- run: pnpm install $2\n$1  env:\n$1    APPLE_PASSWORD: ${{ secrets.MACOS_NOTARIZATION_PASSWORD }}\n",
      )(WORKFLOW);
      expect(exposures(install).some((f) => f.startsWith(`${build} step`) && / holds a secret$/.test(f))).toBe(true);
      const jobEnv = inJob(
        build,
        /^( {4})steps:\n/m,
        "$1env:\n$1  APPLE_PASSWORD: ${{ secrets.MACOS_NOTARIZATION_PASSWORD }}\n$1steps:\n",
      )(WORKFLOW);
      expect(exposures(jobEnv)).toContain(`the ${build} job's env names a secret`);
    }
  });

  it("refuses the Apple signing material anywhere but build-macos", () => {
    const windows = inJob(
      "build-windows",
      /^( {10})TAURI_SIGNING_PRIVATE_KEY_PASSWORD: (.*)\n/m,
      "$1TAURI_SIGNING_PRIVATE_KEY_PASSWORD: $2\n$1APPLE_PASSWORD: ${{ secrets.MACOS_NOTARIZATION_PASSWORD }}\n",
    )(WORKFLOW);
    expect(exposures(windows)).toContain("job build-windows names an Apple secret");
    expect(jobText(WORKFLOW, "build-macos")).toMatch(/secrets\.MACOS_NOTARIZATION_PASSWORD/);
  });

  it.each(PAIRS.map((p) => [p.build]))("refuses %s compiling, building or testing", (build) => {
    for (const command of ["pnpm build", "pnpm tauri build", "cargo build --release", "pnpm test"]) {
      const text = inJob(build, /^( {6})- id: tauri\n/m, `$1- run: ${command}\n$1- id: tauri\n`)(WORKFLOW);
      expect(
        exposures(text).some((f) => f.startsWith(`${build} step`) && f.endsWith(`(${command}) runs a build`)),
      ).toBe(true);
    }
  });

  it.each(PAIRS.map((p) => [p.build]))("refuses install scripts and caches in %s", (build) => {
    const scripts = inJob(build, /(- run: pnpm install --frozen-lockfile) --ignore-scripts/, "$1")(WORKFLOW);
    expect(exposures(scripts).some((f) => f.startsWith(build) && f.endsWith("installs with install scripts on"))).toBe(
      true,
    );
    const pnpmCache = inJob(build, /^( {10}node-version: 24\n)/m, "$1          cache: pnpm\n")(WORKFLOW);
    expect(exposures(pnpmCache).some((f) => /\(actions\/setup-node@.*\) restores a cache$/.test(f))).toBe(true);
    const rustCache = inJob(
      build,
      /^( {6})- id: tauri\n/m,
      "$1- uses: swatinem/rust-cache@6323deb102c322ba6fcbdcafc7e3dddab59af2b6 # v2.9.2\n$1- id: tauri\n",
    )(WORKFLOW);
    expect(exposures(rustCache).some((f) => /\(swatinem\/rust-cache@.*\) restores a cache$/.test(f))).toBe(true);
  });

  it.each(PAIRS.map((p) => [p.build]))("refuses a %s checkout that persists the token", (build) => {
    const text = inJob(build, /\n\s*persist-credentials: false/, "")(WORKFLOW);
    expect(exposures(text)).toContain(`the ${build} job's checkout leaves the token in the git configuration`);
  });

  it.each(PAIRS.map((p) => [p.build]))(
    "refuses a tauri-action in %s not started through the bundle script",
    (build) => {
      const notThrough = (text) =>
        exposures(text).some(
          (f) => f.startsWith(`${build} step`) && f.endsWith(`does not run the Tauri CLI through ${SHIM}`),
        );
      // The release's step comes first, the packaging check's second.
      expect(notThrough(inJob(build, /^ {10}tauriScript: .*\n/m, "")(WORKFLOW))).toBe(true);
      const second = (text) => {
        const job = jobText(text, build);
        const at = job.lastIndexOf("          tauriScript: ");
        expect(at, "no second tauriScript").toBeGreaterThan(job.indexOf("          tauriScript: "));
        const end = job.indexOf("\n", at) + 1;
        return text.replace(job, job.slice(0, at) + job.slice(end));
      };
      expect(notThrough(second(WORKFLOW))).toBe(true);
    },
  );

  it.each(PAIRS.map((p) => [p.build]))(
    "refuses %s taking the signing material anywhere but the release environment on a tag",
    (build) => {
      const missing = `${build} does not name the release environment on a release tag alone`;
      expect(exposures(inJob(build, /^ {4}environment: .*\n/m, "")(WORKFLOW))).toContain(missing);
      expect(exposures(inJob(build, /^( {4}environment: ).*$/m, "$1release")(WORKFLOW))).toContain(missing);
      // The release's step run off a tag as well: it holds the secrets and is gated on nothing.
      const ungated = exposures(inJob(build, new RegExp(`^ {8}if: ${escape(ON_TAG)}\\n`, "m"), "")(WORKFLOW));
      expect(ungated).toContain(`${build} has no tauri-action step that runs on a release tag alone`);
      expect(ungated.some((f) => f.startsWith(`${build} step`) && f.endsWith(" holds a secret"))).toBe(true);
      // The packaging check handed a secret.
      const handed = inJob(
        build,
        /^( {6}- id: package\n)/m,
        "$1        env:\n          TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}\n",
      )(WORKFLOW);
      expect(exposures(handed).some((f) => f.startsWith(`${build} step`) && f.endsWith(" holds a secret"))).toBe(true);
    },
  );

  it.each(PAIRS.map((p) => [p.build]))("refuses a %s packaging check that keeps the updater artifacts on", (build) => {
    const text = inJob(build, new RegExp(` ?--config ${escape(PACKAGING_CONFIG)}`), "")(WORKFLOW);
    expect(exposures(text)).toContain(
      `${build}'s packaging check does not turn the updater artifacts off with ${PACKAGING_CONFIG}`,
    );
    const gone = inJob(build, new RegExp(`^ {8}if: ${escape(OFF_TAG)}\\n`, "m"), "")(WORKFLOW);
    expect(exposures(gone)).toContain(`${build} has no tauri-action step for the packaging check`);
  });

  // What the packaging check's merge patch says. The Tauri CLI refuses to bundle with the
  // updater artifacts on and no updater key, which is what a run off a tag holds.
  it("turns the updater artifacts off in the packaging check's merge patch", () => {
    expect(JSON.parse(read(PACKAGING_CONFIG))).toEqual({ bundle: { createUpdaterArtifacts: false } });
  });

  it.each(PAIRS.map((p) => [p.compile, p.build]))(
    "refuses a binary that %s does not build or %s does not take",
    (compile, build) => {
      const noCompile = inJob(compile, /pnpm tauri build --no-bundle/, "pnpm tauri build")(WORKFLOW);
      expect(exposures(noCompile)).toContain(`${compile} does not build the binary with tauri build --no-bundle`);
      const notNeeded = inJob(build, new RegExp(`, ${compile}([,\\]])`), "$1")(WORKFLOW);
      expect(exposures(notNeeded)).toContain(`${build} does not need ${compile}`);
      const handed = /name: (app-binary-\S+)/.exec(jobText(WORKFLOW, compile))[1];
      const otherName = inJob(build, /name: app-binary-/, "name: other-binary-")(WORKFLOW);
      expect(exposures(otherName)).toContain(`${build} does not download ${handed}`);
    },
  );

  it("refuses a macOS build that does not restore the binary's executable bit", () => {
    const noChmod = inJob("build-macos", /^ {6}- run: chmod \+x .*\n/m, "")(WORKFLOW);
    expect(exposures(noChmod)).toContain(
      "build-macos does not restore the binary's executable bit between the download and the bundle",
    );
  });
});

describe("scripts/tauri-bundle.mjs", () => {
  it("turns tauri-action's build into bundle and passes the rest through", () => {
    expect(bundleArgs(["build", "--target", "aarch64-apple-darwin"])).toEqual([
      "bundle",
      "--target",
      "aarch64-apple-darwin",
    ]);
    expect(bundleArgs(["build"])).toEqual(["bundle"]);
  });

  it("refuses anything but build", () => {
    for (const argv of [[], ["dev"], ["bundle"], ["android", "build"]]) {
      expect(() => bundleArgs(argv)).toThrow(/expected tauri-action to ask for "build"/);
    }
  });

  // The program end to end, against the CLI this checkout installed: `build --help` reaches
  // the real `tauri bundle --help`, and a refused command exits before starting the CLI.
  it("starts the installed CLI's bundle command", () => {
    const run = spawnSync(process.execPath, [join(ROOT, SHIM), "build", "--help"], { cwd: ROOT, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/Generate bundles and installers for your app \(already built by `tauri build`\)/);
    const refused = spawnSync(process.execPath, [join(ROOT, SHIM), "dev"], { cwd: ROOT, encoding: "utf8" });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toMatch(/expected tauri-action to ask for "build"/);
  });
});

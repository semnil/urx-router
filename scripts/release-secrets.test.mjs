// Pins where release.yml lets the signing material and the release go. The build jobs
// (`build-macos`, `build-windows`, one per platform) hold the updater signing key, the
// Developer ID certificate and the notarization credentials; this file holds that no
// third-party build code runs in that job, so none of it can read the keys or leave
// something behind for the step that holds them. `create-release` holds the token that
// writes the release; this file holds that it runs only once both build jobs succeeded, so
// the draft never holds one platform and not the other.
// Steps of one job share a workspace, an install and an environment; separate jobs start
// from separate VMs and share only what is handed over as an artifact or restored from a
// cache.
//
// The rules, each a property of the workflow text:
//   - the workflow-level `permissions` grant nothing beyond read, and only `create-release` and
//     `verify-draft` grant `contents: write` — `verify-draft` holds it only to read the draft
//     Release, which GitHub hides from a read-only token, and it names no secret and runs no
//     build code, so it joins the write-holders rather than being refused — and a checkout in
//     either leaves no token in the git configuration;
//   - `create-release` needs both build jobs and its condition carries no status check
//     function, so a build that failed, was cancelled or never got a runner takes it out; it
//     downloads each build job's bundles and runs no install, no build and no tauri-action;
//   - no job but a build job names a secret, and in one only the tauri-action step does; the
//     Apple signing and notarization secrets (`secrets.MACOS_*`) only build-macos's, since
//     nothing else signs or notarizes for macOS;
//   - a build job runs on a release tag alone and names the `release` environment, which holds
//     the signing material and admits `v*` tags alone;
//   - each platform's package job is the packaging check: it runs off a tag, names no
//     environment, grants no write (an action reaches its job's token through `github.token`
//     whether or not a step hands it over), takes the compile job's binary, and starts
//     tauri-action through the bundle script with src-tauri/tauri.packaging-check.conf.json,
//     which turns the updater artifacts off, since the Tauri CLI refuses to bundle them without
//     the updater key;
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
  { compile: "compile-macos", build: "build-macos", pack: "package-macos", app: true },
  { compile: "compile-windows", build: "build-windows", pack: "package-windows", app: false },
];
const BUILD_JOBS = new Set(PAIRS.map((p) => p.build));
// The one job that signs and notarizes for macOS, and the secrets only it may name.
const APPLE_SIGNER = "build-macos";
const APPLE_SECRET = /\bsecrets\.MACOS_/;
// The one job that creates the draft Release and attaches the bundles to it.
const ASSEMBLER = "create-release";
const WRITERS = new Set([ASSEMBLER, "verify-draft"]);
// A condition that lets a job run after a `needs` job that did not succeed.
const STATUS_FUNCTION = /\b(?:always|cancelled|failure|success)\s*\(/;
// A build job runs on a release tag alone and takes the signing material from `release`; a
// package job runs off a tag.
const ON_TAG = "needs.check-tag.outputs.validTag == 'true'";
const OFF_TAG = "needs.check-tag.outputs.validTag != 'true'";
const ENVIRONMENT = "release";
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
  for (const pair of PAIRS) found.push(...pairExposures(jobs, pair), ...packageExposures(jobs, pair));
  found.push(...assemblyExposures(jobs));
  return found;
}

/** What lets the draft be created holding less than both platforms, or lets build code run
 *  beside the token that writes it. */
function assemblyExposures(jobs) {
  const create = jobs.get(ASSEMBLER);
  if (!create) return [`no ${ASSEMBLER} job`];
  const found = [];
  const cond = value(section(create, "if", 4)?.line ?? ":");
  if (STATUS_FUNCTION.test(cond)) {
    found.push(
      `${ASSEMBLER}'s condition carries a status check function, so it runs after a build that did not succeed`,
    );
  }
  if (!cond.includes(ON_TAG)) found.push(`${ASSEMBLER} does not run on a release tag alone`);
  const all = steps(create);
  for (const { build } of PAIRS) {
    if (!needsOf(create).includes(build)) found.push(`${ASSEMBLER} does not need ${build}`);
    const handed = steps(jobs.get(build) ?? [])
      .find((s) => s.uses?.startsWith("actions/upload-artifact@"))
      ?.input("name");
    if (!handed) found.push(`${build} hands ${ASSEMBLER} no bundles`);
    else if (!all.some((s) => s.uses?.startsWith("actions/download-artifact@") && s.input("name") === handed)) {
      found.push(`${ASSEMBLER} does not download ${handed}`);
    }
  }
  for (const [i, step] of all.entries()) {
    if (BUILDS.test(step.run ?? "") || INSTALLS.test(step.run ?? "") || isBundle(step)) {
      found.push(`${ASSEMBLER} step ${i + 1} (${step.uses ?? step.run}) runs build code`);
    }
  }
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
  if (value(section(build, "if", 4)?.line ?? ":") !== ON_TAG) {
    found.push(`${buildName} does not run on a release tag alone`);
  }
  if (value(section(build, "environment", 4)?.line ?? ":") !== ENVIRONMENT) {
    found.push(`${buildName} does not take the signing material from the release environment`);
  }
  const bundleAt = all.findIndex(isBundle);
  for (const [i, step] of all.entries()) {
    const label = `${buildName} step ${i + 1} (${step.uses ?? step.run})`;
    if (step.secrets && i !== bundleAt) found.push(`${label} holds a secret`);
    if (BUILDS.test(step.run ?? "")) found.push(`${label} runs a build`);
    if (INSTALLS.test(step.run ?? "") && !/--ignore-scripts\b/.test(step.run)) {
      found.push(`${label} installs with install scripts on`);
    }
    if (CACHES.test(step.uses ?? "") || (step.uses?.startsWith("actions/setup-node@") && step.input("cache"))) {
      found.push(`${label} restores a cache`);
    }
  }
  if (bundleAt < 0) return [...found, `no tauri-action step in ${buildName}`];
  if (all[bundleAt].input("tauriScript") !== `node ${SHIM}`) {
    found.push(`the ${buildName} tauri-action step does not run the Tauri CLI through ${SHIM}`);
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

const isBundle = (s) => s.uses?.startsWith("tauri-apps/tauri-action@");

/** What one platform's package job, the packaging check, lets through. */
function packageExposures(jobs, { compile: compileName, pack: packName }) {
  const pack = jobs.get(packName);
  if (!pack) return [`no ${packName} job`];
  const found = [];
  if (value(section(pack, "if", 4)?.line ?? ":") !== OFF_TAG) found.push(`${packName} does not run off a tag alone`);
  if (section(pack, "environment", 4)) found.push(`${packName} names an environment`);
  if (!needsOf(pack).includes(compileName)) found.push(`${packName} does not need ${compileName}`);
  const handed = steps(jobs.get(compileName) ?? [])
    .find((s) => s.uses?.startsWith("actions/upload-artifact@"))
    ?.input("name");
  const all = steps(pack);
  if (handed && !all.some((s) => s.uses?.startsWith("actions/download-artifact@") && s.input("name") === handed)) {
    found.push(`${packName} does not download ${handed}`);
  }
  const bundles = all.filter(isBundle);
  if (bundles.length === 0) return [...found, `no tauri-action step in ${packName}`];
  for (const step of bundles) {
    if (step.input("tauriScript") !== `node ${SHIM}`) {
      found.push(`the ${packName} tauri-action step does not run the Tauri CLI through ${SHIM}`);
    }
    if (!(step.input("args") ?? "").split(/\s+/).join(" ").includes(`--config ${PACKAGING_CONFIG}`)) {
      found.push(`${packName} does not turn the updater artifacts off with ${PACKAGING_CONFIG}`);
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

  it("refuses contents: write beyond create-release and verify-draft", () => {
    const wide = mutate(WORKFLOW, /^permissions:\n {2}contents: read$/m, "permissions:\n  contents: write");
    expect(exposures(wide)).toContain("the workflow grants contents: write to every job");
    const all = mutate(WORKFLOW, /^permissions:\n {2}contents: read$/m, "permissions: write-all");
    expect(exposures(all)).toContain("the workflow grants write-all to every job");
    for (const job of PAIRS.flatMap((p) => [p.compile, p.build])) {
      const text = inJob(job, /^( {4}permissions:\n {6}contents: )read$/m, "$1write")(WORKFLOW);
      expect(exposures(text)).toContain(`job ${job} grants contents: write`);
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

  it.each(PAIRS.flatMap((p) => [[p.build], [p.pack]]))(
    "refuses a tauri-action in %s not started through the bundle script",
    (job) => {
      const text = inJob(job, /^ {10}tauriScript: .*\n/m, "")(WORKFLOW);
      expect(exposures(text)).toContain(`the ${job} tauri-action step does not run the Tauri CLI through ${SHIM}`);
    },
  );

  it.each(PAIRS.map((p) => [p.build]))(
    "refuses %s taking the signing material anywhere but the release environment on a tag",
    (build) => {
      const noEnvironment = `${build} does not take the signing material from the release environment`;
      expect(exposures(inJob(build, /^ {4}environment: .*\n/m, "")(WORKFLOW))).toContain(noEnvironment);
      const either = `\${{ ${ON_TAG} && 'release' || 'packaging-check' }}`;
      expect(exposures(inJob(build, /^( {4}environment: ).*$/m, `$1${either}`)(WORKFLOW))).toContain(noEnvironment);
      const anyRef = `${build} does not run on a release tag alone`;
      expect(exposures(inJob(build, /^ {4}if: .*\n/m, "")(WORKFLOW))).toContain(anyRef);
      expect(exposures(inJob(build, /^( {4}if: ).*$/m, "$1always()")(WORKFLOW))).toContain(anyRef);
    },
  );

  it.each(PAIRS.map((p) => [p.pack, p.compile]))(
    "refuses a %s packaging check that can write, takes the signing material or keeps the updater artifacts on",
    (pack, compile) => {
      const write = inJob(pack, /^( {4}permissions:\n {6}contents: )read$/m, "$1write")(WORKFLOW);
      expect(exposures(write)).toContain(`job ${pack} grants contents: write`);
      const environment = inJob(pack, /^( {4}runs-on: .*\n)/m, "$1    environment: release\n")(WORKFLOW);
      expect(exposures(environment)).toContain(`${pack} names an environment`);
      const secret = inJob(
        pack,
        /^( {10}tauriScript: .*\n)/m,
        "$1        env:\n          TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}\n",
      )(WORKFLOW);
      expect(exposures(secret)).toContain(`job ${pack} names a secret`);
      const onTag = inJob(pack, /^( {4}if: ).*$/m, `$1${ON_TAG}`)(WORKFLOW);
      expect(exposures(onTag)).toContain(`${pack} does not run off a tag alone`);
      const updater = inJob(pack, new RegExp(` ?--config ${escape(PACKAGING_CONFIG)}`), "")(WORKFLOW);
      expect(exposures(updater)).toContain(`${pack} does not turn the updater artifacts off with ${PACKAGING_CONFIG}`);
      const handed = /name: (app-binary-\S+)/.exec(jobText(WORKFLOW, compile))[1];
      const otherBinary = inJob(pack, /name: app-binary-/, "name: other-binary-")(WORKFLOW);
      expect(exposures(otherBinary)).toContain(`${pack} does not download ${handed}`);
    },
  );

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

describe("release.yml creates the draft only once both platforms have built", () => {
  const onTag = new RegExp(`^( {4}if: )${escape(ON_TAG)}$`, "m");

  it.each([["always() && "], ["!cancelled() && "], ["success() && "]])(
    "refuses a create-release condition prefixed with %s",
    (prefix) => {
      const text = inJob(ASSEMBLER, onTag, `$1${prefix}${ON_TAG}`)(WORKFLOW);
      expect(exposures(text)).toContain(
        `${ASSEMBLER}'s condition carries a status check function, so it runs after a build that did not succeed`,
      );
    },
  );

  it("refuses a create-release that runs off a tag", () => {
    const text = inJob(ASSEMBLER, /^ {4}if: .*\n/m, "")(WORKFLOW);
    expect(exposures(text)).toContain(`${ASSEMBLER} does not run on a release tag alone`);
  });

  it.each(PAIRS.map((p) => [p.build]))("refuses a create-release that does not wait for %s", (build) => {
    const text = inJob(ASSEMBLER, new RegExp(`, ${build}([,\\]])`), "$1")(WORKFLOW);
    expect(exposures(text)).toContain(`${ASSEMBLER} does not need ${build}`);
  });

  it.each(PAIRS.map((p) => [p.build]))("refuses a create-release that does not take %s's bundles", (build) => {
    const handed = /name: (release-bundles-\S+)/.exec(jobText(WORKFLOW, build))[1];
    const renamed = inJob(ASSEMBLER, `name: ${handed}`, "name: other-bundles")(WORKFLOW);
    expect(exposures(renamed)).toContain(`${ASSEMBLER} does not download ${handed}`);
    const none = inJob(build, /^ {6}- uses: actions\/upload-artifact@[\s\S]*?retention-days: 1\n/m, "")(WORKFLOW);
    expect(exposures(none)).toContain(`${build} hands ${ASSEMBLER} no bundles`);
  });

  it("refuses build code in create-release", () => {
    for (const command of ["pnpm install --frozen-lockfile", "pnpm build", "cargo build --release"]) {
      const text = inJob(
        ASSEMBLER,
        /^( {6})- name: Assemble the draft release\n/m,
        `$1- run: ${command}\n$&`,
      )(WORKFLOW);
      expect(
        exposures(text).some((f) => f.startsWith(`${ASSEMBLER} step`) && f.endsWith(`(${command}) runs build code`)),
      ).toBe(true);
    }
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

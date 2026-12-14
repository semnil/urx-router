// scripts/rust-inputs.mjs answers whether a pull request changes an input of ci.yml's Rust jobs.
// `false` leaves `rust-macos` and `rust-windows` out with `ci-required` still green, so every input
// the list misses is a change `cargo test` would have answered for and was never asked about. The
// files the crate reads from outside itself are found here in its own sources, so a new one fails
// this test until the list names it.
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { RUST_INPUTS, RUST_READS, isRustInput, touchesRust } from "./rust-inputs.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CRATE = join(ROOT, "src-tauri");
const SCRIPT = join(ROOT, "scripts", "rust-inputs.mjs");

/** Every .rs file the crate compiles from, its build script and its integration tests included. */
function rustFiles(dir = CRATE) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "target" || entry.name === "gen" ? [] : rustFiles(path);
    return entry.name.endsWith(".rs") ? [path] : [];
  });
}

const repoPath = (path) => relative(ROOT, path).split(sep).join("/");

/** Each file a Rust source names at compile time: by `include_str!` / `include_bytes!` / `include!`,
 *  relative to the source, or after `env!("CARGO_MANIFEST_DIR")`, relative to the crate. */
function compileTimeReads() {
  const reads = [];
  for (const file of rustFiles()) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/\binclude(?:_str|_bytes)?!\(\s*"([^"]+)"/g)) {
      reads.push({ from: repoPath(file), path: repoPath(resolve(dirname(file), m[1])) });
    }
    for (const m of text.matchAll(/env!\(\s*"CARGO_MANIFEST_DIR"\s*\)\s*,\s*"([^"]+)"/g)) {
      reads.push({ from: repoPath(file), path: repoPath(resolve(CRATE, `.${m[1]}`)) });
    }
  }
  return reads;
}

/** The dependencies Cargo.toml takes by path, relative to the repository root. */
function pathDependencies() {
  const manifest = readFileSync(join(CRATE, "Cargo.toml"), "utf8");
  return [...manifest.matchAll(/\bpath\s*=\s*"([^"]+)"/g)].map((m) => repoPath(resolve(CRATE, m[1])));
}

describe("the inputs of the Rust jobs", () => {
  it("names every file outside the crate that its sources read at compile time", () => {
    const reads = compileTimeReads();
    // The scan itself is held to what it has to find: the crate reads its own config and a
    // fixture of the frontend's.
    expect(reads.map((r) => r.path)).toContain("src-tauri/tauri.conf.json");
    const outside = [...new Set(reads.filter((r) => !r.path.startsWith("src-tauri/")).map((r) => r.path))].sort();
    expect(outside).toEqual([...RUST_READS].sort());
  });

  it("names files that exist", () => {
    for (const path of RUST_READS) expect(existsSync(join(ROOT, path)), path).toBe(true);
  });

  it("names every crate the manifest takes by path", () => {
    const deps = pathDependencies();
    expect(deps.length).toBeGreaterThan(0);
    for (const dep of deps) expect(isRustInput(dep) || isRustInput(`${dep}/Cargo.toml`), dep).toBe(true);
  });

  it("names the job definition and what the jobs install before they build", () => {
    for (const path of [".github/workflows/ci.yml", "package.json", "pnpm-lock.yaml"]) {
      expect(RUST_INPUTS).toContain(path);
    }
  });

  it.each([
    "src-tauri/src/lib.rs",
    "src-tauri/Cargo.lock",
    "src-tauri/Cargo.toml",
    "src-tauri/.cargo/config.toml",
    "src-tauri/build.rs",
    "src-tauri/tauri.conf.json",
    "src-tauri/capabilities/default.json",
    // A pull request lists a submodule move as the submodule's own path.
    "vendor/urx-device",
    "vendor/urx-device/Cargo.toml",
    ".gitmodules",
    "src/core/package-records.fixture.json",
    ".github/workflows/ci.yml",
    "package.json",
    "pnpm-lock.yaml",
  ])("counts %s as an input", (path) => {
    expect(isRustInput(path)).toBe(true);
  });

  it.each([
    "src/main.ts",
    "src/core/plan.ts",
    "src/core/package-records.ts",
    "src/core/package-records.fixture.json.orig",
    "src/package.json",
    "e2e/inventory.spec.ts",
    "vendor/urx-lcd-sim",
    "vendor/urx-device-old",
    "src-tauri-old/Cargo.toml",
    "docs/en/architecture.md",
    ".github/workflows/race.yml",
    "scripts/rust-inputs.mjs",
    "index.html",
  ])("does not count %s", (path) => {
    expect(isRustInput(path)).toBe(false);
  });

  it("answers for a list by its inputs", () => {
    expect(touchesRust(["src/main.ts", "src-tauri/src/lib.rs"])).toBe(true);
    expect(touchesRust(["src/main.ts", "docs/en/architecture.md"])).toBe(false);
    expect(touchesRust(["", "  ", "\r"])).toBe(null);
    expect(touchesRust(["package.json\r"])).toBe(true);
  });
});

describe("node scripts/rust-inputs.mjs", () => {
  const run = (input) => spawnSync(process.execPath, [SCRIPT], { input, encoding: "utf8" });

  it("prints true for a list with an input", () => {
    const r = run("src/main.ts\nsrc-tauri/src/lib.rs\n");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("true\n");
  });

  it("prints false for a list with none", () => {
    const r = run("src/main.ts\ndocs/en/architecture.md\n");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("false\n");
  });

  it("fails on a list with no path, which its caller reads as running the jobs", () => {
    const r = run("\n\n");
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
  });
});

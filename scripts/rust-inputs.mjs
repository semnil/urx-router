// Whether a pull request changes a file the Rust jobs of ci.yml (`rust-macos`, `rust-windows`) can
// answer for. `preflight` asks here with the pull request's changed files, and on `false` the two
// jobs are left out of the run, with `ci-required` accepting their skip on that answer.
//
// What the two jobs run is `pnpm install`, `pnpm build` and `cargo test` in src-tauri/. A file is an
// input of theirs when a change to it can change what that run reports:
//   - the crate itself, src-tauri/, which holds its manifest, lockfile, cargo config, build script
//     and the JSON it compiles in;
//   - the urx-device transport crate the manifest takes by path, a submodule, and .gitmodules,
//     which says where that submodule comes from;
//   - the files outside the crate its sources read at compile time (RUST_READS);
//   - the job definition, ci.yml;
//   - what the job installs before it builds: package.json and pnpm-lock.yaml.
// The frontend sources are not inputs. `pnpm build` writes dist/, which the crate embeds, and no
// test reads what dist/ holds; the frontend job builds the same sources on every pull request.
//
// `node scripts/rust-inputs.mjs` reads paths from stdin, one a line, and prints `true` when one of
// them is an input and `false` when none is. A list with no path exits 1: the caller runs the jobs.
//
// Zero-dependency: `preflight` has no pnpm install.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Files outside src-tauri/ that the crate's sources read at compile time. rust-inputs.test.mjs
 *  holds this list to every `include_str!` / `include_bytes!` and `CARGO_MANIFEST_DIR` path. */
export const RUST_READS = ["src/core/package-records.fixture.json"];

/** The inputs, each a directory (ending in `/`) or a file. */
export const RUST_INPUTS = [
  "src-tauri/",
  "vendor/urx-device",
  "vendor/urx-device/",
  ".gitmodules",
  ...RUST_READS,
  ".github/workflows/ci.yml",
  "package.json",
  "pnpm-lock.yaml",
];

/** Whether `path`, relative to the repository root, is one of RUST_INPUTS. */
export const isRustInput = (path) =>
  RUST_INPUTS.some((input) => (input.endsWith("/") ? path.startsWith(input) : path === input));

/** `true` or `false` for a list of changed paths; null when the list holds no path. */
export function touchesRust(paths) {
  const listed = paths.map((path) => path.trim()).filter(Boolean);
  if (listed.length === 0) return null;
  return listed.some(isRustInput);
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
  const answer = touchesRust(readFileSync(0, "utf8").split("\n"));
  if (answer === null) {
    console.error("no changed path on stdin");
    process.exit(1);
  }
  console.log(String(answer));
}

// Run the E2E suite in a throwaway git worktree on a free port pair, so a second
// checkout can run it at the same time without the two colliding.
//
//   pnpm e2e:worktree                          # whole suite, isolated
//   pnpm e2e:worktree -- --project=chromium    # anything after -- goes to Playwright
//   pnpm e2e:worktree --keep                   # leave the worktree for inspection
//
// Ports alone are not enough. Two runs in ONE checkout still build into the same
// dist/ and dist-trace/, so the second one's `vite build` overwrites the bundle the
// first one is serving, mid-run — and both read the same sources, so an edit made
// while either is running changes what the other tests. A worktree gives each run
// its own tree and its own dist/, and the port pair gives it its own servers.
//
// A worktree checks out a COMMIT, so the working state has to be carried across or
// the run would test HEAD while reporting on the working tree — the same
// wrong-bundle failure this exists to prevent, one level up. Both halves are
// carried: tracked modifications as a patch, untracked-but-not-ignored files as
// copies, an untracked symlink as a symlink with the same target. Ignored files
// (node_modules, dist, reference/) are deliberately left out; node_modules is
// linked instead.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { constants, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildCommon } from "./build-common.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const passThrough = argv.includes("--") ? argv.slice(argv.indexOf("--") + 1) : [];
const own = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
const flag = (name, fallback) => {
  const i = own.indexOf(`--${name}`);
  return i >= 0 && own[i + 1] !== undefined ? own[i + 1] : fallback;
};
const KEEP = own.includes("--keep");

function git(args, cwd = ROOT, allowFail = false) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
  if (!allowFail && r.status !== 0) throw new Error(`git ${args.join(" ")}\n${r.stderr ?? ""}`);
  return r.stdout ?? "";
}

/** A port is free when a listener can take it — the same question --strictPort asks. */
function free(port) {
  return new Promise((res) => {
    const s = createServer();
    s.once("error", () => res(false));
    s.once("listening", () => s.close(() => res(true)));
    s.listen(port, "127.0.0.1");
  });
}

/** A pair derived from this process's own id, not from scanning for a free one.
 *  Scanning looks right and is not: the ports are only bound once `vite build` has
 *  finished, ten seconds after the check, and a second run scanning inside that
 *  window sees the same pair free and takes it. Two runs then serve one port, and the
 *  loser's server dies mid-suite — which surfaces as ERR_CONNECTION_REFUSED on every
 *  remaining test rather than as a port error, so the run looks like a product
 *  failure. A pid is unique among live processes, so two concurrent runs cannot
 *  derive the same pair. The scan below is only a courtesy check for a long-dead
 *  run's leftovers; `strictPort` is what actually enforces it, loudly, at bind. */
async function portPair() {
  const SPAN = 200; // 100 pairs above the base
  const base = 4200 + ((process.pid * 2) % SPAN);
  for (let i = 0; i < SPAN / 2; i++) {
    const p = 4200 + ((base - 4200 + i * 2) % SPAN);
    if ((await free(p)) && (await free(p + 1))) return [p, p + 1];
  }
  throw new Error("no free port pair in 4200-4399");
}

const head = git(["rev-parse", "--short", "HEAD"]).trim();
const wt = resolve(flag("path", join(tmpdir(), `urx-e2e-${head}-${process.pid}`)));
if (existsSync(wt)) throw new Error(`${wt} already exists`);

const [port, tracePort] = flag("port", null) ? [Number(flag("port")), Number(flag("port")) + 1] : await portPair();

console.log(`worktree ${wt}\nHEAD     ${head}\nports    ${port} / ${tracePort}`);
// Built here, in the checkout: the worktree below carries no submodule, and its node_modules is a
// link back to this checkout's, through which `@urx/device-control` resolves to this checkout's
// dist/ — so this is the build the run tests against, and its servers have none of their own to make.
buildCommon(ROOT);
git(["worktree", "add", "--detach", wt, "HEAD"]);

let status = 1;
// Every link this run creates inside the worktree, unlinked before the worktree is removed.
const links = [];
let child = null;
let cleaned = false;

/** Take the worktree down: the links first, then the tree. Once, whichever way the run ends. */
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  // Drop the link before anything deletes the directory: it points at the real
  // node_modules, and a recursive delete that followed it would take the install
  // with it. unlinkSync removes the link itself, never its target.
  const link = join(wt, "node_modules");
  if (existsSync(link)) unlinkSync(link);
  // A kept worktree keeps the carried links, since they are part of the state the run
  // tested. Before any removal they are unlinked: Git for Windows deletes through a
  // junction, which would empty the directory a carried link points at.
  if (KEEP) {
    console.log(`\nkept ${wt}`);
    if (links.length) {
      console.log("unlink the carried links before removing it — Git for Windows deletes through a junction:");
      for (const l of links) console.log(`  ${l}`);
    }
    console.log(`remove with: git worktree remove --force ${wt}`);
  } else {
    for (const l of links) {
      try {
        unlinkSync(l);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    git(["worktree", "remove", "--force", wt], ROOT, true);
    rmSync(wt, { recursive: true, force: true });
  }
}

// A Ctrl-C ends this process without running a `finally`, and a worktree left behind holds the
// link into the install — which a later `git worktree remove --force` on Windows deletes through.
// So the signal does the cleanup itself, synchronously, after handing the signal to the run.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    child?.kill(signal);
    cleanup();
    process.exit(128 + (constants.signals[signal] ?? 0));
  });
}

try {
  // Tracked modifications, staged and unstaged alike. --binary so an image or any
  // other non-text change applies rather than being dropped from the patch.
  const patch = git(["diff", "HEAD", "--binary"]);
  if (patch.trim()) {
    const file = join(wt, ".e2e-worktree.patch");
    writeFileSync(file, patch);
    git(["apply", file], wt);
    rmSync(file);
    console.log(`carried   ${patch.split("\n").filter((l) => l.startsWith("diff --git")).length} modified file(s)`);
  }

  // Untracked but not ignored: a new spec or fixture that has not been added yet is
  // part of what is under test, and omitting it would run the suite without it.
  // -z: without it git quotes a path holding a non-ASCII byte, and the quoted form names no file.
  // --directory: Git for Windows lists an untracked junction as the files inside it, and one to
  // an empty directory not at all, while this listing names each untracked directory once with
  // a trailing slash, a junction included. A directory entry that is a link is carried as the
  // link; a real one is opened a level at a time, its entries asked about by literal path so the
  // ignore rules still decide what is carried, until only files and links remain.
  const listed = (pathspecs) =>
    git(["ls-files", "-z", "--others", "--exclude-standard", "--directory", "--", ...pathspecs])
      .split("\0")
      .filter(Boolean);
  const untracked = [];
  for (let level = listed([]); level.length;) {
    const opened = [];
    for (const entry of level) {
      const rel = entry.replace(/\/$/, "");
      if (rel === entry || lstatSync(join(ROOT, rel)).isSymbolicLink()) untracked.push(rel);
      else opened.push(...readdirSync(join(ROOT, rel)).map((name) => `:(literal)${rel}/${name}`));
    }
    level = [];
    // Batched so one command line stays well inside Windows' 32767-character limit.
    for (let i = 0; i < opened.length; i += 200) level.push(...listed(opened.slice(i, i + 200)));
  }
  for (const rel of untracked) {
    const src = join(ROOT, rel);
    const dst = join(wt, rel);
    mkdirSync(dirname(dst), { recursive: true });
    // A symlink is recreated with its target verbatim, so a relative one resolves inside the
    // worktree as it does here; copying would
    // follow it, and a link to a directory cannot be copied at all. Windows needs the kind up
    // front: a directory becomes a junction, which needs no privilege, and a file link that
    // the machine refuses (no Developer Mode) stops the run rather than being carried as a copy.
    if (lstatSync(src).isSymbolicLink()) {
      let isDir = false;
      try {
        isDir = statSync(src).isDirectory();
      } catch {
        // A dangling link: recreated as it is.
      }
      symlinkSync(readlinkSync(src), dst, isDir ? "junction" : "file");
      links.push(dst);
    } else copyFileSync(src, dst);
  }
  if (untracked.length) console.log(`carried   ${untracked.length} untracked file(s)`);

  // Linked, not installed: an install per run would cost more than the run. pnpm's
  // tree resolves through the link, and the worktree is discarded with it. urx-lcd-sim
  // resolves through it to THIS checkout's vendor/urx-lcd-sim, so the submodule is tested
  // as it is checked out here, and the worktree's own copy of it stays empty.
  symlinkSync(join(ROOT, "node_modules"), join(wt, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  // Playwright is invoked directly rather than through `pnpm test:e2e`: a package
  // manager between the caller and the CLI swallows or reorders the pass-through, and
  // the failure is silent — `--project=race` that never arrives runs every project
  // and still exits 0 on a green suite, so the run reports on more than it was asked
  // for and nobody notices. node_modules is linked above, so the CLI is right there.
  const cli = join(ROOT, "node_modules", "@playwright", "test", "cli.js");
  const env = { ...process.env, E2E_PORT: String(port), E2E_TRACE_PORT: String(tracePort) };
  status = await new Promise((res) => {
    child = spawn(process.execPath, [cli, "test", ...passThrough], { cwd: wt, env, stdio: "inherit" });
    child.on("exit", (code) => res(code ?? 1));
    child.on("error", (e) => {
      console.error(e.message);
      res(1);
    });
  });
} finally {
  cleanup();
}
process.exit(status);

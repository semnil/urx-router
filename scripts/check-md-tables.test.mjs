// Which files `pnpm check:md` reads: the Markdown git lists — tracked, and untracked but not
// ignored — and nothing git ignores. A local report under an ignored folder made the check red for
// a reason no pull request could carry, and read a set CI never checks out.
import { describe, expect, it, onTestFinished } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PROGRAM = fileURLToPath(new URL("./check-md-tables.mjs", import.meta.url));
// A table a note was pasted into: the rows after the note lose their header.
const BROKEN = "| a | b |\n| --- | --- |\n| 1 | 2 |\n\nnote\n| 3 | 4 |\n| 5 | 6 |\n";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "check-md-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), "local\n");
  mkdirSync(join(dir, "docs"));
  mkdirSync(join(dir, "local"));
  writeFileSync(join(dir, "docs", "tracked.md"), BROKEN);
  git(dir, "add", ".");
  writeFileSync(join(dir, "docs", "new.md"), BROKEN);
  writeFileSync(join(dir, "local", "report.md"), BROKEN);
  return dir;
}

const check = (cwd, ...args) => spawnSync(process.execPath, [PROGRAM, ...args], { cwd, encoding: "utf8" });

describe("check-md-tables reads what git lists", () => {
  it("reads tracked and untracked Markdown, and not what git ignores", () => {
    const dir = repo();
    const r = check(dir);
    expect(r.status).toBe(1);
    // The check names a file by its path relative to the checkout, in the platform's own separators.
    expect(r.stderr).toContain(join("docs", "tracked.md"));
    expect(r.stderr).toContain(join("docs", "new.md"));
    expect(r.stderr).not.toContain("report.md");
    expect(r.stderr).toContain("across 2 Markdown file(s)");
  });

  it("refuses a directory git cannot list rather than passing on no files", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "check-md-nogit-")));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "a.md"), BROKEN);
    const r = check(dir, dir);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("git could not list");
  });
});

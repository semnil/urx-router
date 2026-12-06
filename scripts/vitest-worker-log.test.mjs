// The worker log is off unless URX_VITEST_WORKER_LOG is set, and a worker that dies mid-file is named by its file
// and its pid. The second is asked of vitest itself: a fixture run where one test file kills its own worker and
// another passes, with the setup file vitest.config.ts adds.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// Loaded here, on the real platform, so the native bindings it pulls in (Vite, Rolldown) are this machine's
// before a case below reads vitest.config.ts with process.platform shown as another OS.
import "vitest/config";
import { fileKey, FrontendSequencer, planShards, readWeights, tableFor, unknownWeight } from "./vitest-sequencer.ts";

const ENV = "URX_VITEST_WORKER_LOG";
const SETUP = "scripts/vitest-worker-log-setup.mjs";
const repo = fileURLToPath(new URL("..", import.meta.url));
const vitestBin = path.join(repo, "node_modules", "vitest", "vitest.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-worker-log-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

// Each read is its own literal import, since a bundler resolves an import only from a literal path.
const reads = {
  on: () => import("../vitest.config.ts?on"),
  unset: () => import("../vitest.config.ts?unset"),
  empty: () => import("../vitest.config.ts?empty"),
  winOn: () => import("../vitest.config.ts?win-on"),
  winUnset: () => import("../vitest.config.ts?win-unset"),
};

/** vitest.config.ts as read with the variable set to `value` (unset for `undefined`) on `platform`. */
async function configWith(value, tag, platform = process.platform) {
  const before = process.env[ENV];
  const ownPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  if (value === undefined) delete process.env[ENV];
  else process.env[ENV] = value;
  Object.defineProperty(process, "platform", { ...ownPlatform, value: platform });
  try {
    return (await reads[tag]()).default;
  } finally {
    Object.defineProperty(process, "platform", ownPlatform);
    if (before === undefined) delete process.env[ENV];
    else process.env[ENV] = before;
  }
}

describe("vitest.config.ts", () => {
  it("starts the expensive suites through the frontend sequencer", async () => {
    expect((await configWith(undefined, "unset", "darwin")).test.sequence.sequencer).toBe(FrontendSequencer);
  });
  it("adds the setup file only when the variable names a file", async () => {
    expect((await configWith(path.join(tmp, "unused.log"), "on", "darwin")).test.setupFiles).toEqual([SETUP]);
    expect((await configWith(undefined, "unset", "darwin")).test.setupFiles).toEqual([]);
    expect((await configWith("", "empty", "darwin")).test.setupFiles).toEqual([]);
    expect(fs.existsSync(path.join(repo, SETUP))).toBe(true);
  });

  it("refuses the variable on Windows and adds nothing there without it", async () => {
    await expect(configWith(path.join(tmp, "unused.log"), "winOn", "win32")).rejects.toThrow(ENV);
    expect((await configWith(undefined, "winUnset", "win32")).test.setupFiles).toEqual([]);
  });
});

describe("the frontend file order", () => {
  const spec = (moduleId) => ({
    moduleId,
    project: { name: "", config: { sequence: { groupOrder: 0 }, isolate: true } },
  });
  const context = (shard, root = tmp) => ({
    config: { root, shard },
    cache: { getTestSpecificationResult: () => undefined },
  });
  const sequencer = (table, shard, root) => new FrontendSequencer(context(shard, root), table);
  /** Files under tmp, written `sizes` bytes long so vitest's own order among them (the larger first) is known. */
  const written = (names, sizes = names.map(() => 1)) =>
    names.map((name, i) => {
      const file = path.join(tmp, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, " ".repeat(sizes[i]));
      return spec(file);
    });
  async function onPlatform(platform, run) {
    const ownPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...ownPlatform, value: platform });
    try {
      return await run();
    } finally {
      Object.defineProperty(process, "platform", ownPlatform);
    }
  }

  it("starts the files the table times longest first, and the files it does not time ahead of them", async () => {
    const files = written(
      ["src/order/a.test.ts", "src/order/b.test.ts", "src/order/new-small.test.ts", "src/order/new-large.test.ts"],
      [1, 1, 100, 900],
    );
    const linux = { "src/order/a.test.ts": 10, "src/order/b.test.ts": 300 };
    const before = [...files];
    expect(await onPlatform("linux", () => sequencer({ linux, win32: {} }).sort(files))).toEqual([
      files[3],
      files[2],
      files[1],
      files[0],
    ]);
    expect(files).toEqual(before);
  });

  it.each(["darwin", "linux", "win32"])("weighs by the Windows table only on Windows (%s)", async (platform) => {
    const files = written(["src/table/x.test.ts", "src/table/y.test.ts"]);
    const table = {
      linux: { "src/table/x.test.ts": 1, "src/table/y.test.ts": 2 },
      win32: { "src/table/x.test.ts": 2, "src/table/y.test.ts": 1 },
    };
    const sorted = await onPlatform(platform, () => sequencer(table).sort(files));
    expect(sorted).toEqual(platform === "win32" ? files : [...files].reverse());
  });

  it.each([
    ["C:\\repo", "C:\\repo\\src\\x.test.ts"],
    ["C:/repo", "C:\\repo\\src\\x.test.ts"],
    ["c:/repo/", "C:/repo/src/x.test.ts"],
    ["/repo", "/repo/src/x.test.ts"],
  ])("keys %s + %s as the path from the root", (root, moduleId) => {
    expect(fileKey(root, moduleId)).toBe("src/x.test.ts");
  });

  it("reads Windows paths against a Windows root when it sorts and when it cuts", async () => {
    const files = ["C:\\repo\\src\\light.test.ts", "C:\\repo\\src\\heavy.test.ts"].map(spec);
    const win32 = { "src/light.test.ts": 1, "src/heavy.test.ts": 50 };
    await onPlatform("win32", async () => {
      expect(await sequencer({ linux: {}, win32 }, undefined, "C:/repo").sort(files)).toEqual([files[1], files[0]]);
      const first = await sequencer({ linux: {}, win32 }, { index: 1, count: 2 }, "C:/repo").shard(files);
      expect(first).toEqual([files[1]]);
    });
  });

  const shards = (table, files, count) =>
    onPlatform("linux", () =>
      Promise.all(Array.from({ length: count }, (_, k) => sequencer(table, { index: k + 1, count }).shard(files))),
    );

  it("keeps every file in exactly one shard, including files the table does not time", async () => {
    const files = Array.from({ length: 7 }, (_, i) => spec(path.join(tmp, `src/new-${i}.test.ts`)));
    const parts = await shards({ linux: {}, win32: {} }, files, 2);
    expect(parts.map((part) => part.length)).toEqual([4, 3]);
    expect(new Set(parts.flat())).toEqual(new Set(files));
    expect(parts[0].filter((file) => parts[1].includes(file))).toEqual([]);
  });

  // A file the run skips whole is timed at 0, and a shard that has taken one weighs no more than before it did.
  it("spreads files timed at nothing across the shards", async () => {
    const names = Array.from({ length: 7 }, (_, i) => `src/skipped-${i}.local.test.ts`);
    const files = names.map((name) => spec(path.join(tmp, name)));
    const linux = Object.fromEntries(names.map((name) => [name, 0]));
    expect((await shards({ linux, win32: {} }, files, 2)).map((part) => part.length)).toEqual([4, 3]);
  });

  it("cuts the shards by the time the files take, not by how many there are", async () => {
    const names = ["heavy", "a", "b", "c", "d", "e"].map((n) => `src/cut/${n}.test.ts`);
    const files = names.map((name) => spec(path.join(tmp, name)));
    const linux = Object.fromEntries(names.map((name, i) => [name, i === 0 ? 100 : 10]));
    const parts = await shards({ linux, win32: {} }, files, 2);
    expect(parts).toEqual([[files[0]], files.slice(1)]);
  });

  it("makes the same cut whatever order the files arrive in", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `src/same/f${i}.test.ts`);
    const files = names.map((name) => spec(path.join(tmp, name)));
    const linux = Object.fromEntries(names.map((name, i) => [name, [5, 5, 9, 1, 7, 7, 3, 0, 2, 8, 6, 5][i]]));
    const cut = (arrival) => shards({ linux, win32: {} }, arrival, 3).then((parts) => parts.map((p) => new Set(p)));
    const reversed = [...files].reverse();
    const interleaved = files.filter((_, i) => i % 2).concat(files.filter((_, i) => !(i % 2)));
    expect(await cut(reversed)).toEqual(await cut(files));
    expect(await cut(interleaved)).toEqual(await cut(files));
  });

  // Asked of vitest rather than of the class: every case above holds whether or not vitest.config.ts hands the
  // sequencer to the run, and vitest's own split would still cover every file exactly once.
  it("is the cut vitest itself makes over this checkout's files under the committed table", () => {
    const listed = (...args) => {
      const out = path.join(tmp, `list-${args.join("-").replaceAll("/", "of") || "all"}.json`);
      const r = spawnSync(process.execPath, [vitestBin, "list", "--filesOnly", `--json=${out}`, ...args], {
        cwd: repo,
        encoding: "utf8",
      });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(fs.readFileSync(out, "utf8")).map((entry) => fileKey(repo, entry.file));
    };
    const all = listed();
    // An empty listing would match three empty shards.
    expect(all.length).toBeGreaterThan(100);
    const table = tableFor(readWeights(), process.platform);
    const plan = planShards(
      all,
      all.map((key) => table[key] ?? unknownWeight(table)),
      3,
    );
    for (const k of [1, 2, 3]) {
      expect(new Set(listed(`--shard=${k}/3`))).toEqual(new Set(all.filter((_, at) => plan[at] === k - 1)));
    }
  });
});

// The setup file run in a plain node process with `vitest` resolved to a stub, so each way a worker ends can be
// chosen: on its own, by SIGTERM, or by SIGKILL. Vitest itself ends a worker either of the first two ways and
// does not say which beforehand, so a fixture run cannot pick. Not on Windows, where vitest.config.ts refuses the
// variable: a SIGTERM there ends the process with no handler run.
describe.skipIf(process.platform === "win32")("the setup file, by how the worker ends", () => {
  const child = path.join(tmp, "worker.mjs");
  fs.writeFileSync(
    child,
    `import { registerHooks } from "node:module";\n` +
      `const stub = "data:text/javascript," + encodeURIComponent(` +
      `"export const expect = { getState: () => ({ testPath: '/x/some.test.ts' }) };");\n` +
      `registerHooks({ resolve: (s, c, next) => (s === "vitest" ? { url: stub, shortCircuit: true } : next(s, c)) });\n` +
      `await import(${JSON.stringify(pathToFileURL(path.join(repo, SETUP)).href)});\n` +
      `const how = process.argv[2];\n` +
      `if (how === "SIGTERM" || how === "SIGKILL") {\n` +
      `  process.kill(process.pid, how);\n` +
      `  setTimeout(() => {}, 5000);\n` +
      `}\n`,
  );
  const end = (how) => {
    const log = path.join(tmp, `direct-${how}.log`);
    const r = spawnSync(process.execPath, [child, how], { env: { ...process.env, [ENV]: log }, timeout: 20_000 });
    const whats = fs
      .readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => l.match(/ pid=\d+ (start|end) /)[1]);
    return { status: r.status, signal: r.signal, whats };
  };

  it("writes one end line when the worker exits on its own", () => {
    expect(end("exit")).toEqual({ status: 0, signal: null, whats: ["start", "end"] });
  });

  it("writes one end line on SIGTERM, and the worker still dies of it", () => {
    expect(end("SIGTERM")).toEqual({ status: null, signal: "SIGTERM", whats: ["start", "end"] });
  });

  it("writes no end line when the worker is killed any other way", () => {
    expect(end("SIGKILL")).toEqual({ status: null, signal: "SIGKILL", whats: ["start"] });
  });
});

describe("a fixture run", () => {
  const dir = path.join(tmp, "fixture");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "vitest.config.mjs"),
    `export default { test: { globals: true, include: ["*.test.mjs"], ` +
      `setupFiles: process.env.${ENV} ? [${JSON.stringify(path.join(repo, SETUP))}] : [] } };\n`,
  );
  fs.writeFileSync(path.join(dir, "ok.test.mjs"), `test("passes", () => {});\n`);
  fs.writeFileSync(
    path.join(dir, "skipped.test.mjs"),
    `describe.skipIf(true)("skipped", () => {\n  test("never runs", () => {});\n});\n`,
  );
  const pidFile = path.join(tmp, "dying.pid");
  fs.writeFileSync(
    path.join(dir, "dies.test.mjs"),
    `import fs from "node:fs";\n` +
      `test("kills its own worker", async () => {\n` +
      `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
      `  process.kill(process.pid, "SIGKILL");\n` +
      `  await new Promise((r) => setTimeout(r, 5000));\n` +
      `});\n`,
  );
  const run = (env) =>
    spawnSync(process.execPath, [vitestBin, "run", "--root", dir, "--config", path.join(dir, "vitest.config.mjs")], {
      cwd: repo,
      env: { ...process.env, [ENV]: "", ...env },
      encoding: "utf8",
      timeout: 60_000,
    });
  const lines = (log) =>
    fs
      .readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => {
        const [, pid, what, file] = l.match(/ pid=(\d+) (start|end) (.+)$/);
        return { pid: Number(pid), what, file: path.basename(file) };
      });

  // Not on Windows, where vitest.config.ts refuses the variable: vitest's SIGTERM there ends a worker with no
  // handler run, so a finished file would carry no end line either.
  it.skipIf(process.platform === "win32")(
    "names the file and the pid of a worker that died in it, and ends every file that finished",
    () => {
      const log = path.join(tmp, "on.log");
      const r = run({ [ENV]: log });
      expect(r.status).not.toBe(0);
      const got = lines(log);
      const dying = Number(fs.readFileSync(pidFile, "utf8"));
      expect(got.filter((l) => l.file === "dies.test.mjs")).toEqual([
        { pid: dying, what: "start", file: "dies.test.mjs" },
      ]);
      // A file that ran and one whose every test was skipped (no hooks run there) both end, once, in the worker
      // that started them.
      for (const name of ["ok.test.mjs", "skipped.test.mjs"]) {
        const own = got.filter((l) => l.file === name);
        expect(
          own.map((l) => l.what),
          name,
        ).toEqual(["start", "end"]);
        expect(own[0].pid, name).toBe(own[1].pid);
      }
    },
  );

  it("writes nothing with the variable unset", () => {
    const before = fs.readdirSync(tmp);
    const r = run({});
    expect(r.status).not.toBe(0);
    expect(fs.readdirSync(tmp).filter((f) => !before.includes(f) && f !== "dying.pid")).toEqual([]);
  });
});

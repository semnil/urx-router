// The dev server's answer to a file event: a full page reload for a served module whose content changed, and
// none for one whose content is what the page was served (unchangedContentPlugin in vite.config.ts).
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, normalizePath } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import config, { unchangedContentPlugin } from "../vite.config.ts";

const ONE = "export const v = 1;\n";
const TWO = "export const v = 2;\n";

let root;
let server;
/** The files the page was told to reload for, in order. */
let reloads;

const file = (name) => normalizePath(join(root, name));

async function start(plugins) {
  server = await createServer({
    configFile: false,
    root,
    plugins,
    logLevel: "silent",
    // No file watcher: each case emits the event itself, to the listener the dev server registers.
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  reloads = [];
  vi.spyOn(server.environments.client.hot, "send").mockImplementation((payload) => {
    // The payload names the file with the platform's separators.
    if (payload?.type === "full-reload") reloads.push(normalizePath(payload.triggeredBy));
  });
  await server.transformRequest("/main.js");
  await server.transformRequest("/dep.js");
}

function write(name, content) {
  writeFileSync(file(name), content);
  server.watcher.emit("change", file(name));
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "unchanged-content-")));
  writeFileSync(file("main.js"), 'import { v } from "./dep.js";\nconsole.log(v);\n');
  writeFileSync(file("dep.js"), ONE);
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("a file event on the dev server", () => {
  it("reloads the page for unchanged content when nothing compares it", async () => {
    await start([]);
    write("dep.js", ONE);
    await vi.waitFor(() => expect(reloads).toEqual([file("dep.js")]));
  });

  it("does not reload the page for unchanged content", async () => {
    await start([unchangedContentPlugin()]);
    write("dep.js", ONE);
    write("dep.js", ONE);
    // The edit's own reload shows that the events ahead of it have been answered.
    write("main.js", "console.log(0);\n");
    await vi.waitFor(() => expect(reloads).toContain(file("main.js")));
    expect(reloads).toEqual([file("main.js")]);
  });

  it("reloads the page for an edit, and compares with the edit once it is served", async () => {
    await start([unchangedContentPlugin()]);
    write("dep.js", TWO);
    await vi.waitFor(() => expect(reloads).toEqual([file("dep.js")]));
    expect((await server.transformRequest("/dep.js")).code).toContain("v = 2");
    write("dep.js", TWO);
    write("main.js", "console.log(0);\n");
    await vi.waitFor(() => expect(reloads).toContain(file("main.js")));
    expect(reloads).toEqual([file("dep.js"), file("main.js")]);
    write("dep.js", ONE);
    await vi.waitFor(() => expect(reloads).toHaveLength(3));
  });

  it("is compared on the dev server and not in a build", () => {
    const names = (command) =>
      config({ mode: "development", command, isSsrBuild: false, isPreview: false }).plugins.map((p) => p.name);
    expect(names("serve")).toContain("urx-unchanged-content");
    expect(names("build")).not.toContain("urx-unchanged-content");
  });
});

describe("the dev server's file watcher", () => {
  const ignored = config({ mode: "development", command: "serve", isSsrBuild: false, isPreview: false }).server.watch
    .ignored;
  const skips = (name) => ignored.some((rule) => rule(resolve(import.meta.dirname, "..", name)));

  it("skips HTML that builds write into the tree", () => {
    expect(skips("src-tauri/target/debug/THIRD_PARTY_LICENSES.html")).toBe(true);
    expect(skips("src-tauri/THIRD_PARTY_LICENSES.html")).toBe(true);
    expect(skips("dist-trace/index.html")).toBe(true);
    expect(skips("vendor/urx-lcd-sim/index.html")).toBe(true);
  });

  it("watches the pages it serves and everything that is not HTML", () => {
    expect(skips("index.html")).toBe(false);
    expect(skips("midi.html")).toBe(false);
    expect(skips("src/main.ts")).toBe(false);
    expect(skips("src-tauri")).toBe(false);
  });
});

import { defineConfig, type Plugin } from "vite";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

/** The urx-lcd-sim checkout this build bundles: where the install's link resolves, which is this
 *  checkout's vendor/urx-lcd-sim, or the linked checkout's in a worktree whose node_modules is a link. */
export const LCD_SIM_DIR = realpathSync(resolve(import.meta.dirname, "node_modules", "urx-lcd-sim"));

/**
 * The commit a urx-lcd-sim checkout is at, shortened: what the SIM view's SETUP → Version shows as
 * APP Version (`__URX_LCD_SIM_COMMIT__`, which the simulator's source reads). Refuses a directory that
 * is not the top of its own work tree — the submodule not checked out — since git run there answers
 * for this repository instead.
 */
export function lcdSimCommit(dir: string): string {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
    }).trim();
  const top = git("rev-parse", "--show-toplevel");
  // Compared by the native real path, which spells a Windows 8.3 short name (RUNNER~1) out in full
  // as git does.
  if (realpathSync.native(top) !== realpathSync.native(dir)) {
    throw new Error(`${dir} is not checked out (git answers for ${top}): run git submodule update --init`);
  }
  return git("rev-parse", "--short=7", "HEAD");
}

/** The Tauri IPC endpoints the desktop CSP lets the webview reach; the browser demo has no such endpoint. */
const IPC_SOURCES = new Set(["ipc:", "http://ipc.localhost"]);

/**
 * The browser demo's CSP: the desktop webview's (`app.security.csp` in `tauri.conf.json`) with the
 * Tauri IPC endpoints taken out of `connect-src`, so the two builds of the same code hold the same
 * policy and the demo can reach nothing the desktop build cannot. Refuses a desktop CSP that has no
 * `connect-src`, or one whose `connect-src` names no IPC endpoint, since the demo's policy would then
 * no longer be the desktop's minus IPC.
 */
export function demoCsp(desktopCsp: string): string {
  let removed = 0;
  let sawConnect = false;
  const directives = desktopCsp
    .split(";")
    .map((d) => d.trim())
    .filter((d) => d !== "")
    .map((d) => {
      const [name, ...sources] = d.split(/\s+/);
      if (name !== "connect-src") return d;
      sawConnect = true;
      const kept = sources.filter((s) => !IPC_SOURCES.has(s));
      removed += sources.length - kept.length;
      return [name, ...kept].join(" ");
    });
  if (!sawConnect || removed === 0) {
    throw new Error(`the desktop CSP has no IPC endpoint in connect-src to remove: ${desktopCsp}`);
  }
  return directives.join("; ");
}

/** The desktop webview's CSP, read from `tauri.conf.json`. */
export function desktopCsp(): string {
  const conf = JSON.parse(readFileSync(resolve(import.meta.dirname, "src-tauri", "tauri.conf.json"), "utf8"));
  return conf.app.security.csp;
}

/**
 * Puts the demo's CSP into the built page as a `<meta>` element, first in `<head>` so it governs every
 * script after it: GitHub Pages, which serves the demo, sets no response headers.
 */
export function demoCspPlugin(csp: string): Plugin {
  return {
    name: "urx-demo-csp",
    apply: "build",
    transformIndexHtml: () => [
      { tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: csp }, injectTo: "head-prepend" },
    ],
  };
}

/**
 * Drops a change event for a served module whose content is what the page was last served: a build that
 * writes the same output again, or an extended attribute set on the file. The dev server answers either
 * with a full page reload, and a page load ends a device run in flight (docs/en/local-runs.md "Launch
 * flags against the unit: what reaches the terminal").
 */
export function unchangedContentPlugin(): Plugin {
  const served = new Map<string, string>();
  return {
    name: "urx-unchanged-content",
    enforce: "pre",
    async load(id) {
      const file = id.replace(/[?#].*$/, "");
      // An id that names no file is a virtual module, and no file event carries it.
      const content = await readFile(file, "utf8").catch(() => undefined);
      if (content !== undefined) served.set(file, content);
      return null;
    },
    async hotUpdate({ type, file, read }) {
      if (type === "update" && served.has(file) && (await read()) === served.get(file)) return [];
    },
  };
}

/** The pages the dev server serves: the app, and the MIDI control window. */
const PAGES = ["index.html", "midi.html"];

/**
 * Keeps every HTML file but the dev server's own pages out of its file watcher. The dev server answers a
 * change to any HTML file it watches with a full page reload, whether or not a page loaded it, and builds
 * write HTML into the tree — cargo's copy of the licence page under src-tauri/target, `pnpm build:trace`'s
 * dist-trace — so such a write would end a device run in flight.
 */
export function ignoresOtherHtml(root: string): (path: string) => boolean {
  return (path) => path.endsWith(".html") && !PAGES.includes(relative(root, path));
}

// Relative base so the built assets load inside the Tauri webview as well as a browser.
export default defineConfig(({ command, mode }) => {
  const e2eCoverage = process.env.E2E_COVERAGE === "1";
  const demo = mode === "demo" || Boolean(process.env.VITE_DEMO);
  return {
    base: "./",
    // The desktop build takes its CSP from tauri.conf.json, which Tauri applies to the webview.
    plugins: [
      ...(demo ? [demoCspPlugin(demoCsp(desktopCsp()))] : []),
      ...(command === "serve" ? [unchangedContentPlugin()] : []),
    ],
    clearScreen: false,
    define: { __URX_LCD_SIM_COMMIT__: JSON.stringify(lcdSimCommit(LCD_SIM_DIR)) },
    server: {
      port: 5173,
      strictPort: true,
      watch: { ignored: [ignoresOtherHtml(import.meta.dirname)] },
    },
    // The dev server serves urx-lcd-sim from its own source rather than pre-bundling it: the
    // simulator imports its LICENSE with `?raw`, which the dependency pre-bundle cannot load.
    optimizeDeps: {
      exclude: ["urx-lcd-sim"],
    },
    build: {
      target: "es2022",
      sourcemap: true,
      // Native V8 coverage is remapped through this source map. Minification does
      // not change shipped behaviour, but it coalesces generated ranges enough to
      // make branch/function locations imprecise, so only the coverage bundle keeps
      // the production code unminified. Ordinary E2E and release builds stay exact.
      minify: e2eCoverage ? false : undefined,
      rollupOptions: {
        // Two entries: the app, and the MIDI control window (a second OS window, so a
        // second document). The demo build has no MIDI at all — the whole feature is
        // desktop-only — so it would ship an orphan page to GitHub Pages.
        input: {
          main: resolve(import.meta.dirname, "index.html"),
          ...(demo ? {} : { midi: resolve(import.meta.dirname, "midi.html") }),
        } as Record<string, string>,
      },
    },
  };
});

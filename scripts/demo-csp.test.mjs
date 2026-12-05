// The browser demo's CSP, which vite.config.ts writes into the built page as a <meta> element: the
// desktop webview's CSP from tauri.conf.json less the Tauri IPC endpoints, and only in the demo build.
import { describe, expect, it } from "vitest";
import config, { demoCsp, demoCspPlugin, desktopCsp } from "../vite.config.ts";

const DEMO_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'";

const pluginNames = (mode) =>
  (config({ mode, command: "build", isSsrBuild: false, isPreview: false }).plugins ?? []).map((p) => p.name);

describe("the browser demo's CSP", () => {
  it("is the desktop CSP with the IPC endpoints taken out of connect-src", () => {
    expect(desktopCsp()).toContain("connect-src 'self' ipc: http://ipc.localhost");
    expect(demoCsp(desktopCsp())).toBe(DEMO_CSP);
  });

  it("refuses a desktop CSP whose connect-src names no IPC endpoint", () => {
    expect(() => demoCsp("default-src 'self'; connect-src 'self'")).toThrow(/no IPC endpoint/);
    expect(() => demoCsp("default-src 'self'")).toThrow(/no IPC endpoint/);
  });

  it("goes first in <head>, as a meta element, on a build only", () => {
    const plugin = demoCspPlugin(DEMO_CSP);
    expect(plugin.apply).toBe("build");
    expect(plugin.transformIndexHtml()).toEqual([
      {
        tag: "meta",
        attrs: { "http-equiv": "Content-Security-Policy", content: DEMO_CSP },
        injectTo: "head-prepend",
      },
    ]);
  });

  it("is added to the demo build and to no other", () => {
    expect(pluginNames("demo")).toEqual(["urx-demo-csp"]);
    expect(pluginNames("production")).toEqual([]);
    expect(pluginNames("trace")).toEqual([]);
  });
});

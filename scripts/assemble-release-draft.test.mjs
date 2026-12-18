// Pins the release-draft assembler. The calibration arm rebuilds the genuine v2.2.0 release — the
// manifest beside this file, which tauri-action wrote — from bundle files named the way the Tauri
// CLI leaves them, and asks for the same asset names and the same latest.json, byte for byte: a
// client reads a draft assembled here only as it read the releases before it if both agree. The
// rest drives the GitHub half through a recording stand-in, each refusal beside the run it is a
// mutation of, and the program to the exit code the workflow reads.

import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  MANIFEST_KEYS,
  PLATFORMS,
  assembleDraft,
  composeManifest,
  incompleteTitle,
  filesUnder,
  githubAssetName,
  platformAssets,
} from "./assemble-release-draft.mjs";
import { verifyReleaseDraft } from "./verify-release-draft.mjs";

const samplePath = fileURLToPath(new URL("./assemble-release-draft.sample.json", import.meta.url));
const scriptPath = fileURLToPath(new URL("./assemble-release-draft.mjs", import.meta.url));
const SAMPLE_TEXT = readFileSync(samplePath, "utf8");
const SAMPLE = JSON.parse(SAMPLE_TEXT);
const conf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const PRODUCT = conf.productName;

// The v2.2.0 release's assets as GitHub lists them: id, name and label.
const V220_ASSETS = [
  { id: 874092122, name: "URX.Router_2.2.0_aarch64.app.tar.gz", label: "URX Router_2.2.0_aarch64.app.tar.gz" },
  { id: 874092187, name: "URX.Router_2.2.0_aarch64.app.tar.gz.sig", label: "URX Router_2.2.0_aarch64.app.tar.gz.sig" },
  { id: 874092057, name: "URX.Router_2.2.0_aarch64.dmg", label: "URX Router_2.2.0_aarch64.dmg" },
  { id: 874090355, name: "URX.Router_2.2.0_x64-setup.exe", label: "URX Router_2.2.0_x64-setup.exe" },
  { id: 874090431, name: "URX.Router_2.2.0_x64-setup.exe.sig", label: "URX Router_2.2.0_x64-setup.exe.sig" },
];

// Every artifact tree this file makes, some of them while its describe blocks are collected,
// removed once its tests are done.
const made = [];
afterAll(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The two artifacts the build jobs leave for `version`, as the CLI names the files, under the
 *  folders an artifact keeps; `extra` adds files to a platform's folder. */
function artifacts(version, { macSig = SAMPLE.platforms["darwin-aarch64"].signature, extra = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "assemble-"));
  made.push(root);
  const put = (path, text) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  const macos = join(root, "macos");
  put(join(macos, "dmg", `${PRODUCT}_${version}_aarch64.dmg`), "dmg");
  put(join(macos, "macos", `${PRODUCT}.app.tar.gz`), "app");
  put(join(macos, "macos", `${PRODUCT}.app.tar.gz.sig`), macSig);
  const windows = join(root, "windows");
  put(join(windows, "nsis", `${PRODUCT}_${version}_x64-setup.exe`), "exe");
  put(join(windows, "nsis", `${PRODUCT}_${version}_x64-setup.exe.sig`), SAMPLE.platforms["windows-x86_64"].signature);
  for (const [id, names] of Object.entries(extra)) for (const n of names) put(join(root, id, n), "x");
  return { macos, windows };
}

function plan(version, dirs) {
  const assets = [];
  const entries = [];
  for (const platform of PLATFORMS) {
    const found = platformAssets(platform, filesUnder(dirs[platform.id]), { version, productName: PRODUCT });
    assets.push(...found.assets);
    entries.push(found.entry);
  }
  return { assets, entries };
}

describe("the assembler rebuilds the genuine v2.2.0 release", () => {
  const { assets, entries } = plan("2.2.0", artifacts("2.2.0"));

  it("names every asset as that release named it", () => {
    const byLabel = new Map(V220_ASSETS.map((a) => [a.label, a.name]));
    expect(assets.map((a) => a.name).sort()).toEqual([...byLabel.keys()].sort());
    for (const a of assets) expect(githubAssetName(a.name)).toBe(byLabel.get(a.name));
  });

  it("writes that release's latest.json byte for byte", () => {
    const ids = new Map(V220_ASSETS.map((a) => [a.label, a.id]));
    const manifest = composeManifest({
      version: "2.2.0",
      pubDate: SAMPLE.pub_date,
      entries,
      urlOf: (name) => `https://api.github.com/repos/semnil/urx-router/releases/assets/${ids.get(name)}`,
    });
    expect(JSON.stringify(manifest, null, 2)).toBe(SAMPLE_TEXT);
  });

  it("makes a manifest the release-draft verifier passes under the project's key", () => {
    const latest = composeManifest({ version: "2.2.0", pubDate: SAMPLE.pub_date, entries, urlOf: (n) => n });
    const errors = verifyReleaseDraft({
      tag: "v2.2.0",
      latest,
      pubkey: conf.plugins.updater.pubkey,
      packageVersion: "2.2.0",
      platforms: MANIFEST_KEYS,
    });
    expect(errors).toEqual([]);
  });

  it("asks verify-draft for every entry it writes", () => {
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    const named = /^\s*PLATFORMS:\s*(\S+)\s*$/m.exec(workflow)?.[1];
    expect(named?.split(",").sort()).toEqual([...MANIFEST_KEYS].sort());
  });
});

describe("the assembler refuses an artifact that is not a whole platform", () => {
  const mac = PLATFORMS.find((p) => p.id === "macos");
  const files = (dirs) => filesUnder(dirs.macos);

  it("takes the whole platform", () => {
    expect(() =>
      platformAssets(mac, files(artifacts("2.2.0")), { version: "2.2.0", productName: PRODUCT }),
    ).not.toThrow();
  });

  it("refuses a missing signature", () => {
    const missing = files(artifacts("2.2.0")).filter((f) => !f.endsWith(".sig"));
    expect(() => platformAssets(mac, missing, { version: "2.2.0", productName: PRODUCT })).toThrow(
      /expected one macos updater signature, found none/,
    );
  });

  it("refuses two installers", () => {
    const dirs = artifacts("2.2.0", { extra: { macos: [`dmg/${PRODUCT}_2.2.0_x64.dmg`] } });
    expect(() => platformAssets(mac, files(dirs), { version: "2.2.0", productName: PRODUCT })).toThrow(
      /expected one macos installer, found .*, .*/,
    );
  });

  it("refuses a file the release does not attach", () => {
    const dirs = artifacts("2.2.0", { extra: { macos: ["macos/notes.txt"] } });
    expect(() => platformAssets(mac, files(dirs), { version: "2.2.0", productName: PRODUCT })).toThrow(
      /macos: unexpected notes\.txt/,
    );
  });
});

/** A stand-in for the REST client that keeps the releases and assets it is given and records
 *  every call in order. */
function recorder({ releases = [], assets = {}, failOn } = {}) {
  const calls = [];
  let next = 1000;
  const store = { releases: releases.map((r) => ({ ...r })), assets: structuredClone(assets) };
  return {
    calls,
    store,
    github: {
      async listReleases() {
        calls.push(["listReleases"]);
        return store.releases;
      },
      async createRelease(fields) {
        calls.push(["createRelease", fields]);
        const release = { id: next++, tag_name: fields.tag_name, draft: fields.draft, name: fields.name };
        store.releases.push(release);
        store.assets[release.id] = [];
        return release;
      },
      // As GitHub does: an update that leaves `tag_name` out detaches the draft from its tag.
      async updateRelease(id, fields) {
        calls.push(["updateRelease", id, fields]);
        const release = store.releases.find((r) => r.id === id);
        Object.assign(release, fields, { tag_name: fields.tag_name ?? `untagged-${id}` });
      },
      async listAssets(id) {
        calls.push(["listAssets", id]);
        return store.assets[id] ?? [];
      },
      async deleteAsset(id) {
        calls.push(["deleteAsset", id]);
        for (const list of Object.values(store.assets)) {
          const at = list.findIndex((a) => a.id === id);
          if (at >= 0) list.splice(at, 1);
        }
      },
      async uploadAsset(releaseId, asset) {
        calls.push(["uploadAsset", releaseId, asset.name]);
        if (failOn?.(asset.name)) throw new Error(`upload of ${asset.name} failed`);
        const id = next++;
        store.assets[releaseId].push({ id, name: githubAssetName(asset.name), label: asset.name, data: asset.data });
        return { id };
      },
      assetUrl: (id) => `https://api.example/assets/${id}`,
    },
  };
}

const WRITES = new Set(["createRelease", "updateRelease", "uploadAsset", "deleteAsset"]);
const writes = (calls) => calls.filter(([c]) => WRITES.has(c));
const titleOf = (store, id) => store.releases.find((r) => r.id === id).name;
const tagOf = (store, id) => store.releases.find((r) => r.id === id).tag_name;

describe("the assembler writes the draft only whole", () => {
  const { assets, entries } = plan("2.2.0", artifacts("2.2.0"));
  const run = (github, extra = {}) =>
    assembleDraft({
      github,
      tag: "v2.2.0",
      prerelease: false,
      assets,
      entries,
      version: "2.2.0",
      pubDate: "t",
      ...extra,
    });

  it("creates the draft, attaches every bundle, then the manifest pointing at them", async () => {
    const { calls, store, github } = recorder();
    const { releaseId, manifest } = await run(github);
    expect(calls.find(([c]) => c === "createRelease")[1]).toEqual({
      tag_name: "v2.2.0",
      name: "v2.2.0 (incomplete)",
      draft: true,
      prerelease: false,
      generate_release_notes: true,
    });
    const uploads = calls.filter(([c]) => c === "uploadAsset").map(([, , name]) => name);
    expect(uploads.slice(0, -1).sort()).toEqual(assets.map((a) => a.name).sort());
    expect(uploads.at(-1)).toBe("latest.json");
    // The draft takes the tag as its title last, once the manifest is attached.
    const tail = writes(calls).slice(-2);
    expect(tail[0]).toEqual(["uploadAsset", releaseId, "latest.json"]);
    expect(tail[1]).toEqual(["updateRelease", releaseId, { tag_name: "v2.2.0", name: "v2.2.0" }]);
    expect(titleOf(store, releaseId)).toBe("v2.2.0");
    expect(tagOf(store, releaseId)).toBe("v2.2.0");
    const held = new Map(store.assets[releaseId].map((a) => [a.label, a]));
    for (const key of MANIFEST_KEYS) {
      const url = manifest.platforms[key].url;
      const id = Number(url.slice(url.lastIndexOf("/") + 1));
      expect([...held.values()].find((a) => a.id === id)?.label).toMatch(/\.(app\.tar\.gz|exe)$/);
    }
    expect(JSON.parse(held.get("latest.json").data.toString("utf8"))).toEqual(manifest);
  });

  it.each([["a bundle"], ["latest.json"]])(
    "leaves a draft titled incomplete when attaching %s fails",
    async (which) => {
      const failing = which === "latest.json" ? "latest.json" : assets[1].name;
      const { store, github } = recorder({ failOn: (name) => name === failing });
      await expect(run(github)).rejects.toThrow(`upload of ${failing} failed`);
      expect(store.releases.map((r) => r.name)).toEqual([incompleteTitle("v2.2.0")]);
    },
  );

  it("passes the prerelease flag through", async () => {
    const { calls, github } = recorder();
    await run(github, { prerelease: true });
    expect(calls.find(([c]) => c === "createRelease")[1].prerelease).toBe(true);
  });

  it("refuses a tag whose release is published, writing nothing", async () => {
    const { calls, github } = recorder({ releases: [{ id: 7, tag_name: "v2.2.0", draft: false }] });
    await expect(run(github)).rejects.toThrow(/v2\.2\.0 already has a published release \(id 7\)/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses two drafts on the tag, writing nothing", async () => {
    const drafts = [
      { id: 7, tag_name: "v2.2.0", draft: true },
      { id: 8, tag_name: "v2.2.0", draft: true },
    ];
    const { calls, github } = recorder({ releases: drafts, assets: { 7: [], 8: [] } });
    await expect(run(github)).rejects.toThrow(/2 draft releases carry v2\.2\.0 \(ids 7, 8\)/);
    expect(writes(calls)).toEqual([]);
  });

  it("takes the draft an earlier attempt left and replaces what it already holds", async () => {
    const dmg = assets.find((a) => a.name.endsWith(".dmg")).name;
    const left = [
      { id: 50, name: githubAssetName(dmg), label: dmg },
      { id: 51, name: "latest.json", label: "latest.json" },
    ];
    const { calls, store, github } = recorder({
      releases: [{ id: 7, tag_name: "v2.2.0", draft: true }],
      assets: { 7: left },
    });
    const { releaseId } = await run(github);
    expect(releaseId).toBe(7);
    expect(calls.some(([c]) => c === "createRelease")).toBe(false);
    // Titled incomplete before its first file is replaced, and the tag again at the end.
    expect(writes(calls)[0]).toEqual(["updateRelease", 7, { tag_name: "v2.2.0", name: "v2.2.0 (incomplete)" }]);
    expect(writes(calls).at(-1)).toEqual(["updateRelease", 7, { tag_name: "v2.2.0", name: "v2.2.0" }]);
    expect(titleOf(store, 7)).toBe("v2.2.0");
    expect(tagOf(store, 7)).toBe("v2.2.0");
    expect(
      calls
        .filter(([c]) => c === "deleteAsset")
        .map(([, id]) => id)
        .sort(),
    ).toEqual([50, 51]);
    expect(store.assets[7].map((a) => a.label).sort()).toEqual([...assets.map((a) => a.name), "latest.json"].sort());
  });

  it("refuses a draft holding a file this release does not attach, writing nothing", async () => {
    const { calls, github } = recorder({
      releases: [{ id: 7, tag_name: "v2.2.0", draft: true }],
      assets: { 7: [{ id: 60, name: "notes.txt", label: "notes.txt" }] },
    });
    await expect(run(github)).rejects.toThrow(/holds notes\.txt, which this release does not attach/);
    expect(writes(calls)).toEqual([]);
  });
});

describe("assemble-release-draft.mjs as the workflow runs it", () => {
  const node = (args, env = {}) =>
    spawnSync(process.execPath, [scriptPath, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...env },
    });

  it("exits 2 with its usage when an argument is missing", () => {
    const out = node(["--tag", "v2.2.0"]);
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/usage:/);
  });

  it("exits 1 before writing anything when the bundles were signed for another version", () => {
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    const dirs = artifacts(version);
    // The signatures are v2.2.0's, so on any other version the manifest check refuses them. The
    // API address is a closed local port, so a run that went on to call it fails naming the call.
    const out = node(["--tag", `v${version}`, "--macos", dirs.macos, "--windows", dirs.windows], {
      GH_TOKEN: "unused",
      GITHUB_REPOSITORY: "semnil/urx-router",
      GITHUB_API_URL: "http://127.0.0.1:9",
    });
    expect(version).not.toBe("2.2.0");
    expect(out.status).toBe(1);
    expect(out.stderr).toContain(`darwin-aarch64: trusted-comment version 2.2.0 does not match tag v${version}`);
    expect(out.stderr).not.toMatch(/GET |POST /);
  });
});

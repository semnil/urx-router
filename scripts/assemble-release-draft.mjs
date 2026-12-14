// Assembles a release's draft from the bundles both build jobs left as workflow artifacts.
//
// release.yml signs and packages each platform in a job of its own, and those jobs keep their
// bundles as artifacts rather than attaching them anywhere. This script runs once both have
// succeeded: it checks the updater manifest those bundles make BEFORE it writes anything, then
// creates the draft, attaches every bundle and the manifest, and only then gives the draft the
// tag as its title — until then it is titled `<tag> (incomplete)`. A draft holding one platform
// and not the other therefore never exists while a build is still running, and one a stopped
// run leaves says so: a published release is immutable, so a platform missing from it stays
// missing.
//
// The asset names and the manifest are the ones tauri-action writes when it uploads to a release
// itself, so an installed client reads a release assembled here exactly as it read the earlier
// ones: the same `latest.json` keys, each entry's `signature` the text of the bundle's `.sig`
// file, and each `url` the asset's API address. The pin beside this file holds that against the
// genuine v2.2.0 manifest.

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyReleaseDraft } from "./verify-release-draft.mjs";

/** The bundles one release carries, per platform: the installer a person downloads, the bundle
 *  the updater fetches (on Windows the same file), its signature, and the `latest.json` keys
 *  that name it. The first key is the `{os}-{arch}` entry, the second the
 *  `{os}-{arch}-{installer}` one. */
export const PLATFORMS = [
  {
    id: "windows",
    installer: /-setup\.exe$/,
    updater: /-setup\.exe$/,
    keys: ["windows-x86_64", "windows-x86_64-nsis"],
  },
  {
    id: "macos",
    installer: /\.dmg$/,
    updater: /\.app\.tar\.gz$/,
    // The updater bundle leaves the Tauri CLI as `<productName>.app.tar.gz`, and the release names
    // it `<productName>_<version>_<arch>.app.tar.gz`, as tauri-action does.
    arch: "aarch64",
    keys: ["darwin-aarch64", "darwin-aarch64-app"],
  },
];

/** Every `latest.json` key a release carries, in the order the manifest lists them. */
export const MANIFEST_KEYS = PLATFORMS.flatMap((p) => p.keys);

/** Every file under `dir`, at any depth: an artifact keeps the folders its paths had below
 *  their common ancestor. */
export function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

/** The release name of a bundle file: its own name, except the macOS updater bundle, which the
 *  Tauri CLI names without the version and the architecture. */
function assetName(platform, file, { version, productName }) {
  const name = basename(file);
  if (platform.arch && /\.app\.tar\.gz(?:\.sig)?$/.test(name)) {
    const ext = name.slice(name.indexOf(".app.tar.gz"));
    return `${productName}_${version}_${platform.arch}${ext}`;
  }
  return name;
}

const only = (files, pattern, what) => {
  const hits = files.filter((f) => pattern.test(basename(f)));
  if (hits.length !== 1) {
    const found = hits.length === 0 ? "none" : hits.map((f) => basename(f)).join(", ");
    throw new Error(`expected one ${what}, found ${found}`);
  }
  return hits[0];
};

/** What one platform's artifact holds, as the assets to attach and the manifest entry they make.
 *  Refuses an artifact missing a file, holding two of one kind, or holding a file this release
 *  does not attach: each is a build that went wrong, not one to publish. */
export function platformAssets(platform, files, { version, productName }) {
  const installer = only(files, platform.installer, `${platform.id} installer`);
  const updater = only(files, platform.updater, `${platform.id} updater bundle`);
  const signature = only(
    files,
    new RegExp(`${platform.updater.source.replace(/\$$/, "")}\\.sig$`),
    `${platform.id} updater signature`,
  );
  const attached = [...new Set([installer, updater, signature])];
  const stray = files.filter((f) => !attached.includes(f));
  if (stray.length > 0) throw new Error(`${platform.id}: unexpected ${stray.map((f) => basename(f)).join(", ")}`);
  const named = (file) => ({ path: file, name: assetName(platform, file, { version, productName }) });
  return {
    assets: attached.map(named),
    entry: { keys: platform.keys, updater: named(updater).name, signature: readFileSync(signature, "utf8") },
  };
}

/** The updater manifest: `url` per updater asset name comes from `urlOf`. */
export function composeManifest({ version, notes = "", pubDate, entries, urlOf }) {
  const platforms = {};
  for (const entry of entries) {
    for (const key of entry.keys) platforms[key] = { signature: entry.signature, url: urlOf(entry.updater) };
  }
  return { version, notes, pub_date: pubDate, platforms };
}

/** GitHub turns any character outside `[A-Za-z0-9_-]` of an uploaded asset's name into a dot
 *  and keeps the name it was given as the label. */
export const githubAssetName = (name) =>
  name
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, ".")
    .replace(/\.\./g, ".");

/** The title a draft carries while it is not yet whole. */
export const incompleteTitle = (tag) => `${tag} (incomplete)`;

/** Creates `tag`'s draft — or takes the one an earlier attempt of this run left — attaches every
 *  asset, then the manifest, and returns the release id and the manifest written.
 *
 *  Until the manifest is attached the draft is titled `<tag> (incomplete)`, and it takes the
 *  tag as its title only after that: a run stopped part-way — a timeout, a failed call, a
 *  person cancelling it — leaves a draft that says it is not whole, and the next attempt takes
 *  that draft and finishes it. Publishing a draft with files missing makes it immutable with
 *  them missing for good.
 *
 *  Refuses a tag that already has a published release: that release is immutable, so it cannot
 *  take the files, and a second release on the tag is not one the updater would ever reach. */
export async function assembleDraft({ github, tag, prerelease, assets, entries, version, pubDate }) {
  const forTag = (await github.listReleases()).filter((r) => r.tag_name === tag);
  const published = forTag.filter((r) => !r.draft);
  if (published.length > 0) {
    throw new Error(
      `${tag} already has a published release (id ${published.map((r) => r.id).join(", ")}); a published release is immutable, so release the next version instead`,
    );
  }
  const drafts = forTag.filter((r) => r.draft);
  if (drafts.length > 1) {
    throw new Error(
      `${drafts.length} draft releases carry ${tag} (ids ${drafts.map((r) => r.id).join(", ")}); delete all but one and run again`,
    );
  }
  // A draft an earlier attempt left can hold some of the files already. Each is replaced, and
  // one this release does not attach stops the run before anything is written.
  const names = new Set([...assets.map((a) => a.name), "latest.json"]);
  if (drafts[0]) {
    for (const old of await github.listAssets(drafts[0].id)) {
      if (!names.has(old.label) && ![...names].some((n) => old.name === githubAssetName(n))) {
        throw new Error(`the draft for ${tag} holds ${old.name}, which this release does not attach`);
      }
    }
    // It may have been whole once — a later job failed — and is not while its files are replaced.
    await github.updateRelease(drafts[0].id, { tag_name: tag, name: incompleteTitle(tag) });
  }
  const release =
    drafts[0] ??
    (await github.createRelease({
      tag_name: tag,
      name: incompleteTitle(tag),
      draft: true,
      prerelease,
      generate_release_notes: true,
    }));

  const ids = new Map();
  const upload = async (asset) => {
    for (const old of await github.listAssets(release.id)) {
      if (old.label === asset.name || old.name === githubAssetName(asset.name)) await github.deleteAsset(old.id);
    }
    const { id } = await github.uploadAsset(release.id, asset);
    ids.set(asset.name, id);
  };
  for (const asset of assets) await upload(asset);

  const manifest = composeManifest({
    version,
    pubDate,
    entries,
    urlOf: (name) => github.assetUrl(ids.get(name)),
  });
  await upload({ name: "latest.json", data: Buffer.from(JSON.stringify(manifest, null, 2), "utf8") });
  await github.updateRelease(release.id, { tag_name: tag, name: tag });
  return { releaseId: release.id, manifest };
}

/** The REST calls `assembleDraft` makes, over `fetch`. */
export function restClient({
  token,
  repository,
  api = "https://api.github.com",
  uploads = "https://uploads.github.com",
}) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "urx-router-release",
  };
  const call = async (method, url, body, extra = {}) => {
    let res;
    try {
      res = await fetch(url, { method, headers: { ...headers, ...extra }, body });
    } catch (e) {
      throw new Error(`${method} ${url}: ${e.cause?.message ?? e.message}`);
    }
    if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  };
  const repo = `${api}/repos/${repository}`;
  return {
    async listReleases() {
      const out = [];
      for (let page = 1; ; page++) {
        const batch = await call("GET", `${repo}/releases?per_page=100&page=${page}`);
        out.push(...batch);
        if (batch.length < 100) return out;
      }
    },
    // Every update names the tag again: an update of a draft that leaves `tag_name` out
    // detaches the draft from its tag, which GitHub then reports as `untagged-<hash>`.
    updateRelease: (id, fields) =>
      call("PATCH", `${repo}/releases/${id}`, JSON.stringify(fields), { "content-type": "application/json" }),
    createRelease: (fields) =>
      call("POST", `${repo}/releases`, JSON.stringify(fields), { "content-type": "application/json" }),
    listAssets: (id) => call("GET", `${repo}/releases/${id}/assets?per_page=100`),
    deleteAsset: (id) => call("DELETE", `${repo}/releases/assets/${id}`),
    uploadAsset(id, { name, path, data }) {
      const body = data ?? readFileSync(path);
      const query = `name=${encodeURIComponent(name)}&label=${encodeURIComponent(name)}`;
      return call("POST", `${uploads}/repos/${repository}/releases/${id}/assets?${query}`, body, {
        "content-type": "application/zip",
        "content-length": String(body.length),
      });
    },
    assetUrl: (id) => `${repo}/releases/assets/${id}`,
  };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}

async function main() {
  const tag = arg("--tag");
  const dirs = { macos: arg("--macos"), windows: arg("--windows") };
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repository, PRERELEASE: prerelease, GITHUB_API_URL: api } = process.env;
  if (!tag || !dirs.macos || !dirs.windows || !token || !repository) {
    console.error(
      "usage: GH_TOKEN=… GITHUB_REPOSITORY=<owner/repo> assemble-release-draft.mjs --tag <vX.Y.Z> --macos <dir> --windows <dir>",
    );
    process.exitCode = 2;
    return;
  }
  const version = tag.replace(/^v/, "");
  const conf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
  const packageVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
  const pubDate = new Date().toISOString();

  const assets = [];
  const entries = [];
  for (const platform of PLATFORMS) {
    const dir = dirs[platform.id];
    if (!statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
    const found = platformAssets(platform, filesUnder(dir), { version, productName: conf.productName });
    assets.push(...found.assets);
    entries.push(found.entry);
  }

  // The manifest these bundles make, checked before anything is written: a signature that is not
  // this project's key or that names another version stops the run with no draft created.
  const errors = verifyReleaseDraft({
    tag,
    latest: composeManifest({ version, pubDate, entries, urlOf: (name) => name }),
    pubkey: conf.plugins.updater.pubkey,
    packageVersion,
    platforms: MANIFEST_KEYS,
  });
  if (errors.length > 0) {
    for (const e of errors) console.error(`release ${tag}: ${e}`);
    process.exitCode = 1;
    return;
  }

  const { releaseId, manifest } = await assembleDraft({
    github: restClient({ token, repository, ...(api ? { api } : {}) }),
    tag,
    prerelease: prerelease === "true",
    assets,
    entries,
    version,
    pubDate,
  });
  console.log(
    `draft ${tag} (release ${releaseId}) holds ${assets.length} bundle file(s) and latest.json with ${Object.keys(manifest.platforms).length} entries`,
  );
}

/** Whether this file is the program, by resolved path, as verify-release-draft.mjs decides it. */
function isEntry() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntry()) {
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

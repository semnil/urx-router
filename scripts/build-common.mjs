// urx-device's control package, built where a tree carries its source. `pnpm build:common` compiles
// vendor/urx-device/packages/control into its dist/, which every build, dev and test resolves
// `@urx/device-control` to. A tree without the submodule checked out — the throwaway tree
// `pnpm e2e:worktree` makes, whose node_modules is a link back to the checkout it came from —
// resolves that package to the checkout's own copy, so the build belongs there and not here.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const CONTROL_TSCONFIG = "vendor/urx-device/packages/control/tsconfig.json";

/** Build the control package in `root` when `root` carries its source; false when it does not.
 *  Throws when the build fails, so no server or run goes ahead on a dist/ it did not produce. */
export function buildCommon(root, run = spawnSync) {
  if (!existsSync(join(root, CONTROL_TSCONFIG))) return false;
  // A shell on Windows only, where pnpm is a .cmd that spawn cannot start on its own.
  const r = run("pnpm", ["build:common"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  if (r.error || r.status !== 0)
    throw new Error(`pnpm build:common failed in ${root}${r.error ? `: ${r.error.message}` : ` (exit ${r.status})`}`);
  return true;
}

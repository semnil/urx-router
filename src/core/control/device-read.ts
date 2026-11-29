// The input stage's reads from the unit through the control package (K35): `readSetting` over
// the shell's transport (`package-transport.ts`), its failure worded as `vdGet`'s would be. Only the
// unit is read this way; the readback's overlays and a settings file answer what they hold, decoded
// with the package's codec (`decodeInput`).

import { OperationContext, readSetting } from "@urx/device-control/operations";
import { packageTransport } from "../package-transport";
import { writeErrorOf } from "./device-write";
import type { PackageSetting, PackageSettingId, PackageValue } from "./package-setting";

/** `readSetting` for a setting held as data rather than spelled at the call. */
const readHeldSetting = readSetting as unknown as (
  context: OperationContext,
  id: PackageSettingId,
  target: PackageSetting["target"],
) => Promise<{ value: PackageValue }>;

/** Reads `setting` from the unit through the control package; `paramId`/`x`/`y` name it in a failure. */
export async function deviceRead(
  setting: PackageSetting,
  paramId: number,
  x: number,
  y: number,
): Promise<PackageValue> {
  const context = new OperationContext(packageTransport(), setting.model);
  try {
    return (await readHeldSetting(context, setting.id, setting.target)).value;
  } catch (error) {
    throw writeErrorOf(error, `${paramId}:${x}:${y}`);
  } finally {
    context.finish();
  }
}

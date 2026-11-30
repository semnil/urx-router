// What the unit holds, before anything writes it, at each channel processing address whose raw 0 the
// control package reads as an invalid response: a fake unit answers this there rather than 0, as the
// unit never holds 0 at these addresses. No test-runner import, so the E2E stub can take it too.

import { FX_EFFECT_ARRAY_PARAM, FX_EFFECT_TYPE_DEFAULT, FX_EFFECT_TYPE_PARAM, fxParams } from "./fx-effect";

/**
 * The factory raw at each such address, by parameter id — the same at every instance and on every
 * model: `defaultPlan`'s emit, and for the SSMCS strip, which the default plan's COMP→EQ mode does
 * not emit, `SSMCS_INITIAL` (`src/core/plan.ts`). `package-setting.test.ts` holds the table to the
 * package both ways: every processing address whose raw 0 it refuses is here, and every value here
 * decodes at every channel and band the address serves.
 */
export const PROCESSING_FACTORY_RAW: Readonly<Record<number, number>> = {
  26: 800,
  31: 20170,
  32: 1530,
  33: 1502,
  36: 300,
  39: 34580,
  40: 2180,
  51: 71,
  52: 1250,
  56: 71,
  57: 10000,
  61: 71,
  62: 40000,
  66: 71,
  67: 100000,
  96: 184,
  97: 159,
  104: 30,
  108: 32,
  112: 72,
  115: 112,
  220: 71,
  221: 1250,
  225: 71,
  226: 10000,
  230: 71,
  231: 40000,
  235: 71,
  236: 100000,
  262: 20170,
  263: 10000,
};

/**
 * The factory text at each channel processing address that holds a string — the SSMCS Sweet Spot
 * preset, "01 Basic" — by parameter id: a fake unit answers this where nothing wrote, as the
 * package reads a blank there as an invalid response. `package-setting.test.ts` holds it to the
 * package the same way as the raws.
 */
export const PROCESSING_FACTORY_TEXT: Readonly<Record<number, string>> = {
  91: "0001",
};

/**
 * What the unit holds before anything writes it at each Insert-FX and FX-return address whose raw 0 the control
 * package reads as an invalid response: No Effect at every Insert-FX selector and FX2's factory type, by parameter
 * id (`EFFECT_FACTORY_RAW_BY_PARAM`); and each FX array's slots at its factory type's values (`fxParams`' defaults,
 * which `defaultPlan`'s emit sends), by `"<paramId>:0:<y>"` (`EFFECT_FACTORY_RAW_AT`). An engine array holds no
 * factory value of its own — the unit fills it with the effect a selector names — so it is not here.
 * `effect-setting.test.ts` holds both to the package.
 */
export const EFFECT_FACTORY_RAW_BY_PARAM: Readonly<Record<number, number>> = {
  ...Object.fromEntries([135, 578, 671].map((id) => [id, 4294967295])),
  [FX_EFFECT_TYPE_PARAM[1]]: FX_EFFECT_TYPE_DEFAULT[1],
};

export const EFFECT_FACTORY_RAW_AT: Readonly<Record<string, number>> = Object.fromEntries(
  [0, 1].flatMap((fx) =>
    fxParams(FX_EFFECT_TYPE_DEFAULT[fx]!).map((d) => [`${FX_EFFECT_ARRAY_PARAM[fx]}:0:${d.slot}`, d.def]),
  ),
);

/**
 * What the unit holds before anything writes it at each output address whose raw 0 the control package
 * reads as an invalid response — an output bus's PEQ band Q and frequency, and the STREAMING delay
 * time — by parameter id: `defaultPlan`'s emit, the same at every instance and on every model.
 * `package-setting.test.ts` holds the table to the package both ways, as the processing table.
 */
export const OUTPUT_FACTORY_RAW: Readonly<Record<number, number>> = {
  505: 71,
  506: 1250,
  510: 71,
  511: 10000,
  515: 71,
  516: 40000,
  520: 71,
  521: 100000,
  598: 71,
  599: 1250,
  603: 71,
  604: 10000,
  608: 71,
  609: 40000,
  613: 71,
  614: 100000,
  708: 100,
};

/**
 * What the unit holds before anything writes it at each oscillator address whose raw 0 the control package reads
 * as an invalid response — the frequency, the burst width and the burst interval — by parameter id: `defaultPlan`'s
 * emit, the same on every model. `package-setting.test.ts` holds the table to the package both ways.
 */
export const OSCILLATOR_FACTORY_RAW: Readonly<Record<number, number>> = {
  713: 10000,
  714: 100,
  715: 1,
};

/**
 * What a fake unit answers, where nothing wrote it, at each address of the device controls, integration and panel
 * selection whose raw 0 the control package reads as an invalid response, by parameter id, the same on every model:
 * the Auto Power Off time at the user guide's default of 20 minutes, the sample rate at the default plan's 48 kHz,
 * and each FX bus's Post Fader Send at MIX 1, a source both offer and the one the SIM view's glass shows before it
 * reads one. `package-setting.test.ts` holds the table to the package both ways, as the processing table.
 */
export const DEVICE_FACTORY_RAW: Readonly<Record<number, number>> = {
  761: 20,
  766: 48000,
  879: 288,
  880: 288,
};

/**
 * What the unit holds before anything writes it at the microSD recorder's Track Count, whose raw 0 the
 * control package reads as an invalid response: 16 tracks (raw 8), the factory count. A model without a
 * recorder is never asked for it.
 */
export const RECORDER_FACTORY_RAW: Readonly<Record<number, number>> = {
  839: 8,
};

/**
 * What the unit holds before anything writes it at each microSD Rec track's source, by `"<paramId>:0:<track>"`:
 * the factory assignment — tracks 1 to 12 on CH 1 to 12's own input slots, 13 and 14 on none, 15 and 16 on STEREO's
 * L and R — which is `defaultPlan`'s emit on the URX44 and URX44V (`translate.test.ts` holds the two equal). The
 * fakes answer it where nothing wrote, as they answer the channels' factory input sources: a read takes each track
 * on its own, and 0 at every track would be every track on CH 1, which the unit's record list — one source per
 * track pair — does not produce.
 */
export const RECORD_FACTORY_RAW_AT: Readonly<Record<string, number>> = Object.fromEntries([
  ...Array.from({ length: 12 }, (_, track) => [`736:0:${track}`, track] as const),
  ["736:0:12", 0xffffffff],
  ["736:0:13", 0xffffffff],
  ["736:0:14", 256],
  ["736:0:15", 257],
]);

/** Every unwritten raw a fake unit answers by parameter id: the processing, output, oscillator, device and
 *  recorder tables and the effect heads. */
export const FACTORY_RAW_BY_PARAM: Readonly<Record<number, number>> = {
  ...PROCESSING_FACTORY_RAW,
  ...OUTPUT_FACTORY_RAW,
  ...OSCILLATOR_FACTORY_RAW,
  ...RECORDER_FACTORY_RAW,
  ...EFFECT_FACTORY_RAW_BY_PARAM,
  ...DEVICE_FACTORY_RAW,
};

/** The raw a fake unit answers at an FX array slot nothing wrote: the value of the type it holds for that FX there
 *  (`typeHeld` answers the type address, undefined for the factory type), since the unit fills the array for the
 *  type it runs. Undefined for any other address, and for a slot the type does not use. */
export function fxArrayRawAt(
  paramId: number,
  x: number,
  y: number,
  typeHeld: (typeParam: number) => number | undefined,
): number | undefined {
  const fx = FX_EFFECT_ARRAY_PARAM.indexOf(paramId as (typeof FX_EFFECT_ARRAY_PARAM)[number]);
  if (fx < 0 || x !== 0) return undefined;
  const type = typeHeld(FX_EFFECT_TYPE_PARAM[fx]!) ?? FX_EFFECT_TYPE_DEFAULT[fx]!;
  return fxParams(type).find((d) => d.slot === y)?.def;
}

/** The factory raw a fake unit answers at `paramId`/`x`/`y` where nothing wrote it, or undefined where that is 0. */
export const factoryRawAt = (paramId: number, x: number, y: number): number | undefined =>
  EFFECT_FACTORY_RAW_AT[`${paramId}:${x}:${y}`] ?? FACTORY_RAW_BY_PARAM[paramId];

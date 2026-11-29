// What the unit holds, before anything writes it, at each channel processing address whose raw 0 the
// control package reads as an invalid response: a fake unit answers this there rather than 0, as the
// unit never holds 0 at these addresses. No test-runner import, so the E2E stub can take it too.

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

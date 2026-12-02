// The shared ratio ladder in display units, with the plan's finite INF representation.
import { nearestStopIndex, RATIO_STOPS_RAW } from "@urx/device-control/catalog";

/** The shared finite stops followed by INF:1. SSMCS stores the index into this ladder. */
export const COMP_RATIO_STEPS: readonly number[] = [...RATIO_STOPS_RAW.map((raw) => raw / 100), Infinity];

/** The finest spacing on the ladder, which is the one below 4.00:1. */
export const COMP_RATIO_FINEST_STEP = 0.05;

/** What a plan carries for the top stop on the CHANNEL COMP's ladder, where the SSMCS
 *  strip carries an index and this one carries ratio×100. The unit puts `INF:1` on `36`'s
 *  widest raw, 65535, so the plan holds that raw in the parameter's own unit and the
 *  encoders need no case of their own — the shape the GATE range's `-∞` notch already has,
 *  where a finite dB value one step below the floor stands for the device's own sentinel.
 *  A plan is JSON, which has no `Infinity` to carry instead. */
export const COMP_RATIO_INF = 655.35;

/** The stops the channel COMP offers, which are the shared ladder with its top stop written
 *  the way a plan can hold it. */
export const COMP_RATIO_CH_STEPS: readonly number[] = COMP_RATIO_STEPS.map((r) =>
  r === Infinity ? COMP_RATIO_INF : r,
);

/** The nearest stop to a value, as an index into a field's stop table. */
export function nearestStepIndex(steps: readonly number[], v: number): number {
  if (!Number.isFinite(v)) return 0;
  const finite = steps[steps.length - 1] === Infinity ? steps.slice(0, -1) : steps;
  return nearestStopIndex(finite, 1, v);
}

/** A compressor Ratio as the unit writes it: two decimals below 10:1 and one above,
 *  `INF:1` at the top of the ladder. The SSMCS strip's field fits three figures, so from
 *  100:1 up it drops the decimal place the channel COMP keeps. */
export function formatCompRatio(ratio: number, bank: "comp" | "ssmcs"): string {
  if (ratio === Infinity || ratio === COMP_RATIO_INF) return "INF:1";
  if (ratio < 10) return `${ratio.toFixed(2)}:1`;
  if (bank === "ssmcs" && ratio >= 100) return `${ratio.toFixed(0)}:1`;
  return `${ratio.toFixed(1)}:1`;
}

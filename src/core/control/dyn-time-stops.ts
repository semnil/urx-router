// Shared dynamics stops, converted to the plan's milliseconds.
import {
  ATTACK_STOPS_RAW as ATTACK_RAW,
  HOLD_STOPS_RAW as HOLD_RAW,
  RELEASE_STOPS_RAW as RELEASE_RAW,
  DUCKER_DECAY_STOPS_RAW as DUCKER_DECAY_RAW,
} from "@urx/device-control/catalog";

const inMs = (raw: readonly number[], perMs: number): readonly number[] => raw.map((r) => r / perMs);

/** The narrowest spacing between two neighbouring stops, in ms. */
const finestMs = (raw: readonly number[], perMs: number): number =>
  Math.min(...raw.slice(1).map((r, i) => r - raw[i])) / perMs;

/** Attack stops, in ms: GATE, COMP and DUCKER alike. */
export const DYN_ATTACK_STOPS_MS: readonly number[] = inMs(ATTACK_RAW, 1000);
export const DYN_ATTACK_FINEST_MS = finestMs(ATTACK_RAW, 1000);

/** GATE Hold stops, in ms. */
export const DYN_HOLD_STOPS_MS: readonly number[] = inMs(HOLD_RAW, 100);
export const DYN_HOLD_FINEST_MS = finestMs(HOLD_RAW, 100);

/** GATE Decay and COMP Release stops, in ms. */
export const DYN_RELEASE_STOPS_MS: readonly number[] = inMs(RELEASE_RAW, 10);
export const DYN_RELEASE_FINEST_MS = finestMs(RELEASE_RAW, 10);

/** DUCKER Decay stops, in ms. */
export const DUCKER_DECAY_STOPS_MS: readonly number[] = inMs(DUCKER_DECAY_RAW, 10);
export const DUCKER_DECAY_FINEST_MS = finestMs(DUCKER_DECAY_RAW, 10);

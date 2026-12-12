// The unit's LCD selection (param 762): the element its selection frame is on, and for a stereo
// channel the side it shows. The value packs `(block << 8) | index`, and the index runs along the
// individual-channel axis, so an element of two channels takes two slots and is named by the
// first. Block 0 is the mono channels, block 1 the stereo channels — a stereo channel at position
// p takes 2p for its L side and 2p + 1 for its R side — block 3 the FX channels, block 4 STEREO
// and STREAMING, block 5 the MIX buses.

import type { DeviceModel } from "../../models/types";
import type { JackSide } from "../plan";
import { SETTLE_TIMEOUT_MS } from "./settle";
import { stereoIndexMap } from "./translate";

const STEREO_BLOCK = 1;

/** The 762 value that selects `channelId` on the unit with `side` shown, or null for a node
 *  that is not one of the model's stereo channels. */
export function encodeStereoSide(model: DeviceModel, channelId: string, side: JackSide): number | null {
  const position = stereoIndexMap(model).get(channelId);
  if (position === undefined) return null;
  return (STEREO_BLOCK << 8) | (2 * position + (side === "R" ? 1 : 0));
}

/** The stereo channel and side a 762 value selects, or null for any other block and for a
 *  position the model has no stereo channel at. */
export function decodeLcdSelection(model: DeviceModel, raw: number): { channel: string; side: JackSide } | null {
  if (raw >> 8 !== STEREO_BLOCK) return null;
  const index = raw & 0xff;
  for (const [channel, position] of stereoIndexMap(model)) {
    if (position === index >> 1) return { channel, side: index & 1 ? "R" : "L" };
  }
  return null;
}

/** What a 762 value selects: a node of the plan, and the side shown where it is a stereo channel. */
export interface LcdElement {
  node: string;
  side: JackSide | null;
}

const MONO_BLOCK = 0;
const FX_BLOCK = 3;
const STEREO_BUS_BLOCK = 4;
const MIX_BLOCK = 5;

/** The nodes of the blocks other than the stereo channels, each at its index. */
function blockNodes(model: DeviceModel, block: number): readonly (string | null)[] {
  switch (block) {
    case MONO_BLOCK:
      return model.nodes.filter((n) => n.kind === "channel" && /^ch\d+$/.test(n.id)).map((n) => n.id);
    case FX_BLOCK:
      return ["bus.fx1", null, "bus.fx2"];
    case STEREO_BUS_BLOCK:
      return ["bus.stereo", null, "bus.stream"];
    case MIX_BLOCK:
      return ["bus.mix1", null, "bus.mix2"];
    default:
      return [];
  }
}

const BLOCKS = [MONO_BLOCK, FX_BLOCK, STEREO_BUS_BLOCK, MIX_BLOCK] as const;

/** The element a 762 value selects on `model`, or null for a value that names none of its
 *  channels or of the buses above. */
export function decodeLcdElement(model: DeviceModel, raw: number): LcdElement | null {
  const stereo = decodeLcdSelection(model, raw);
  if (stereo) return { node: stereo.channel, side: stereo.side };
  const node = blockNodes(model, raw >> 8)[raw & 0xff];
  return node && model.nodes.some((n) => n.id === node) ? { node, side: null } : null;
}

/** The 762 value that selects `node` on `model`, showing `side` where it is a stereo channel, or
 *  null for a node the selection does not name. */
export function encodeLcdElement(model: DeviceModel, node: string, side: JackSide): number | null {
  const stereo = encodeStereoSide(model, node, side);
  if (stereo !== null) return stereo;
  if (!model.nodes.some((n) => n.id === node)) return null;
  for (const block of BLOCKS) {
    const index = blockNodes(model, block).indexOf(node);
    if (index >= 0) return (block << 8) | index;
  }
  return null;
}

/**
 * The 762 values this app has written and the unit has not yet announced, oldest first. A
 * notify carrying one of them is the unit answering that write rather than a selection made
 * on the panel. An entry is kept for SETTLE_TIMEOUT_MS; the unit can leave a write
 * unannounced, so an entry nothing takes expires.
 *
 * `take` consumes the NEWEST entry carrying the value and every entry older than it, so a
 * stale earlier write cannot later swallow a genuine panel selection of the same value. The
 * clock is `Date.now()`, which vitest fakes by default, so the retention is testable.
 */
export class LcdEchoes {
  private q: Array<{ raw: number; at: number }> = [];

  note(raw: number): void {
    const now = Date.now();
    this.expire(now);
    this.q.push({ raw, at: now });
  }

  take(raw: number): boolean {
    this.expire(Date.now());
    let i = this.q.length - 1;
    while (i >= 0 && this.q[i].raw !== raw) i--;
    if (i >= 0) this.q.splice(0, i + 1);
    return i >= 0;
  }

  clear(): void {
    this.q = [];
  }

  private expire(now: number): void {
    let i = 0;
    while (i < this.q.length && this.q[i].at < now - SETTLE_TIMEOUT_MS) i++;
    if (i) this.q.splice(0, i);
  }
}

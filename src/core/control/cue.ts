// The unit's [CUE] flags, which the app holds outside the plan: the unit clears them at
// power-off and keeps them in no scene and no settings file, so a cue is state of the live
// session rather than of a routing plan. Nothing here is saved or undoable.
//
// Six strip kinds carry one, in two groups. The INPUT group is the mono channels, the stereo
// channels and the FX channels; the OUTPUT group is STEREO, the MIX buses and STREAMING.
// Cues within one group add up. A cue in the other group clears every cue of the group in use,
// and the output cues an input cue clears come back once the last input cue is turned off. The
// unit does not announce the flags it clears or puts back on a write over the link, and a panel
// press announces only some of them — so those rules are applied here, to every change from
// either side, rather than waited for. A STEREO-linked mono pair shares one flag: a cue on
// either member is a cue on both.
//
// That is the unit's Mix CUE. Under its other [CUE Mode], Last CUE, a cue turned on also
// replaces the other cues of its own group, so a group holds one cue at a time — the two groups
// still clear each other, and the one output cue an input cue cleared still comes back with the
// last input cue off. A switch of the mode turns every cue off.

import type { DeviceModel } from "../../models/types";
import { deviceWrite } from "./device-write";
import { deviceRead, RefusedReadingError } from "./device-read";
import { decodeSetting, type PackageSetting, type PackageValue } from "./package-setting";
import { PARAMS } from "./params";
import { addrKey, cueAddrOf, cueAddrs, cueModeSetting, cueSetting, type CueAddr, type CueGroup } from "./translate";
import { writeSettle } from "./settle";
import { LcdEchoes } from "./lcd-selection";

/** The unit's [CUE Mode]: the cues of a group together, or only the last one turned on. */
export type CueMode = "mix" | "last";

/** Where the unit keeps its [CUE Mode], as [paramId, x, y]. */
export const CUE_MODE_ADDR: [number, number, number] = [PARAMS.CUE_MODE.id, 0, 0];

/** The mode a raw value of the unit's stands for, and the raw a mode is written as. */
export const cueModeOf = (raw: number): CueMode => (raw !== 0 ? "last" : "mix");
export const cueModeRaw = (mode: CueMode): number => (mode === "last" ? 1 : 0);

/** Which strips are cued, kept by the unit's rules. `version` moves on every change, so a read
 *  that started before one can tell it no longer describes the state it would replace. */
export class CueSet {
  private cued = new Set<string>();
  // The output cues an input cue cleared, which the unit puts back once the last input cue is
  // turned off. Null when the unit holds none.
  private displaced: Set<string> | null = null;
  private ver = 0;
  private cueMode: CueMode = "mix";

  constructor(private readonly model: DeviceModel) {}

  get version(): number {
    return this.ver;
  }

  /** The unit's [CUE Mode], Mix CUE until a session has read it. */
  get mode(): CueMode {
    return this.cueMode;
  }

  /**
   * The mode as the unit holds it now. A switch turns every cue off, as the unit does when its
   * [CUE Mode] is switched, and forgets the output cues held to put back; the mode a read finds
   * the set already in changes nothing. True when the mode changed.
   */
  setMode(mode: CueMode): boolean {
    if (mode === this.cueMode) return false;
    this.cueMode = mode;
    this.cued.clear();
    this.displaced = null;
    this.ver++;
    return true;
  }

  has(node: string): boolean {
    return this.cued.has(node);
  }

  get size(): number {
    return this.cued.size;
  }

  /** The cued strips in board order. */
  nodes(): string[] {
    return cueAddrs(this.model)
      .filter((a) => this.cued.has(a.node))
      .map((a) => a.node);
  }

  /** The output strips the unit puts back once the last input cue is turned off, in board order. */
  restorable(): string[] {
    return cueAddrs(this.model)
      .filter((a) => this.displaced?.has(a.node))
      .map((a) => a.node);
  }

  /** The group the cued strips belong to, or null when nothing is cued. */
  group(): CueGroup | null {
    for (const a of cueAddrs(this.model)) if (this.cued.has(a.node)) return a.group;
    return null;
  }

  /**
   * One flag turned on or off, as the unit applies it. A cue in the other group clears every
   * cue of the group in use; the output cues an input cue clears come back, all of them, when
   * the last input cue is turned off, and a new output cue in the meantime forgets them. Input
   * cues never come back. Under Last CUE a cue turned on also replaces the other cues of its own
   * group. `partner` — the other member of a STEREO-linked mono pair — follows the flag it
   * shares. True when the set changed.
   */
  apply(node: string, on: boolean, partner?: string): boolean {
    const addr = cueAddrOf(this.model, node);
    if (!addr) return false;
    const before = this.key();
    const members = partner ? [node, partner] : [node];
    if (on) {
      if (addr.group === "input") {
        const outputs = this.inGroup("output");
        if (outputs.length) this.displaced = new Set(outputs);
      } else this.displaced = null;
      // Under Last CUE the group's own cues go as well: the one turned on is the one left.
      for (const a of cueAddrs(this.model))
        if (a.group !== addr.group || this.cueMode === "last") this.cued.delete(a.node);
      for (const m of members) this.cued.add(m);
    } else {
      for (const m of members) this.cued.delete(m);
      // An output cue turned off is not one the unit puts back: its panel's CLEAR CUE turns
      // every cue off, the outputs it holds included, and announces those in either order.
      if (addr.group === "output") this.displaced?.delete(node);
      if (addr.group === "input" && this.displaced?.size && !this.inGroup("input").length) {
        for (const n of this.displaced) this.cued.add(n);
        this.displaced = null;
      }
    }
    return this.changed(before);
  }

  /**
   * The whole set, as a read of the unit found it. True when the set changed. The read cannot
   * see which output cues the unit holds to put back, so they are kept while the read still
   * finds input cues and no output cue, and forgotten otherwise.
   */
  replace(nodes: Iterable<string>): boolean {
    const before = this.key();
    const known = new Set(cueAddrs(this.model).map((a) => a.node));
    this.cued = new Set([...nodes].filter((n) => known.has(n)));
    if (this.inGroup("output").length || !this.inGroup("input").length) this.displaced = null;
    return this.changed(before);
  }

  /** Forget every cue, and the output cues held to put back: the session that knew them ended. */
  clear(): boolean {
    this.displaced = null;
    return this.replace([]);
  }

  private inGroup(group: CueGroup): string[] {
    return cueAddrs(this.model)
      .filter((a) => a.group === group && this.cued.has(a.node))
      .map((a) => a.node);
  }

  private key(): string {
    return this.nodes().join(",");
  }

  private changed(before: string): boolean {
    if (this.key() === before) return false;
    this.ver++;
    return true;
  }
}

/**
 * The flag values this app has written and the unit has not yet announced, per address. A
 * notify carrying one of them is the unit answering that write rather than a press on its
 * panel. Each address keeps the retention and the newest-match rule `LcdEchoes` keeps for the
 * LCD selection.
 */
export class CueEchoes {
  private byAddr = new Map<string, LcdEchoes>();

  note(param: number, y: number, value: number): void {
    const key = `${param}:${y}`;
    let q = this.byAddr.get(key);
    if (!q) this.byAddr.set(key, (q = new LcdEchoes()));
    q.note(value);
  }

  take(param: number, y: number, value: number): boolean {
    return this.byAddr.get(`${param}:${y}`)?.take(value) ?? false;
  }

  /** Forget what is waited on at one address: the unit announced a value of its own there, so an
   *  answer to this app's writes that lands after it is the unit's newer state, not an echo. */
  drop(param: number, y: number): void {
    this.byAddr.delete(`${param}:${y}`);
  }

  clear(): void {
    this.byAddr.clear();
  }
}

/** A raw reader, standing in for the unit (a test's). */
type RawGet = (paramId: number, x: number, y: number) => Promise<number>;

/** `setting` at `paramId`/`x`/`y` read through the control package — from the unit, or decoded with the package's
 *  codec from what `get` answers — strictly: a raw the package reads as an invalid response fails the read. */
async function readStrictly(
  setting: PackageSetting,
  paramId: number,
  x: number,
  y: number,
  get?: RawGet,
): Promise<PackageValue> {
  if (!get) return deviceRead(setting, paramId, x, y);
  const raw = await get(paramId, x, y);
  const value = decodeSetting(setting, raw);
  if (value === undefined) throw new RefusedReadingError(raw, `broker-bad-response: ${paramId}:${x}:${y}`);
  return value;
}

/** The [CUE Mode] an announced raw value stands for by the control package's codec, or null for one it refuses. */
export function cueModeOfNotify(model: Pick<DeviceModel, "id">, raw: number): CueMode | null {
  const value = decodeSetting(cueModeSetting(model), raw);
  return value === "last" ? "last" : value === "mix" ? "mix" : null;
}

/** Whether an announced raw value of a [CUE] flag is one the control package reads (a switch's 0 or 1). */
export const cueFlagOfNotify = (model: Pick<DeviceModel, "id">, addr: CueAddr, raw: number): boolean | null => {
  const value = decodeSetting(cueSetting(model, addr), raw);
  return typeof value === "boolean" ? value : null;
};

/** Read the unit's [CUE Mode] through the control package, strictly. The caller must have connected first. */
export async function readCueMode(model: Pick<DeviceModel, "id">, get?: RawGet): Promise<CueMode> {
  return (await readStrictly(cueModeSetting(model), ...CUE_MODE_ADDR, get)) === "last" ? "last" : "mix";
}

/** Write the unit's [CUE Mode] through the control package, resolving once the unit has announced
 *  it — or once the settle window has passed, for a write of the mode it already holds. The unit
 *  turns every cue off with the switch and announces none of those flags, so the caller reads the
 *  flags back behind this. The caller must have connected first. */
export async function writeCueMode(model: Pick<DeviceModel, "id">, mode: CueMode): Promise<void> {
  const [param, x, y] = CUE_MODE_ADDR;
  const mark = writeSettle.mark();
  await deviceWrite({ paramId: param, x, y, setting: cueModeSetting(model) }, cueModeRaw(mode));
  await writeSettle.settle(new Map([[addrKey(param, x, y), mark]]));
}

/** Read every cue flag of the model from the unit, through the control package, strictly. The caller must have
 *  connected first. Rejects when a read fails or the package refuses a flag's value, so a partial answer is never
 *  taken for the unit's state. */
export async function readCues(model: DeviceModel, get?: RawGet): Promise<string[]> {
  const out: string[] = [];
  for (const a of cueAddrs(model))
    if ((await readStrictly(cueSetting(model, a), a.param, 0, a.y, get)) === true) out.push(a.node);
  return out;
}

/** Write one strip's flag through the control package, resolving once the unit has announced it — or
 *  once the settle window has passed, for a write that changed nothing and so is announced by
 *  nothing. The unit acks a write before the flag is readable, and the flags it clears or puts back
 *  with it become readable with that announcement, so a read of the flags taken after this resolves
 *  answers what the write left. The caller must have connected first. */
export async function writeCueFlag(model: Pick<DeviceModel, "id">, addr: CueAddr, on: boolean): Promise<void> {
  const mark = writeSettle.mark();
  await deviceWrite({ paramId: addr.param, x: 0, y: addr.y, setting: cueSetting(model, addr) }, on ? 1 : 0);
  await writeSettle.settle(new Map([[addrKey(addr.param, 0, addr.y), mark]]));
}

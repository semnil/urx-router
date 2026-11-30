// Reversible plan patches: the unit of undo / redo.
//
// This file is a second encoding of the `Plan` interface. A field that reaches
// the plan without reaching the differ is an edit the user cannot undo, and
// nothing at runtime would say so. Two guards stand in for that: HISTORY_FIELDS
// is a mapped type over `keyof Plan`, so tsc fails when a field is added, and
// plan-history.contract.test.ts drives one real mutation per table entry through
// diff -> apply -> invert, so a table entry the differ does not actually read
// fails too.
//
// A patch is a diff, not a snapshot, and its entries are keyed as finely as the
// edit funnels write: per node-parameter key, per wire, per record entry. That is
// load-bearing rather than tidy. While Live sync is up, device-side operations
// land in the same plan object outside any edit funnel (follow's applyDirect), so
// a whole-plan restore would rewind an untouched channel the operator had just
// moved on the hardware, and the next live flush would write that stale value
// back over them. An inverse patch only ever writes the keys the app authored.
//
// Entries within one patch are independent by construction (one per field + key),
// so apply order does not matter and inverting only swaps each entry's direction.

import { isPlainRecord, type NodePos, type Plan, type PlanConnection } from "./plan";
import { parseRef } from "../models/types";

/** How one Plan field takes part in a patch. Documentation and a tsc trip-wire:
 *  the differ below names its fields explicitly, and the contract test fails when
 *  a table entry is not actually diffed. */
type Strategy =
  /** Identifies the document, never patched: a change means the history is void. */
  | "document"
  /** A single comparable value, carried whole. */
  | "scalar"
  /** A string array with set semantics, carried whole (order is not meaning). */
  | "stringSet"
  /** Record keyed by node id whose values the funnels replace wholesale. */
  | "recordSlot"
  /** Record keyed by node id, diffed per key of the value record. */
  | "recordKeys"
  /** The connection array, keyed by (from, to). */
  | "wires";

export const HISTORY_FIELDS: { [K in Exclude<keyof Plan, TransientField>]: Strategy } = {
  modelId: "document",
  sampleRate: "scalar",
  positions: "recordSlot",
  connections: "wires",
  nodeParams: "recordKeys",
  nodeNames: "recordSlot",
  nodeColors: "recordSlot",
  hidden: "stringSet",
  notes: "recordSlot",
  noteCollapsed: "stringSet",
};

/** Presence plus value. A tag rather than `value: undefined`, because the two are
 *  distinct plan states: `'gain' in np` stays true after structuredClone of an
 *  explicit undefined, and scene-scope.ts branches on Object.keys().length, so a
 *  resurrected husk changes what a scene-scoped save writes. */
export type Slot<V> = { present: false } | { present: true; value: V };

/** Per-key slots inside one NodeParams / ConnParams record. */
export type KeySlots = Record<string, Slot<unknown>>;

/** A wire's presence plus the index it held, so undoing a delete puts it back
 *  where it was rather than at the tail: the array's order is the wires' draw
 *  order and the order a saved plan serializes in. */
export type WireSlot = { present: false } | { present: true; value: PlanConnection; at: number };

export type PlanPatchEntry =
  | { field: "sampleRate"; before: number; after: number }
  | { field: "hidden" | "noteCollapsed"; before: string[]; after: string[] }
  | { field: "nodeNames" | "nodeColors" | "notes"; key: string; before: Slot<string>; after: Slot<string> }
  | { field: "positions"; key: string; before: Slot<NodePos>; after: Slot<NodePos> }
  | { field: "nodeParams"; key: string; before: KeySlots; after: KeySlots }
  | { field: "connections"; key: string; before: WireSlot; after: WireSlot }
  | { field: "connParams"; key: string; before: KeySlots; after: KeySlots }
  /** Whole-array fallback, emitted only when a plan holds two wires under one
   *  (from, to) — the keyed diff cannot address them apart, and dropping one would
   *  be an edit that silently cannot be undone. Unreachable through the UI. */
  | { field: "connectionsAll"; before: PlanConnection[]; after: PlanConnection[] };

export type PlanPatch = PlanPatchEntry[];

export type PatchField = PlanPatchEntry["field"];

/** What a patch names, derived without applying it. `fields` drives the reflect and
 *  the sample-rate refusal; `nodes` — the node ids its keys carry, both ends of a
 *  wire — names the subject on the status line when a patch touched exactly one. */
export interface PatchTouch {
  fields: Set<PatchField>;
  nodes: Set<string>;
}

/** How many undo entries are kept. Patches hold one gesture's keys, so the cap
 *  bounds an unbounded session rather than relieving memory pressure. */
export const MAX_ENTRIES = 100;

// A ref is "nodeId:portId", so NUL cannot occur in either half of a wire key.
//
// Nothing in this module enforces that, and which module does is the part worth
// knowing: `deserialize` accepts any string for a wire's `from`/`to`, and what refuses
// one carrying a NUL is the load funnel two files away — such a ref matches no routing
// rule, so `planProblems` reports `noRule` and the document never opens. The invariant
// is real and held elsewhere, which is why nothing that SPLITS a key may rest on it to
// be correct: the two splitters below feed a label and a node-id set, and the one place
// that used to re-derive a wire from its key in order to MUTATE the plan no longer does
// — it splices the index it already holds.
const WIRE_SEP = "\u0000";

/** A contest key with its wire join undone, for anything that SHOWS one.
 *
 *  The join is this module's encoding and the separator is a NUL: invisible on screen,
 *  where it runs the two refs together, and illegal in a saved document. Exported as a
 *  renderer rather than as the separator so the encoding stays known in one place — a
 *  caller handed the constant has to remember to undo it, and the one that forgets
 *  produces a report with a control character in it and no error anywhere. */
export function readableContestKey(key: string): string {
  return key.replaceAll(WIRE_SEP, " -> ");
}

/** Whether one of the labels `dropAuthored` reports names a wire rather than a value.
 *  Exported so a caller that tells one hold from another asks the encoding rather than
 *  re-spelling the field name it leads with. */
export function isConnectionLabel(label: string): boolean {
  return label.startsWith("connections ") || label.startsWith("connParams ");
}

function wireKey(from: string, to: string): string {
  return `${from}${WIRE_SEP}${to}`;
}

/** The node ids a wire key names (source node, destination node). */
function wireNodes(key: string): string[] {
  return key
    .split(WIRE_SEP)
    .filter((ref) => ref.length > 0)
    .map((ref) => parseRef(ref).nodeId);
}

/** The Plan fields that are not undoable state: transient provenance, never serialized,
 *  and re-established by the funnel that writes rather than restored by a patch. Named
 *  once so the differ, its contract test and the clone above cannot disagree about which
 *  fields they are. */
export type TransientField = "unreadNodes" | "paramSource";

/** A clone of the plan's undoable state — everything except the transient device
 *  provenance, which is a Set, is never serialized, and only ever enters the plan
 *  through a readback rather than an edit. Rest-spread rather than a field list,
 *  so a field added to Plan reaches the baseline even before it reaches the differ. */
export function clonePlanState(plan: Plan): Plan {
  const { unreadNodes: _unread, paramSource: _source, ...state } = plan;
  return structuredClone(state) as Plan;
}

// Structural equality over plan values. Hole-aware and own-key-aware, because both
// distinctions are real here: eqBands is written by index and stays sparse (a
// readback fills only the bands it read), and an explicit undefined key survives
// structuredClone while JSON.stringify drops it — so stringify would call a husk
// and a clean record equal. NaN compares equal to itself so a non-finite value
// (which the plan loader drops, but which a live edit could in principle produce)
// cannot make every commit report a change forever.
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const arrA = Array.isArray(a);
  if (arrA !== Array.isArray(b)) return false;
  if (arrA) {
    const x = a as unknown[];
    const y = b as unknown[];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) {
      if (i in x !== i in y) return false;
      if (!deepEqual(x[i], y[i])) return false;
    }
    return true;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const keys = Object.keys(x);
  if (keys.length !== Object.keys(y).length) return false;
  for (const k of keys) {
    if (!Object.hasOwn(y, k)) return false;
    if (!deepEqual(x[k], y[k])) return false;
  }
  return true;
}

/** A slot for a value that is going into a patch — cloned here, and only here, so
 *  the entry cannot alias the plan it came from. Comparison never calls this: a diff
 *  over a plan that did not change would otherwise clone every value in it. */
function slotOf<V>(rec: Record<string, V> | undefined, key: string): Slot<V> {
  if (!rec || !Object.hasOwn(rec, key)) return { present: false };
  return { present: true, value: structuredClone(rec[key]) };
}

type AnyRecord = Record<string, unknown> | undefined;

/** Whether two records hold the same value under `key`, presence included. */
function sameAt(before: AnyRecord, after: AnyRecord, key: string): boolean {
  const inBefore = before !== undefined && Object.hasOwn(before, key);
  const inAfter = after !== undefined && Object.hasOwn(after, key);
  if (!inBefore || !inAfter) return inBefore === inAfter;
  return deepEqual(before![key], after![key]);
}

/** Every key either record holds, `after` first so the common case walks one array
 *  and adds nothing. */
function unionKeys(before: AnyRecord, after: AnyRecord): string[] {
  const afterKeys = after ? Object.keys(after) : [];
  if (!before) return afterKeys;
  const keys = afterKeys.slice();
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after ?? {}, key)) keys.push(key);
  }
  return keys;
}

/** Per-key slots for the keys that differ between two value records; null when
 *  they hold the same keys with the same values. */
function diffKeys(before: AnyRecord, after: AnyRecord): [KeySlots, KeySlots] | null {
  const b: KeySlots = {};
  const a: KeySlots = {};
  let changed = false;
  for (const key of unionKeys(before, after)) {
    if (sameAt(before, after, key)) continue;
    b[key] = slotOf(before, key);
    a[key] = slotOf(after, key);
    changed = true;
  }
  return changed ? [b, a] : null;
}

/** Every LEAF two group values differ at, keyed by the path to it — the sub-keys joined
 *  the way a contest name joins its own parts, so a caller matching one against an
 *  authored name never has to know how deep the field sat.
 *
 *  Descends as far as the two sides stay groups of the same kind. Stopping at the first
 *  one made `fxEffect.params` a single contested key, so the app moving one of its fields
 *  and the device moving another were one key and the app won both: a device's reverb
 *  room size read during an edit to the reverb time was thrown away with it. The
 *  same shape is in the SSMCS bank's comp / sc / eq sections and in eqBands, whose bands
 *  are objects inside an array. */
function diffLeaves(before: AnyRecord, after: AnyRecord, prefix = ""): [KeySlots, KeySlots] | null {
  const b: KeySlots = {};
  const a: KeySlots = {};
  let changed = false;
  for (const key of unionKeys(before, after)) {
    if (sameAt(before, after, key)) continue;
    const path = prefix ? contestName(prefix, key) : key;
    const bs = slotOf(before, key);
    const as = slotOf(after, key);
    const deeper =
      bs.present && as.present && sameKindGroup(bs.value, as.value)
        ? diffLeaves(bs.value as AnyRecord, as.value as AnyRecord, path)
        : null;
    if (deeper) {
      Object.assign(b, deeper[0]);
      Object.assign(a, deeper[1]);
    } else {
      b[path] = bs;
      a[path] = as;
    }
    changed = true;
  }
  return changed ? [b, a] : null;
}

/** A leaf path resolved against a live value: the record that directly holds the leaf,
 *  and the leaf's own key. `parent` is undefined when the path runs through something
 *  that is not there, which every caller reads as "the plan does not hold this". */
function atPath(rec: AnyRecord, path: string): { parent: AnyRecord; key: string } {
  const parts = path.split(WIRE_SEP);
  const key = parts[parts.length - 1];
  let cur: unknown = rec;
  for (const part of parts.slice(0, -1)) {
    if (typeof cur !== "object" || cur === null) return { parent: undefined, key };
    cur = (cur as Record<string, unknown>)[part];
  }
  return { parent: typeof cur === "object" && cur !== null ? (cur as Record<string, unknown>) : undefined, key };
}

/** Whether both values are records, or both arrays — something the contest can descend
 *  into. A group replaced by an array of the same keys is a shape change, not a per-field
 *  edit. */
function sameKindGroup(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  return Array.isArray(a) === Array.isArray(b);
}

/** The sub-keys that differ inside one nested NodeParams / ConnParams value (comp,
 *  gate, eqBands, …), or null when the pair is not two groups of the same kind — a
 *  scalar, or a key that appeared or disappeared, which is contested whole. */
function groupSubKeys(before: Slot<unknown> | undefined, after: Slot<unknown> | undefined): string[] | null {
  if (!before?.present || !after?.present) return null;
  if (!sameKindGroup(before.value, after.value)) return null;
  const sub = diffLeaves(before.value as AnyRecord, after.value as AnyRecord);
  return sub ? Object.keys(sub[0]) : null;
}

/** Slot entries for one node-id-keyed record (positions / names / colors / notes). */
function diffRecordSlots(
  field: "positions" | "nodeNames" | "nodeColors" | "notes",
  before: AnyRecord,
  after: AnyRecord,
  out: PlanPatch,
): void {
  for (const id of unionKeys(before, after)) {
    if (sameAt(before, after, id)) continue;
    // NodePos and string share the same presence handling; the union is
    // discriminated by `field` for the consumer, not here.
    out.push({ field, key: id, before: slotOf(before, id), after: slotOf(after, id) } as PlanPatchEntry);
  }
}

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const seen = new Set(a);
  return b.every((v) => seen.has(v));
}

/** Index the connection array by (from, to), keeping each wire's position; null
 *  when a side holds two wires under one key, which the keyed diff cannot address
 *  apart. */
function indexWires(conns: PlanConnection[]): Map<string, { conn: PlanConnection; at: number }> | null {
  const out = new Map<string, { conn: PlanConnection; at: number }>();
  for (const [at, conn] of conns.entries()) {
    const key = wireKey(conn.from, conn.to);
    if (out.has(key)) return null;
    out.set(key, { conn, at });
  }
  return out;
}

function wireSlot(hit: { conn: PlanConnection; at: number } | undefined): WireSlot {
  return hit ? { present: true, value: structuredClone(hit.conn), at: hit.at } : { present: false };
}

function diffWires(before: PlanConnection[], after: PlanConnection[], out: PlanPatch): void {
  const b = indexWires(before);
  const a = indexWires(after);
  if (!b || !a) {
    if (!deepEqual(before, after)) {
      out.push({ field: "connectionsAll", before: structuredClone(before), after: structuredClone(after) });
    }
    return;
  }
  for (const key of new Set([...b.keys(), ...a.keys()])) {
    const bh = b.get(key);
    const ah = a.get(key);
    // A presence change, or a kind change (kind is a function of (from, to) in the
    // routing rules, so only a hand-authored plan gets here), or a change of the halves the
    // wire feeds (`lanes`, which belong to the wire's shape rather than to its params)
    // replaces the wire whole, which covers a params change in the same entry.
    if (!bh || !ah || bh.conn.kind !== ah.conn.kind || !deepEqual(bh.conn.lanes, ah.conn.lanes)) {
      out.push({ field: "connections", key, before: wireSlot(bh), after: wireSlot(ah) });
      continue;
    }
    const slots = diffKeys(bh.conn.params as AnyRecord, ah.conn.params as AnyRecord);
    if (slots) out.push({ field: "connParams", key, before: slots[0], after: slots[1] });
  }
}

/** The minimal patch taking `before` to `after`; empty when they hold the same
 *  undoable state. A model change yields an empty patch: the two are different
 *  documents, and the caller resets the history rather than patching across them. */
export function diffPlans(before: Plan, after: Plan): PlanPatch {
  if (before.modelId !== after.modelId) return [];
  const out: PlanPatch = [];
  if (before.sampleRate !== after.sampleRate) {
    out.push({ field: "sampleRate", before: before.sampleRate, after: after.sampleRate });
  }
  for (const field of ["hidden", "noteCollapsed"] as const) {
    if (!sameStringSet(before[field], after[field])) {
      out.push({ field, before: [...before[field]], after: [...after[field]] });
    }
  }
  diffRecordSlots("positions", before.positions, after.positions, out);
  diffRecordSlots("nodeNames", before.nodeNames, after.nodeNames, out);
  diffRecordSlots("nodeColors", before.nodeColors, after.nodeColors, out);
  diffRecordSlots("notes", before.notes, after.notes, out);
  const bp = before.nodeParams ?? {};
  const ap = after.nodeParams ?? {};
  for (const id of new Set([...Object.keys(bp), ...Object.keys(ap)])) {
    const slots = diffKeys(bp[id] as AnyRecord, ap[id] as AnyRecord);
    if (slots) out.push({ field: "nodeParams", key: id, before: slots[0], after: slots[1] });
  }
  diffWires(before.connections, after.connections, out);
  return out;
}

/** The patch that undoes `patch`. Entries are independent, so only each entry's
 *  direction is swapped. */
export function invertPatch(patch: PlanPatch): PlanPatch {
  return patch.map((e) => ({ ...e, before: e.after, after: e.before }) as PlanPatchEntry);
}

export function patchTouch(patch: PlanPatch): PatchTouch {
  const fields = new Set<PatchField>();
  const nodes = new Set<string>();
  for (const e of patch) {
    fields.add(e.field);
    switch (e.field) {
      case "connections":
      case "connParams":
        for (const id of wireNodes(e.key)) nodes.add(id);
        break;
      case "connectionsAll":
        for (const c of [...e.before, ...e.after]) {
          nodes.add(parseRef(c.from).nodeId);
          nodes.add(parseRef(c.to).nodeId);
        }
        break;
      case "sampleRate":
      case "hidden":
      case "noteCollapsed":
        break;
      default:
        nodes.add(e.key);
    }
  }
  return { fields, nodes };
}

/** Write the patch's `after` side onto the plan, mutating it in place — the plan
 *  object is never replaced, because the graph, the console strips, the inspector
 *  closures and the MIDI bindings all hold the reference they were built with.
 *  Returns the entries whose target was not where the patch expected it (a wire
 *  removed since); each was applied by a fallback or skipped. */
export function applyPatch(plan: Plan, patch: PlanPatch): string[] {
  const missing: string[] = [];
  for (const e of patch) {
    switch (e.field) {
      case "sampleRate":
        plan.sampleRate = e.after;
        break;
      case "hidden":
      case "noteCollapsed":
        plan[e.field] = [...e.after];
        break;
      case "positions":
      case "nodeNames":
      case "nodeColors":
      case "notes": {
        const rec = plan[e.field] as Record<string, unknown>;
        if (e.after.present) rec[e.key] = structuredClone(e.after.value);
        else delete rec[e.key];
        break;
      }
      case "nodeParams": {
        const np = (plan.nodeParams[e.key] ??= {}) as Record<string, unknown>;
        applySlots(np, e.after);
        // An entry left empty is dropped rather than kept as a husk: absence is the
        // documented "use the device default" state, and a husk changes what a
        // scene-scoped save writes.
        if (!Object.keys(np).length) delete plan.nodeParams[e.key];
        break;
      }
      case "connections": {
        const found = plan.connections.findIndex((c) => wireKey(c.from, c.to) === e.key);
        if (!e.after.present) {
          if (found < 0) missing.push(`connections ${e.key}`);
          // Removed at the index just found, rather than by re-splitting the key back
          // into refs. The split is correct only while no ref can contain a NUL, and
          // that rests on a refusal implemented two modules away (`planProblems` finds
          // no rule for such a ref, so the document never loads) — a guard this file
          // cannot see and does not state. Re-deriving what it already holds buys
          // nothing, and would silently remove nothing if that guard ever moved.
          else plan.connections.splice(found, 1);
          break;
        }
        // Re-created at the index it held, so the wires' draw order and a saved
        // plan's array order come back unchanged. A wire still present is replaced
        // where it sits, since the array may have shifted around it since.
        const wire = structuredClone(e.after.value);
        if (found >= 0) plan.connections[found] = wire;
        else plan.connections.splice(Math.min(e.after.at, plan.connections.length), 0, wire);
        break;
      }
      case "connParams": {
        const conn = plan.connections.find((c) => wireKey(c.from, c.to) === e.key);
        if (!conn) {
          missing.push(`connParams ${e.key}`);
          break;
        }
        const params = (conn.params ??= {}) as Record<string, unknown>;
        applySlots(params, e.after);
        if (!Object.keys(params).length) delete conn.params;
        break;
      }
      case "connectionsAll":
        plan.connections = structuredClone(e.after);
        break;
    }
  }
  return missing;
}

function applySlots(rec: Record<string, unknown>, slots: KeySlots): void {
  for (const [path, slot] of Object.entries(slots)) {
    // A top-level key carries no separator, so it resolves to `rec` itself; a leaf path
    // walks to the record that holds it. A path whose way is not there writes nothing —
    // `slotHolds` refused it already, and creating the branch would put a value into a
    // shape the plan does not have.
    const { parent, key } = atPath(rec, path);
    if (!parent) continue;
    if (slot.present) parent[key] = structuredClone(slot.value);
    else delete parent[key];
  }
}

/** Whether two slots describe the same value, presence included. */
function sameSlot(a: Slot<unknown>, b: Slot<unknown>): boolean {
  if (a.present !== b.present) return false;
  return !a.present || !b.present || deepEqual(a.value, b.value);
}

/** Whether `rec[key]` is what the slot describes, presence included — one key's worth
 *  of the context a patch was computed against. */
function slotHolds(rec: AnyRecord, path: string, slot: Slot<unknown>): boolean {
  const { parent, key } = rec === undefined ? { parent: undefined, key: path } : atPath(rec, path);
  const present = parent !== undefined && Object.hasOwn(parent, key);
  if (!present || !slot.present) return present === slot.present;
  return deepEqual(parent![key], slot.value);
}

/** The part of one nested group value (comp, gate, eqBands, …) the plan still holds the
 *  patch's `before` side of, merged over what the plan holds now — or null when nothing
 *  of it survives, or the key is not a group on both sides.
 *
 *  A whole-value check bottoms out at the top-level NodeParams key, which is coarser
 *  than the edits it arbitrates: the app moving COMP ATTACK and the device moving COMP
 *  RELEASE are one contested key, so the app would win the whole group and the next
 *  flush would actively revert the device's own sibling on the unit. Re-running the
 *  same slot contest one level down settles each field with its own author. Sparse
 *  arrays are why this reuses diffKeys / applySlots rather than a fresh walk: eqBands
 *  is written by index and a readback fills only the bands it read, and both are
 *  hole-aware. */
function narrowGroup(current: unknown, before: Slot<unknown>, after: Slot<unknown> | undefined): Slot<unknown> | null {
  if (!before.present || !after?.present) return null;
  if (!sameKindGroup(current, before.value) || !sameKindGroup(current, after.value)) return null;
  const sub = diffLeaves(before.value as AnyRecord, after.value as AnyRecord);
  if (!sub) return null;
  const keep: KeySlots = {};
  let any = false;
  for (const [key, slot] of Object.entries(sub[0])) {
    if (!slotHolds(current as AnyRecord, key, slot)) continue;
    keep[key] = sub[1][key];
    any = true;
  }
  if (!any) return null;
  const merged = structuredClone(current) as Record<string, unknown>;
  applySlots(merged, keep);
  return { present: true, value: merged };
}

/**
 * Fold what a device read authored into one entry already on a stack, in place.
 *
 * Both sides of the entry are what applying it would put back — the `before` an undo writes,
 * the `after` a redo does — and `p` is the read's own entry for the same field and key. A
 * nested leaf BOTH sides hold what the read measured from is one the gesture did not touch
 * and the device has since corrected, so both sides take the read's own value there. Anything
 * either side moves is the gesture's and stays the operator's, and a whole field is never
 * folded at all.
 */
function foldAuthored(e: PlanPatchEntry, p: PlanPatchEntry): void {
  // The params records and nothing else. Every other field a patch carries is whole, and a
  // whole field is in a patch because the gesture moved it — there is no sibling beside it
  // for a read to have authored, and an undo of a rename putting the name back is what an
  // undo IS.
  if (e.field !== "nodeParams" && e.field !== "connParams") return;
  if (p.field !== e.field || p.key !== e.key) return;
  foldUntouched(e.before, e.after, p.before, p.after);
}

/**
 * Per key of one params record: the LEAVES of a nested group that the entry does not move and
 * the read does — the same contest one level down that the merge itself runs, since the app
 * moving one field of a group and the device moving another is two authors and not one key.
 *
 * BOTH sides have to hold what the read measured from, and that is the whole of what says the
 * gesture did not touch the leaf. A read measures from the plan as it stands, which is
 * whatever the last gesture left — so its own `before` equals that gesture's `after`, and one
 * side is no evidence at all: asking only the side being applied took the operator's own
 * chosen value out of a redo, and their own starting value out of the undo one entry deeper,
 * wherever a value they had passed through happened to be the one the read measured from.
 */
function foldUntouched(before: KeySlots, after: KeySlots, was: KeySlots, now: KeySlots): void {
  for (const [key, wasSlot] of Object.entries(was)) {
    const nowSlot = now[key];
    const mineBefore = before[key];
    const mineAfter = after[key];
    if (!wasSlot.present || !nowSlot?.present || !mineBefore?.present || !mineAfter?.present) continue;
    if (!sameKindGroup(mineBefore.value, wasSlot.value) || !sameKindGroup(mineAfter.value, wasSlot.value)) continue;
    const read = diffLeaves(wasSlot.value as AnyRecord, nowSlot.value as AnyRecord);
    if (!read) continue;
    const keep: KeySlots = {};
    let any = false;
    for (const [path, slot] of Object.entries(read[1])) {
      const from = read[0][path];
      if (from === undefined) continue;
      if (!slotHolds(mineBefore.value as AnyRecord, path, from)) continue;
      if (!slotHolds(mineAfter.value as AnyRecord, path, from)) continue;
      keep[path] = slot;
      any = true;
    }
    if (!any) continue;
    const nextBefore = structuredClone(mineBefore.value) as Record<string, unknown>;
    const nextAfter = structuredClone(mineAfter.value) as Record<string, unknown>;
    applySlots(nextBefore, keep);
    applySlots(nextAfter, keep);
    before[key] = { present: true, value: nextBefore };
    after[key] = { present: true, value: nextAfter };
  }
}

/** The part of `e` whose `before` side `plan` still holds: the whole entry, a subset of
 *  its keys, or nothing. Where the two disagree the plan's value was authored after the
 *  patch was taken, and that authorship is what the caller must not overwrite. */
function entryInContext(plan: Plan, e: PlanPatchEntry): PlanPatchEntry | null {
  switch (e.field) {
    case "sampleRate":
      return plan.sampleRate === e.before ? e : null;
    case "hidden":
    case "noteCollapsed":
      return sameStringSet(plan[e.field], e.before) ? e : null;
    case "positions":
    case "nodeNames":
    case "nodeColors":
    case "notes":
      return slotHolds(plan[e.field] as AnyRecord, e.key, e.before) ? e : null;
    case "nodeParams":
    case "connParams": {
      const rec = (
        e.field === "nodeParams"
          ? plan.nodeParams[e.key]
          : plan.connections.find((c) => wireKey(c.from, c.to) === e.key)?.params
      ) as AnyRecord;
      const before: KeySlots = {};
      const after: KeySlots = {};
      let any = false;
      // diffKeys writes both sides for every differing key, so `after` has whatever
      // `before` has.
      for (const [key, slot] of Object.entries(e.before)) {
        if (slotHolds(rec, key, slot)) {
          before[key] = slot;
          after[key] = e.after[key];
          any = true;
          continue;
        }
        // The plan moved this key since the patch was taken — but a nested group can
        // have been moved by both sides in different fields, so the contest re-runs
        // one level down. The key stays OUT of `before`: it was not held whole, and
        // that is what makes the caller name it as contested rather than pass a
        // partly-written group off as fully applied.
        const narrowed = narrowGroup(rec?.[key], slot, e.after[key]);
        if (!narrowed) continue;
        after[key] = narrowed;
        any = true;
      }
      return any ? ({ ...e, before, after } as PlanPatchEntry) : null;
    }
    case "connections": {
      const hit = plan.connections.find((c) => wireKey(c.from, c.to) === e.key);
      const holds = e.before.present ? hit !== undefined && deepEqual(hit, e.before.value) : hit === undefined;
      return holds ? e : null;
    }
    case "connectionsAll":
      return deepEqual(plan.connections, e.before) ? e : null;
  }
}

/** The keys of `e` that `part` — its in-context subset, or null for none of it — left
 *  out. nodeParams / connParams are named key by key, since they are the two fields
 *  that narrow to a subset and a caller cannot otherwise tell a partly-applied entry
 *  from a rejected one; every other field is all or nothing. A group applied only in
 *  part is named here too, since part of it really was left to the plan's own value. */
function outOfContextKeys(e: PlanPatchEntry, part: PlanPatchEntry | null): string[] {
  const label = "key" in e ? `${e.field} ${e.key}` : e.field;
  if (e.field !== "nodeParams" && e.field !== "connParams") return part ? [] : [label];
  const kept = part ? (part as { before: KeySlots }).before : {};
  return Object.keys(e.before)
    .filter((k) => !(k in kept))
    .map((k) => `${label}.${k}`);
}

/** The labels `applyPatchInContext` and `dropAuthored` give the keys of `patch`, every key of
 *  it — so a caller can take a key it has since placed out of a list of ones left alone. */
export function patchLabels(patch: PlanPatch): string[] {
  return patch.flatMap((e) => outOfContextKeys(e, null));
}

/** Write only the keys of `patch` whose `before` side the target still holds, and
 *  return what was not written: applyPatch's own report (a target that has since gone)
 *  plus every key left alone because the plan no longer holds the `before` side the
 *  patch was computed against. The latter is not a failure — preserving that later
 *  authorship is what this function exists to do — but it IS the contest a device
 *  read's caller reports, so it is named rather than swallowed. */
export function applyPatchInContext(plan: Plan, patch: PlanPatch): string[] {
  const scoped: PlanPatch = [];
  const moved: string[] = [];
  for (const e of patch) {
    const part = entryInContext(plan, e);
    if (part) scoped.push(part);
    if (part !== e) moved.push(...outOfContextKeys(e, part));
  }
  return [...applyPatch(plan, scoped), ...moved];
}

// The name one contested piece of a patch goes by. NUL-joined for the same reason a
// wire key is: a node id carries dots (bus.stereo), so a printable separator would let
// two different pieces spell the same name.
function contestName(...parts: string[]): string {
  return parts.join(WIRE_SEP);
}

/** The node whose name a contest name is, or undefined for any other. */
export function nodeOfNameContest(name: string): string | undefined {
  const prefix = contestName("nodeNames", "");
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : undefined;
}

/** The name `dropAuthored` matches a nodeParams sub-key by. Exported so a caller that
 *  arbitrates one — a device read holding a key it must not adopt — spells it the way
 *  the witness and the merge already do, rather than rebuilding the separator. */
export function nodeParamContestKey(nodeId: string, param: string, sub?: string): string {
  return sub === undefined ? contestName("nodeParams", nodeId, param) : contestName("nodeParams", nodeId, param, sub);
}

/** The same, from a dotted path: `"osc"` names the whole group, `"osc.on"` one field of
 *  it. The distinction is the difference between keeping a value and throwing one away —
 *  every funnel that edits a nested group REBUILDS it, writing one field and copying the
 *  rest, so naming the group claims the siblings too and a device read in flight loses
 *  its answer for all of them: with the group named, a device's OSC frequency read
 *  during an OSC ON toggle is thrown away with the toggle's own key; with the field
 *  named, it lands. */
/** Every leaf of a parameter record, by the dotted path {@link nodeParamContestPath} takes
 *  — array indices included, since the differ names one as a path segment too. Callers that
 *  record something PER PARAMETER (where a value came from) need the same granularity and
 *  the same spelling as the differ, or the two cannot be joined. */
export function walkParamLeaves(value: unknown, at: (path: string) => void, path: string[] = []): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => walkParamLeaves(v, at, [...path, String(i)]));
    return;
  }
  if (isPlainRecord(value)) {
    for (const [key, v] of Object.entries(value)) walkParamLeaves(v, at, [...path, key]);
    return;
  }
  if (path.length) at(path.join("."));
}

export function nodeParamContestPath(nodeId: string, path: string): string {
  return contestName("nodeParams", nodeId, ...path.split("."));
}

/** The same, for one param of one wire. A caller names the wire by its endpoints — the
 *  key the patch carries joins them the way a wire key does, which is a separator no
 *  caller should be spelling out. */
export function connParamContestKey(from: string, to: string, param: string): string {
  return contestName("connParams", wireKey(from, to), param);
}

/** The same, for a node's name: the name an edit or a device read that sets or clears it
 *  records it under. */
export function nodeNameContestKey(nodeId: string): string {
  return contestName("nodeNames", nodeId);
}

/** The same, for a node's colour. */
export function nodeColorContestKey(nodeId: string): string {
  return contestName("nodeColors", nodeId);
}

/** The same, for a wire's presence: the name an edit or a device read that adds or removes
 *  the wire records it under. */
export function connectionContestKey(from: string, to: string): string {
  return contestName("connections", wireKey(from, to));
}

/** The printable label of the same piece, in the spelling applyPatchInContext reports. */
function contestLabel(field: PatchField, key?: string, rest?: string[]): string {
  const head = key === undefined ? field : `${field} ${key}`;
  // A leaf path arrives joined the way a contest name is; printed, it reads as dots.
  return rest?.length ? `${head}.${rest.join(".").replaceAll(WIRE_SEP, ".")}` : head;
}

/** Every piece of `patch`, named at the granularity the merge arbitrates: one name per
 *  entry, one per nodeParams / connParams key, and one per changed sub-key of a nested
 *  group value. A write witness records these and dropAuthored asks for them, so what
 *  an edit authored and what a merge contests cannot be spelled differently. */
export function patchContestNames(patch: PlanPatch): string[] {
  const out: string[] = [];
  for (const e of patch) {
    if (e.field !== "nodeParams" && e.field !== "connParams") {
      out.push("key" in e ? contestName(e.field, e.key) : contestName(e.field));
      continue;
    }
    for (const key of Object.keys(e.before)) {
      const subs = groupSubKeys(e.before[key], e.after[key]);
      if (!subs) out.push(contestName(e.field, e.key, key));
      else for (const sub of subs) out.push(contestName(e.field, e.key, key, sub));
    }
  }
  return out;
}

/** Rebuild an `after` slot with `keys` put back to what `before` holds — the device's
 *  own siblings still land, and the sub-keys the app authored read as no change. */
function revertSubKeys(before: Slot<unknown>, after: Slot<unknown>, keys: string[]): Slot<unknown> {
  if (!before.present || !after.present) return after;
  const value = structuredClone(after.value) as Record<string, unknown>;
  const slots: KeySlots = {};
  for (const path of keys) {
    const { parent, key } = atPath(before.value as Record<string, unknown>, path);
    slots[path] = parent === undefined ? { present: false } : slotOf(parent, key);
  }
  applySlots(value, slots);
  return { present: true, value };
}

/** The part of `patch` that `authored` — the contest names an edit funnel wrote while
 *  the patch was being computed — does not claim, plus the labels of what was taken out.
 *
 *  This is authorship, not value: an edit that goes A → B → A inside a device read's
 *  window leaves the plan holding exactly what the read's own `before` side says, so the
 *  value contest in entryInContext reads it as untouched and a read that sampled the
 *  device at B writes B back — silently, and permanently once the snapshot re-bases on
 *  it. Only the write site knows the key was moved at all, so it is the write site the
 *  names come from. */
export function dropAuthored(patch: PlanPatch, authored: ReadonlySet<string>): { patch: PlanPatch; dropped: string[] } {
  if (!authored.size) return { patch, dropped: [] };
  const kept: PlanPatch = [];
  const dropped: string[] = [];
  for (const e of patch) {
    if (e.field !== "nodeParams" && e.field !== "connParams") {
      const key = "key" in e ? e.key : undefined;
      if (authored.has(key === undefined ? contestName(e.field) : contestName(e.field, key))) {
        dropped.push(contestLabel(e.field, key));
      } else {
        kept.push(e);
      }
      continue;
    }
    const before: KeySlots = {};
    const after: KeySlots = {};
    let any = false;
    for (const key of Object.keys(e.before)) {
      if (authored.has(contestName(e.field, e.key, key))) {
        dropped.push(contestLabel(e.field, e.key, [key]));
        continue;
      }
      const subs = groupSubKeys(e.before[key], e.after[key]);
      const mine = subs?.filter((sub) => authored.has(contestName(e.field, e.key, key, sub))) ?? [];
      if (subs && mine.length === subs.length && mine.length) {
        dropped.push(contestLabel(e.field, e.key, [key]));
        continue;
      }
      before[key] = e.before[key];
      // A group the two sides moved in different fields keeps the device's, so only
      // the fields the app authored are put back.
      after[key] = mine.length ? revertSubKeys(e.before[key], e.after[key], mine) : e.after[key];
      for (const sub of mine) dropped.push(contestLabel(e.field, e.key, [key, sub]));
      any = true;
    }
    if (any) kept.push({ ...e, before, after } as PlanPatchEntry);
  }
  return { patch: kept, dropped };
}

/** One read's view of the witness. `authored()` may be asked more than once; `close()`
 *  is what disarms the witness, so it belongs in a `finally`. */
export interface PlanWriteWatch {
  authored: () => ReadonlySet<string>;
  /** Each name `authored()` answered, with the sample it was last written at: names that
   *  share one were written by one edit. Takes no sample of its own, so it answers as of the
   *  last `authored()` and a caller that has written into the plan since is not read as an
   *  edit. */
  edits: () => ReadonlyMap<string, number>;
  close: () => void;
}

/** Which plan keys an edit funnel wrote while a device read was in flight.
 *
 *  A read merges back by comparing values, and value equality cannot see an edit that
 *  went A → B → A inside the read's window (see dropAuthored). Authorship is the missing
 *  half and only the write site has it, so every edit funnel reports here and a read asks
 *  what moved since it was issued.
 *
 *  A sample is a diff against a clone, taken at each write and once more when the read
 *  resolves — the differ the undo entries already use, so a key cannot be named one way
 *  here and another in the contest, and a funnel that mutates further after reporting is
 *  still caught by the closing sample. It costs a whole-plan diff per edit (0.12 ms for
 *  the URX44V default plan) and is armed ONLY while a read is in flight; with none open
 *  `note()` is a null check.
 *
 *  A device-authored write that lands between two samples (follow's applyDirect, an
 *  earlier read merging) is attributed to the app, since one sample cannot tell two
 *  writers apart. That direction is deliberate: a false claim of authorship keeps a value
 *  the device itself reported, while a missed one is the defect this exists to close. */
export class PlanWriteWitness {
  // Contest name → the sample it was last written at. Keyed by name, so it is bounded
  // by the plan's key count rather than by how long a read runs.
  private readonly written = new Map<string, number>();
  private samples = 0;
  private open = 0;
  private last: Plan | null = null;

  constructor(private readonly getPlan: () => Plan) {}

  /**
   * An edit funnel has just written to the plan.
   *
   * `names` are the keys the funnel MEANT to write, in contest spelling, for a funnel
   * that carries a list. The sample below can only see a key whose VALUE moved, and a
   * funnel writing a patch asserts every member of it — selecting an insert effect over
   * an engaged one writes `insertFxOn: true` again, which moves nothing. Without the
   * list that key authors nothing, a device read in flight is left free to take it back
   * to whatever the unit held, and the operator's newly selected effect lands bypassed.
   * A funnel with no list — a view that mutated the plan itself, an undo applying a
   * patch — passes none and the diff is the floor.
   *
   * What makes a funnel need one is a MULTI-key patch: with a single key, a write that
   * moves nothing changed nothing, and there is no second key whose assertion could be
   * lost. Every connection-parameter write is single-key today, which is why only the
   * node-parameter funnel carries a list.
   */
  note(names?: Iterable<string>): void {
    if (this.open) this.sample(names);
  }

  /** Watch the writes made from now until the read being issued resolves. */
  watch(): PlanWriteWatch {
    if (!this.open++) this.last = clonePlanState(this.getPlan());
    const at = this.samples;
    let closed = false;
    return {
      authored: () => {
        this.sample();
        const names = new Set<string>();
        for (const [name, sample] of this.written) if (sample > at) names.add(name);
        return names;
      },
      edits: () => {
        const out = new Map<string, number>();
        for (const [name, sample] of this.written) if (sample > at) out.set(name, sample);
        return out;
      },
      close: () => {
        if (closed) return;
        closed = true;
        if (!--this.open) {
          this.written.clear();
          this.last = null;
        }
      },
    };
  }

  private sample(names?: Iterable<string>): void {
    if (!this.last) return;
    const plan = this.getPlan();
    const patch = diffPlans(this.last, plan);
    this.last = clonePlanState(plan);
    const written = [...patchContestNames(patch), ...(names ?? [])];
    if (!written.length) return;
    const at = ++this.samples;
    for (const name of written) this.written.set(name, at);
  }
}

/** The undo / redo stacks over a rolling baseline. Pure: no timers, no DOM, no
 *  device. The baseline is what a commit diffs against, and is re-taken by every
 *  operation that settles the plan — a device readback included, which is what
 *  keeps device-authored values out of the next entry. */
/** Take the rate out of the newest entry in `stack` that carries it, when that entry moves the
 *  rate from `from` to `to`. An entry left with nothing leaves the stack. */
function dropRate(stack: PlanPatch[], from: number, to: number): void {
  for (let at = stack.length - 1; at >= 0; at--) {
    const entry = stack[at];
    const e = entry.find((x) => x.field === "sampleRate");
    if (!e || e.field !== "sampleRate") continue;
    if (e.before !== from || e.after !== to) return;
    entry.splice(entry.indexOf(e), 1);
    if (!entry.length) stack.splice(at, 1);
    return;
  }
}

export class PlanHistoryStack {
  private baseline: Plan;
  private undoStack: PlanPatch[] = [];
  private redoStack: PlanPatch[] = [];

  constructor(
    plan: Plan,
    private readonly cap: number = MAX_ENTRIES,
  ) {
    this.baseline = clonePlanState(plan);
  }

  /** Re-take the baseline, keeping both stacks: the plan settled at values no
   *  entry should describe (a one-node device readback), while the entries already
   *  recorded still undo the edits they were taken for. */
  rebase(plan: Plan): void {
    this.baseline = clonePlanState(plan);
  }

  /** Take the keys a device read authored into the baseline and leave every other key
   *  measuring from where it was. Unlike rebase() this keeps the caller's open entry: a
   *  readback landing inside a gesture is not a boundary of it. The patch measures from
   *  the plan as it stood when the read was ISSUED, so a key the baseline no longer
   *  agrees with is one the app has moved since — the device is only echoing the app's
   *  own write back on it — and that key is skipped. Both stacks stand.
   *
   *  The ENTRIES take it too, under one condition. The baseline alone is enough while every
   *  read lands inside the gesture that scheduled it; the park in front of a head write does
   *  not — the plan edit that triggers its flush is recorded first, so the entry's
   *  before-image still carries the value the unit has since corrected, and undoing it sends
   *  the app's stale copy back to the unit. Which is the one thing that park exists to stop.
   *
   *  The condition: for a NESTED leaf of a `nodeParams` / `connParams` entry, where the
   *  entry's `before` AND its `after` both hold what the read measured from, both sides take
   *  the read's own value. Nothing else — a leaf either side moves is the gesture's, and a
   *  whole-field entry is never folded, since a field is in a patch because the gesture moved
   *  it. Both stacks, since a redo applies the `after` side and the same stale value sits
   *  there. See `foldUntouched` for why one side is no evidence. */
  absorb(patch: PlanPatch): void {
    if (!patch.length) return;
    applyPatchInContext(this.baseline, patch);
    for (const entry of [...this.undoStack, ...this.redoStack]) {
      for (const e of entry) for (const p of patch) foldAuthored(e, p);
    }
  }

  /**
   * A device read refused an edit the operator made while it was in flight, and took its keys
   * back to the unit's values (`MergedRead.refused`): take the edit out of the history, so no
   * entry is left that puts it back.
   *
   * Per key of the patch, the newest entry that carries the key is the edit's when its
   * `after` side still holds the value the refusal took back (the patch's `before`): the key
   * leaves that entry, and an entry left with nothing leaves the stack. An older entry is an
   * edit the plan had already moved past, so it is not one the refusal names. The baseline
   * takes the patch in context, so a gesture already committed does not measure the refusal
   * as an edit of its own, and one still open measures from where it began.
   */
  retract(patch: PlanPatch): void {
    if (!patch.length) return;
    applyPatchInContext(this.baseline, patch);
    for (const p of patch) {
      if (p.field !== "nodeParams") continue;
      for (const [key, taken] of Object.entries(p.before)) this.retractKey(p.key, key, taken);
    }
  }

  /**
   * The unit moved the sample rate the way an entry's undo or redo would (the patch's `before` is
   * the plan's rate the read found, its `after` the unit's): the rate leaves the newest undo entry
   * that carries it when that entry moved the rate from the unit's value to the plan's, and the
   * newest redo entry that carries it when that entry moves the rate from the plan's value to the
   * unit's. An entry left with nothing leaves its stack, and an older entry is not one the read
   * names. The baseline takes the patch in context either way, so the read is not recorded as an
   * edit of its own.
   */
  takeBackRate(patch: PlanPatch): void {
    if (!patch.length) return;
    applyPatchInContext(this.baseline, patch);
    for (const p of patch) {
      if (p.field !== "sampleRate") continue;
      dropRate(this.undoStack, p.after, p.before);
      dropRate(this.redoStack, p.before, p.after);
    }
  }

  private retractKey(nodeId: string, key: string, taken: Slot<unknown>): void {
    for (let at = this.undoStack.length - 1; at >= 0; at--) {
      const entry = this.undoStack[at];
      const e = entry.find((x) => x.field === "nodeParams" && x.key === nodeId && key in x.after);
      if (!e || e.field !== "nodeParams") continue;
      if (!sameSlot(e.after[key], taken)) return;
      delete e.before[key];
      delete e.after[key];
      if (!Object.keys(e.after).length) entry.splice(entry.indexOf(e), 1);
      if (!entry.length) this.undoStack.splice(at, 1);
      return;
    }
  }

  /** The plan as the baseline holds it — where the next entry measures from — as a copy. */
  baselineState(): Plan {
    return clonePlanState(this.baseline);
  }

  /** Take `plan` back to the baseline, both stacks standing, and hand back the patch that did
   *  it: what was edited since the baseline was taken, refused after it landed. A plan of
   *  another model is left as it is. */
  revert(plan: Plan): PlanPatch {
    if (this.baseline.modelId !== plan.modelId) return [];
    const patch = diffPlans(plan, this.baseline);
    applyPatch(plan, patch);
    return patch;
  }

  /** Re-take the baseline and drop both stacks: a different document, or every
   *  value re-authored by the device. */
  reset(plan: Plan): void {
    this.baseline = clonePlanState(plan);
    this.undoStack = [];
    this.redoStack = [];
  }

  /** Close an entry covering everything the plan gained since the last baseline.
   *  Returns the pushed patch, or null when nothing changed — a mis-grab that
   *  moved no value records nothing and leaves the redo stack alone. */
  record(plan: Plan): PlanPatch | null {
    if (this.baseline.modelId !== plan.modelId) {
      // loadPlan resets on a model change; this is the backstop, since a patch
      // across two documents names node ids the other model does not have.
      this.reset(plan);
      return null;
    }
    const patch = diffPlans(this.baseline, plan);
    this.baseline = clonePlanState(plan);
    if (!patch.length) return null;
    this.undoStack.push(patch);
    if (this.undoStack.length > this.cap) this.undoStack.shift();
    this.redoStack = [];
    return patch;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  depth(): { undo: number; redo: number } {
    return { undo: this.undoStack.length, redo: this.redoStack.length };
  }

  /** The patch the next undo would APPLY, without consuming it — so a refusal that
   *  inspects what the patch touches, or what the plan would become, does not spend the
   *  entry. It is the entry's INVERSE rather than the entry: `takeUndo` returns this same
   *  patch, so a caller that reads one and applies the other cannot be looking at a
   *  different set of values than the one that lands. */
  peekUndo(): PlanPatch | null {
    const entry = this.undoStack.at(-1);
    return entry ? invertPatch(entry) : null;
  }

  /** …and the next redo's, which is the entry as recorded. */
  peekRedo(): PlanPatch | null {
    return this.redoStack.at(-1) ?? null;
  }

  /** Consume the next undo entry and return the patch to apply (its inverse). */
  takeUndo(): PlanPatch | null {
    const patch = this.peekUndo();
    if (!patch) return null;
    this.redoStack.push(this.undoStack.pop()!);
    return patch;
  }

  /** Consume the next redo entry and return the patch to apply (as recorded). */
  takeRedo(): PlanPatch | null {
    const patch = this.redoStack.pop();
    if (!patch) return null;
    this.undoStack.push(patch);
    return patch;
  }
}

// Single source of truth for the urx-routing-planner skill's bundled routing
// data. The skill ships a self-contained copy of every node and legal route so
// it works without this repo, but that copy must never drift from the live
// DeviceModel. These pure renderers derive the skill artifacts straight from
// MODELS; skill-export.test.ts both regenerates them (UPDATE_SKILL=1) and guards
// against drift in CI. Keep the output byte-for-byte identical to the committed
// files so the guard stays a pure equality check.

import { MODEL_IDS, getModel } from "./index";
import { fullLabel, laneOnlyKind, ref } from "./types";
import type { ConnectionKind, DeviceModel, NodeKind } from "./types";
import {
  COLOR_OFF,
  COLOR_PALETTE,
  COMP_EQ_COMP_FIRST,
  COMP_EQ_SSMCS,
  COMP_ONE_KNOB_HELD,
  COMP_ONE_KNOB_ON,
  D_GAIN_SOURCES,
  INSERT_FX_OPTIONS,
  LEGACY_HI_Z_CHANNELS,
  LEGACY_STEREO_DGAIN_ID,
  MIC_LINE_JACK_BASE,
  OUTPUT_INSERT_FX_OPTIONS,
  PAN_BAL_BAL,
} from "../core/control/params";
import { jackHasHiZ } from "../core/input-lock";
import {
  fixedConnection,
  isPlainRecord,
  SDREC_NODE_ID,
  SEND_LEVEL_UNNAMED_DB,
  type ConnParams,
  type LaneSource,
  type NodeParams,
} from "../core/plan";
import { factoryNodeColors, factoryNodeNames, factoryNodeParams } from "./initial-state";
import { INSERT_FX_PAIR_KEYS, laneSourcesOf, monoPairsInto, PAIR_OWN_NODE_KEYS, takesLanes } from "../core/routing";
import { isRackSend } from "../core/plan-validate";
import {
  channelControl,
  channelDynamics,
  colorControl,
  insertFxControl,
  nameControl,
  nodeLeafRules,
  type LeafRule,
} from "../core/control/translate";
import { HI_Z_A_GAIN_MAX_DB } from "../core/control/vd";
import {
  insertEffectLayout,
  insertEffectOf,
  insertParameterAt,
  ruleOf,
  type InsertDomain,
} from "../core/control/effect-setting";
import { GEQ_BUSES, GEQ_MAX_ACTIVE, hasGeq } from "../core/geq";
import {
  FX_CHANNEL_NODE_INDEX,
  fxEffectTypes,
  fxParams,
  legacyFxRenames,
  resolveFxEffectType,
} from "../core/control/fx-effect";
import { DEFAULT_SAMPLE_RATE, SAMPLE_RATES, trackCountCeiling } from "../core/constraints";
import {
  insertFxDefaults,
  insertFxDeviceDriven,
  insertFxDriverSlots,
  insertFxFamilyOf,
  insertFxWritableSlots,
  MBC_ONE_KNOB_FIXED,
} from "../core/control/insert-fx-effect";

// Compact, machine-readable shape consumed by scripts/plan_tool.py. A rule is a
// [from, to, kind, fixed] tuple; nodes keep array order so the JSON mirrors the
// model exactly.
export interface SkillModel {
  name: string;
  nodes: Record<string, { kind: NodeKind; label: string }>;
  rules: [string, string, ConnectionKind, boolean][];
  /** The MONO IN pairs, primary first. Carried because a pair whose Signal Type is
   *  STEREO holds one insert effect between its two channels, so the validator has to
   *  collapse it to one slot holder the way `insertFxCensus` does — a rule it cannot
   *  reach from the routing data, and one it would otherwise have to spell out itself;
   *  and because a USB output takes a pair's two channels as two wires, which the
   *  validator derives from these pairs and the patch rules the way routing.ts
   *  `monoPairsInto` does. */
  channelPairs: [string, string][];
  /** Receivers that always hold exactly one source, keyed by input ref, each with the source
   *  the app's load gives a document that names none. Carried so the validator reports that
   *  completion from the model rather than spelling STREAMING out itself. */
  requiredSources: Record<string, string>;
  /** The receivers that hold their L and R halves apart (`takesLanes`), keyed by input ref, and
   *  per source a lane may come from, the parts of it a lane may take (`laneSourcesOf`): `M` for a
   *  mono channel, `L` and `R` for a bus or a stereo channel. The sources are the rules' and, at a
   *  record track pair, each MONO IN pair's second channel — a route only a lane takes
   *  (`laneOnlyKind`), so a plain wire there is still `noRule`. A wire carrying `lanes` into any
   *  other receiver, or naming a part its source is not listed with, is refused on load
   *  (`validatePlan`, reason `laneShape`). */
  laneSources: Record<string, Record<string, LaneSource[]>>;
  /** The fixed sends the write sends a level for — the CONSOLE's send rack, into the MIX and FX
   *  buses — as `<from> -> <to>`. The load gives one a document lists without a level the level the
   *  write sends (`sendLevelProblems`); a main path into STEREO is not one of them. */
  rackSends: string[];
  /** Per insert-FX selector, the channels' and the output buses': everything a reader needs to work out what a write
   *  SENDS for that effect's engine values. Model-INDEPENDENT — carried per model because the
   *  file is keyed by model id, and a key beside those would read as a fourth model to
   *  anything that asks `modelId in models`.
   *
   *  It travels as ONE entry because it is read as one, and no part of it is guessable from
   *  another: the four guitar amps are one resource slot and four namespaces, the resource
   *  slot's own name ("guitar amp") is a display word matching no namespace, a value outside
   *  its slot's range reaches the unit as the end of that range, and a slot the unit is
   *  driving itself is not sent at all. */
  insertFxParamSpace: Record<
    string,
    {
      /** The namespace stored values live under (`guitar-clean`, `pitch`, …). */
      family: string;
      /** Every slot a write can send, with the range it is bounded to, the default the load
       *  gives a slot the document leaves out (`seedInsertFxParams`), the second slot a mirrored
       *  value also goes to, whether it is sent under the DRIVER name, and the control package's
       *  write step where it is coarser than the raw: the unit takes a raw at the nearest
       *  multiple of `step` (a tie going to the lower), so two raws that round to one are one
       *  state (`insertFxWireState`). */
      slots: {
        slot: number;
        rawMin: number;
        rawMax: number;
        def: number;
        mirror?: number;
        driver?: true;
        step?: number;
      }[];
      /** The slots the unit drives ITSELF while `gate` is non-zero, which the write then
       *  leaves out, and among them the ones `fixed` at their `def` from the moment the gate goes
       *  on, which the load sets a document's to while the gate is on (`mbcOneKnobProblems`).
       *  Absent for a family that drives nothing. */
      driven?: { gate: number; slots: number[]; fixed?: number[] };
    }
  >;
  /** Each node that holds an Insert FX, with the domain whose menu it takes: the MONO IN channels the input
   *  effects, STEREO and the MIX buses the output effects. */
  insertFxHolders: Record<string, "input" | "output">;
  /** Per domain, per selector raw its menu offers: the engine the effect runs on and its layout there, from the
   *  control package's rules. Two holders of one engine with different layouts are a document the load refuses
   *  (`insertFxLayoutProblems`), so the validator groups holders by `engine` and compares `layout`. */
  insertFxLayouts: Record<"input" | "output", Record<string, { engine: number; layout: string; effect: string }>>;
  /** Per FX-channel node id: the effect types its menu offers, and what each parameter key
   *  ADMITS. Both are what `plan_tool.py` needs to answer the two questions it could not:
   *  a `type` the menu does not offer (dropped on load, since a menu has no nearest member)
   *  and a finite number outside what its control admits (bounded on load).
   *
   *  The admitted set is the CONTROL's rather than a window, because that is what the app
   *  normalises against: a toggle takes 0 and 1 with no bounds written down, a select takes
   *  its option values, and only a slider has a window. A key is listed ONCE per channel —
   *  the catalogue pins that one channel never gives a key two different windows, which is
   *  why the app can bound a key whichever of its types named it. */
  fxChannels: Record<
    string,
    {
      types: number[];
      params: Record<string, { control: string; rawMin?: number; rawMax?: number; options?: number[] }>;
      /** The type an absent `type`, or one the menu does not offer, resolves to. */
      defaultType: number;
      /** Per type, the renames a version-1 document's parameters take on load
       *  (`legacyFxRenames`), as [stored key, key the build reads] pairs. */
      legacyRenames: Record<string, Array<[string, string]>>;
    }
  >;
  /** The rates a plan may name (`SAMPLE_RATES`) — the load reads any other as `defaultRate` —
   *  and, per rate, the Track Count ceiling the load lowers the recorder's count to
   *  (`trackCountCeiling`), the recorder being the node `recorder`. */
  rates: { rates: number[]; defaultRate: number; trackCountCeiling: Record<string, number>; recorder: string };
  /** Per MIC/LINE node, the sides whose jack carries the HI-Z switch, and A.Gain's upper bound
   *  while it is on. With a jack's HI-Z on, the load turns that jack's +48V off and bounds its
   *  A.Gain to that value. */
  hiZ: { jacks: Record<string, string[]>; gainMaxDb: number };
  /** The output buses that can run Flex12GEQ, and how many bands of one side may be away from
   *  0 dB. A band's own bound is its side's GEQ Limit, which `leafRules` carries under the
   *  `geqLimitL<n>` / `geqLimitR<n>` contexts; past the count, the load takes the bands nearest
   *  0 dB to 0 dB — the higher band first between two equally far — after those bounds. */
  geq: { buses: string[]; maxActive: number };
  /** Where the input stage lives on this model, for the load's move of a document's channel
   *  keys onto it (`migrateInputStage`): the jack index of each MIC/LINE node's first jack, the
   *  D.Gain sources the model carries, and the legacy maps that name where a document's
   *  channel keys were written — a stereo channel's gain by the D.Gain id of its source, and
   *  the channels whose HI-Z was sent. */
  inputStage: {
    jackBase: Record<string, number>;
    dGainSources: Record<string, number>;
    legacyStereoDGain: Record<string, number>;
    legacyHiZChannels: string[];
  };
  /** Per node, every on/off leaf the model's factory values carry, in the validator's path
   *  spelling (`eqBands[0].on`). The load converts a number written at one of them to on, or to
   *  off for 0 (`booleanParamProblems`). */
  booleanLeaves: Record<string, string[]>;
  /** The model's factory values, which the load completes a document from. Per node, the
   *  params `factoryNodeParams` answers; the load drops a value whose kind is not the factory
   *  value's at the same path (`paramRangeProblems`). And per nameable node, the name the load
   *  gives one the document leaves unnamed (`completeNodeNames`) — a node absent here carries
   *  no name on the unit. And per colourable node, the colour the load gives one the document
   *  leaves without a colour (`completeNodeColors`). */
  factory: {
    nodeParams: Record<string, NodeParams>;
    nodeNames: Record<string, string>;
    nodeColors: Record<string, string>;
  };
  /** The colours a plan may hold (`isPlanColor`): the unit's palette, as hexes compared without
   *  case, and the spelling of its Off. The load drops any other. */
  colors: { palette: string[]; off: string };
  /** Per node, every leaf the write bounds, in the validator's path spelling, with the rule it
   *  is bounded by (`nodeLeafRules`): a window, an integer window, a window whose value then
   *  moves to the nearest of `steps`, a menu with its default, or a leaf the write never sends
   *  (`unsent`). The load bounds a value outside it to the value the write sends, and removes an
   *  unsent one (`paramRangeProblems`). A rule that depends on the node's own state carries the
   *  rule that state gives under the state's name — `hiZL` / `hiZR` while that jack's HI-Z is on, `linked` while a
   *  pair's primary holds `stereoLink` on, `ssmcs` while a MONO IN's `compEqType` is SSMCS —
   *  beside the rule the factory state gives. A menu rule may carry a `map` from a value off the
   *  menu to the one it stands for, which wins over the default. The insert-FX engine keys are not here: which rule a key takes is its
   *  family's, which `insertFxParamSpace` carries. */
  leafRules: Record<string, Record<string, LeafRule & Partial<Record<LeafContext, LeafRule>>>>;
  /** What the load's linked-pair repair reads (`linkedPairProblems`). A STEREO-linked pair holds
   *  one set of values, and the load copies the primary's onto the secondary: every node param
   *  but `own` — the pair-level flags and the input stage each member keeps — and `insertFx`, the
   *  insert effect, which the refusal answers for instead; and each pair of fixed sends' level,
   *  on/off and PRE/POST, plus the pan when the primary's `panBal` is `bal`. A send is read the
   *  way the write reads it: one the document omits as the params the install seeds it with
   *  (`sendSeeds`, keyed `<from> -> <to>`), and a missing level as `unnamedSendLevel`. */
  linkedPairs: {
    own: string[];
    insertFx: string[];
    bal: number;
    sendSeeds: Record<string, ConnParams>;
    unnamedSendLevel: number;
  };
  /** What the load's COMP 1-knob repair reads (`compOneKnobProblems`): the nodes that carry a
   *  COMP, which they lose while their `compEqType` is `ssmcs`, and the values `held` the unit
   *  gives a COMP group's keys when its 1-knob is switched on and keeps there while it stays on.
   *  The load sets a group whose `oneKnob` is on to them. */
  compOneKnob: {
    nodes: string[];
    ssmcs: number;
    held: Record<string, number | boolean>;
  };
}

function skillModel(model: DeviceModel): SkillModel {
  const nodes: SkillModel["nodes"] = {};
  for (const n of model.nodes) nodes[n.id] = { kind: n.kind, label: fullLabel(n) };
  return {
    name: model.name,
    nodes,
    rules: model.rules.map((r) => [r.from, r.to, r.kind, Boolean(r.fixed)]),
    channelPairs: model.channelPairs.map(([a, b]) => [a, b]),
    requiredSources: { ...model.requiredSources },
    laneSources: Object.fromEntries(
      [...new Set(model.rules.map((r) => r.to))]
        .filter((to) => takesLanes(model, to))
        .map((to) => {
          const froms = model.rules.filter((r) => r.to === to).map((r) => r.from);
          // The routes only a lane takes: a MONO IN pair's second channel into a record track pair.
          const laneOnly = model.channelPairs
            .map(([, partner]) => ref(partner, "out"))
            .filter((from) => laneOnlyKind(model, from, to) !== undefined);
          return [to, Object.fromEntries([...froms, ...laneOnly].map((from) => [from, laneSourcesOf(model, from)]))];
        }),
    ),
    rackSends: model.rules.filter((r) => isRackSend(model, r.from, r.to)).map((r) => `${r.from} -> ${r.to}`),
    insertFxParamSpace: insertFxParamSpaceBySelector(),
    insertFxHolders: Object.fromEntries(
      model.nodes.flatMap((n) => {
        const ifx = insertFxControl(model, n.id);
        return ifx ? [[n.id, ifx.isOutput ? ("output" as const) : ("input" as const)]] : [];
      }),
    ),
    insertFxLayouts: insertFxLayoutsByDomain(),
    fxChannels: fxChannelCatalogue(),
    rates: {
      rates: [...SAMPLE_RATES],
      defaultRate: DEFAULT_SAMPLE_RATE,
      trackCountCeiling: Object.fromEntries(SAMPLE_RATES.map((r) => [String(r), trackCountCeiling(r)])),
      recorder: SDREC_NODE_ID,
    },
    hiZ: {
      jacks: Object.fromEntries(
        model.nodes
          .filter((n) => MIC_LINE_JACK_BASE[n.id] !== undefined)
          .map(
            (n) => [n.id, (["L", "R"] as const).filter((side) => jackHasHiZ(model.id, { node: n.id, side }))] as const,
          )
          .filter(([, sides]) => sides.length > 0),
      ),
      gainMaxDb: HI_Z_A_GAIN_MAX_DB,
    },
    geq: {
      buses: Object.keys(GEQ_BUSES).filter((id) => model.nodes.some((n) => n.id === id)),
      maxActive: GEQ_MAX_ACTIVE,
    },
    inputStage: {
      jackBase: Object.fromEntries(
        model.nodes.filter((n) => MIC_LINE_JACK_BASE[n.id] !== undefined).map((n) => [n.id, MIC_LINE_JACK_BASE[n.id]]),
      ),
      dGainSources: Object.fromEntries(
        model.nodes.filter((n) => D_GAIN_SOURCES[n.id]).map((n) => [n.id, D_GAIN_SOURCES[n.id].id]),
      ),
      legacyStereoDGain: { ...LEGACY_STEREO_DGAIN_ID[model.id] },
      legacyHiZChannels: [...(LEGACY_HI_Z_CHANNELS[model.id] ?? [])],
    },
    booleanLeaves: booleanLeaves(model),
    factory: {
      nodeParams: factoryParams(model),
      nodeNames: Object.fromEntries(
        model.nodes
          .filter((n) => nameControl(model, n.id) && factoryNodeNames(model.id)[n.id])
          .map((n) => [n.id, factoryNodeNames(model.id)[n.id]]),
      ),
      nodeColors: Object.fromEntries(
        model.nodes
          .filter((n) => colorControl(model, n.id) && factoryNodeColors(model.id)[n.id])
          .map((n) => [n.id, factoryNodeColors(model.id)[n.id]]),
      ),
    },
    colors: { palette: COLOR_PALETTE.map((c) => c.hex), off: COLOR_OFF },
    leafRules: leafRules(model),
    linkedPairs: {
      own: [...PAIR_OWN_NODE_KEYS],
      insertFx: [...INSERT_FX_PAIR_KEYS],
      bal: PAN_BAL_BAL,
      sendSeeds: Object.fromEntries(
        model.rules
          .filter((r) => r.fixed && r.kind === "send")
          .map((r) => [`${r.from} -> ${r.to}`, fixedConnection(model, r).params ?? {}]),
      ),
      unnamedSendLevel: SEND_LEVEL_UNNAMED_DB,
    },
    compOneKnob: {
      nodes: model.nodes.filter((n) => channelDynamics(model, n.id, COMP_EQ_COMP_FIRST)?.comp).map((n) => n.id),
      ssmcs: COMP_EQ_SSMCS,
      held: Object.fromEntries(COMP_ONE_KNOB_HELD.map((k) => [k, COMP_ONE_KNOB_ON[k]])),
    },
  };
}

/** Each node's bounded leaves, asked of the emit's own rule table with the factory params. */
function leafRules(model: DeviceModel): SkillModel["leafRules"] {
  const out: SkillModel["leafRules"] = {};
  for (const n of model.nodes) {
    const factory = factoryNodeParams(model.id, n.id);
    const rules: SkillModel["leafRules"][string] = {};
    for (const [path, rule] of nodeLeafRules(model, n.id, factory)) {
      const entry: SkillModel["leafRules"][string][string] = { ...rule };
      // The same table asked again under each state that changes a rule, and the rule kept
      // where it differs.
      for (const [context, state] of leafContexts(model, n.id)) {
        const other = nodeLeafRules(model, n.id, { ...factory, ...state }).find(([p]) => p === path)?.[1];
        if (other && JSON.stringify(other) !== JSON.stringify(rule)) entry[context] = other;
      }
      rules[path.replace(/\.([0-9]+)(?=\.|$)/g, "[$1]")] = entry;
    }
    if (Object.keys(rules).length > 0) out[n.id] = rules;
  }
  return out;
}

/** A node state a rule can depend on, by the name the validator asks it under. A GEQ side's
 *  limit is `geqLimit<side><limit>`, for each limit but the factory ±15 dB. */
type LeafContext = "hiZL" | "hiZR" | "linked" | "ssmcs" | `geqLimit${"L" | "R"}${1 | 2 | 3}`;

/** The states that change a node's rules, each as the params that put the node in it. */
function leafContexts(model: DeviceModel, nodeId: string): [LeafContext, NodeParams][] {
  const out: [LeafContext, NodeParams][] = [];
  for (const side of ["L", "R"] as const)
    if (jackHasHiZ(model.id, { node: nodeId, side })) out.push([`hiZ${side}`, { [`hiZ${side}`]: true }]);
  if (model.channelPairs.some(([primary]) => primary === nodeId)) out.push(["linked", { stereoLink: true }]);
  if (channelControl(model, nodeId)?.hasMicStrip) out.push(["ssmcs", { compEqType: COMP_EQ_SSMCS }]);
  if (hasGeq(nodeId))
    for (const [s, side] of (["L", "R"] as const).entries())
      for (const limit of [1, 2, 3] as const)
        out.push([`geqLimit${side}${limit}`, { geq: { sides: s === 0 ? [{ limit }] : [{}, { limit }] } }]);
  return out;
}

/** Each node's factory params, for every node the model's factory values describe. */
function factoryParams(model: DeviceModel): SkillModel["factory"]["nodeParams"] {
  const out: SkillModel["factory"]["nodeParams"] = {};
  for (const n of model.nodes) {
    const np = factoryNodeParams(model.id, n.id);
    if (np) out[n.id] = np;
  }
  return out;
}

/** The on/off leaves of each node's factory values, the set `booleanParamProblems` reads. */
function booleanLeaves(model: DeviceModel): SkillModel["booleanLeaves"] {
  const out: SkillModel["booleanLeaves"] = {};
  const walk = (value: unknown, path: string, found: string[]): void => {
    if (typeof value === "boolean") found.push(path);
    else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`, found));
    else if (isPlainRecord(value))
      for (const [key, v] of Object.entries(value)) walk(v, path ? `${path}.${key}` : key, found);
  };
  for (const n of model.nodes) {
    const found: string[] = [];
    walk(factoryNodeParams(model.id, n.id), "", found);
    if (found.length > 0) out[n.id] = found;
  }
  return out;
}

/** The FX channels' menus and admitted sets, derived from the app's own catalogue. */
function fxChannelCatalogue(): SkillModel["fxChannels"] {
  const out: SkillModel["fxChannels"] = {};
  for (const [nodeId, fxIndex] of Object.entries(FX_CHANNEL_NODE_INDEX)) {
    const params: SkillModel["fxChannels"][string]["params"] = {};
    for (const type of fxEffectTypes(fxIndex)) {
      for (const d of fxParams(type.value)) {
        if (params[d.key]) continue;
        params[d.key] = {
          control: d.control,
          ...(d.rawMin !== undefined ? { rawMin: d.rawMin } : {}),
          ...(d.rawMax !== undefined ? { rawMax: d.rawMax } : {}),
          ...(d.options ? { options: d.options.map((o) => o.value).sort((a, b) => a - b) } : {}),
        };
      }
    }
    const types = fxEffectTypes(fxIndex).map((o) => o.value);
    out[nodeId] = {
      types,
      params,
      defaultType: resolveFxEffectType(fxIndex, undefined),
      legacyRenames: Object.fromEntries(types.map((t) => [String(t), legacyFxRenames(fxIndex, t)])),
    };
  }
  return out;
}

/**
 * Where one channel insert-FX selector's engine values live, and which of them a write sends.
 *
 * `plan_tool.py` compares the two members of a STEREO-linked pair by the state a write would
 * leave, and needs both halves to do it: the NAMESPACE, because the loader re-keys a bare
 * slot under the selected family and a value under any other family is not sent; and the
 * SLOTS, because an engine value the write skips is not part of the state either (slot 0 is
 * the engine's own type id). Neither is derivable from routing data, and the resource-slot
 * name the tool shows an author ("guitar amp") is not the namespace — it is one word over
 * four families.
 *
 * Both are derived from the app's own catalogue, so a family renamed or a slot added arrives
 * here with it. Keyed by SELECTOR because that is what a document carries.
 */
function insertFxLayoutsByDomain(): SkillModel["insertFxLayouts"] {
  const of = (domain: "input" | "output", options: readonly { value: number }[]) =>
    Object.fromEntries(
      options.flatMap((option) => {
        const effect = insertEffectOf(domain, option.value);
        const at = effect === undefined ? undefined : insertEffectLayout(domain, effect);
        return effect === undefined || at === undefined ? [] : [[String(option.value), { ...at, effect }]];
      }),
    );
  return { input: of("input", INSERT_FX_OPTIONS), output: of("output", OUTPUT_INSERT_FX_OPTIONS) };
}

/** The control package's write step, in raws, of `slot` of the effect selector raw `selector` names on `domain`'s menu,
 *  or undefined where the package writes every raw of the slot's range as it is. The package plans an engine value on
 *  its parameter's grid, the nearest step with a tie going to the lower one (`plannedParameter`), so on a grid coarser
 *  than the raw two raws can reach the unit as one. skill-export.test.ts holds every slot's step to that planning. */
function insertFxWriteStep(domain: InsertDomain, selector: number, slot: number): number | undefined {
  const effect = insertEffectOf(domain, selector);
  const at = effect === undefined ? undefined : insertParameterAt(domain, effect, slot);
  const rule =
    at &&
    ruleOf({
      id: domain === "input" ? "channel.insert-fx.parameter" : "bus.insert-fx.parameter",
      effect: effect!,
      parameter: at.parameter,
      ...(at.band === undefined ? {} : { band: at.band }),
    });
  if (rule?.kind !== "grid" || rule.step === undefined) return undefined;
  const step = Math.round(rule.scale * rule.step);
  return step > 1 ? step : undefined;
}

function insertFxParamSpaceBySelector(): SkillModel["insertFxParamSpace"] {
  const out: SkillModel["insertFxParamSpace"] = {};
  const menus = [
    ...INSERT_FX_OPTIONS.map((option) => ["input", option] as const),
    ...OUTPUT_INSERT_FX_OPTIONS.map((option) => ["output", option] as const),
  ];
  for (const [domain, option] of menus) {
    if (String(option.value) in out) continue;
    const family = insertFxFamilyOf(option.value);
    if (!family) continue;
    const drivers = insertFxDriverSlots(family);
    const defaults = insertFxDefaults(family, option.value);
    const slots = [...insertFxWritableSlots(family)]
      .sort((a, b) => a.slot - b.slot)
      .map((s) => {
        // One entry serves every menu the selector is on; the test holds the step to each.
        const step = insertFxWriteStep(domain, option.value, s.slot);
        return {
          slot: s.slot,
          rawMin: s.rawMin,
          rawMax: s.rawMax,
          def: defaults[s.slot],
          ...(s.mirror !== undefined ? { mirror: s.mirror } : {}),
          ...(drivers.has(s.slot) ? { driver: true as const } : {}),
          ...(step === undefined ? {} : { step }),
        };
      });
    // The driven set is decided at write time by ONE slot's value, so what goes out is that
    // slot and the set it gates — asked of the catalogue with the gate on and again with it
    // off, rather than restated here. A family that drives nothing answers the same both
    // times and carries no entry.
    const gate = [...drivers].find(
      (g) => insertFxDeviceDriven(family, { [`${family}:${g}`]: 1 }).size > insertFxDeviceDriven(family, {}).size,
    );
    const driven = gate === undefined ? [] : [...insertFxDeviceDriven(family, { [`${family}:${gate}`]: 1 })];
    out[String(option.value)] = {
      family,
      slots,
      ...(gate !== undefined && driven.length > 0
        ? {
            driven: {
              gate,
              slots: driven.sort((a, b) => a - b),
              ...(family === "mbc" ? { fixed: [...MBC_ONE_KNOB_FIXED].sort((a, b) => a - b) } : {}),
            },
          }
        : {}),
    };
  }
  return out;
}

/** The full models.json payload (every supported model), in registry order. */
export function skillModelsJson(): string {
  const out: Record<string, SkillModel> = {};
  for (const id of MODEL_IDS) out[id] = skillModel(getModel(id));
  return JSON.stringify(out);
}

// Display order for the node tables and the legal-route sections. Node groups
// follow the layout pipeline; route groups list the single-input selectors
// before the summing sends. A kind absent from a model is simply skipped.
const NODE_KIND_ORDER: NodeKind[] = ["input", "channel", "bus", "output", "ducker"];
const ROUTE_KIND_ORDER: ConnectionKind[] = ["source", "patch", "key", "record", "send", "sendSwitch"];

const ROUTE_KIND_DESC: Record<ConnectionKind, string> = {
  source: "input source select (single-input: at most one wire into the destination)",
  patch: "output patch select (single-input; a USB output also takes a MONO IN pair as two wires)",
  key: "ducker side-chain key select (single-input)",
  record: "microSD record-track source select (single-input)",
  send: "summing send into a bus (many sources allowed; carries level/pan/tap)",
  sendSwitch: "ON/OFF assign into a bus (no level/pan)",
};

export function renderModelMarkdown(model: DeviceModel): string {
  const lines: string[] = [];
  lines.push(`# ${model.name} (${model.id}) — routing reference`, "");
  lines.push(
    "Ground truth extracted from the URX Router device model. Use the exact node ids",
    "and `from`/`to` refs below; only routes listed here are legal.",
    "",
  );

  lines.push("## Nodes", "");
  for (const kind of NODE_KIND_ORDER) {
    const group = model.nodes.filter((n) => n.kind === kind);
    if (group.length === 0) continue;
    lines.push(`### ${kind}`, "", "| id | label | ports |", "|---|---|---|");
    for (const n of group) {
      const ports = n.ports.map((p) => `${p.id} (${p.direction})`).join(", ");
      lines.push(`| \`${n.id}\` | ${fullLabel(n)} | ${ports} |`);
    }
    lines.push("");
  }

  lines.push("## Legal routes", "");
  lines.push(
    "Each row is a legal wire from -> to with its kind. fixed wires are structural:",
    "they always exist (seeded into every plan) and cannot be removed; you may set",
    "their params (level/pan/on) but not delete them. *(fixed)* after a destination marks",
    "every source in that row; after a source, that source alone.",
    "",
  );
  for (const kind of ROUTE_KIND_ORDER) {
    const group = model.rules.filter((r) => r.kind === kind);
    if (group.length === 0) continue;
    lines.push(`### kind: \`${kind}\``, `_${ROUTE_KIND_DESC[kind]}_`, "");
    // Rows are grouped by destination (sorted) so the same selector's sources sit
    // together; sources within a row keep model order. fixed marks a destination
    // all of whose wires are structural; a row that mixes structural and removable
    // wires marks each structural source instead.
    // A destination that takes a MONO IN pair as two wires says which pairs, and which
    // channel's slot each half is written with.
    const dests = [...new Set(group.map((r) => r.to))].sort();
    for (const to of dests) {
      const into = group.filter((r) => r.to === to);
      const fixed = into.every((r) => r.fixed);
      const sources = into.map((r) => `\`${r.from}\`${!fixed && r.fixed ? " *(fixed)*" : ""}`).join(", ");
      const pairs = kind === "patch" ? monoPairsInto(model, to) : [];
      const pairNote = pairs.length
        ? ` — or two wires, one from each channel of a MONO IN pair (${pairs
            .map(([a, b]) => `\`${a}:out\` + \`${b}:out\``)
            .join(", ")}), written L = the first channel, R = the second`
        : "";
      // A receiver the unit never leaves without a source says so, and what a plan naming
      // none is given on load.
      const required = model.requiredSources[to];
      const requiredNote = required
        ? ` — always exactly one wire (the unit's list offers no None); a plan naming none gets \`${required}\` on load`
        : "";
      // A receiver that holds its L and R halves apart says so: its wires may carry `lanes`.
      // …and names the sources only a lane takes there (a MONO IN pair's second channel at a record
      // track pair), which no plain wire may name.
      const laneOnly = model.channelPairs
        .map(([, partner]) => ref(partner, "out"))
        .filter((from) => laneOnlyKind(model, from, to) !== undefined);
      const laneNote = takesLanes(model, to)
        ? ` — L and R halves may be held apart (\`lanes\`, plan-schema.md)${
            laneOnly.length ? `; ${laneOnly.map((f) => `\`${f}\``).join(", ")} only as a lane` : ""
          }`
        : "";
      lines.push(`- **-> \`${to}\`**${fixed ? " *(fixed)*" : ""}: ${sources}${pairNote}${requiredNote}${laneNote}`);
    }
    lines.push("");
  }

  // Single trailing newline (the join supplies inter-line breaks; drop the last
  // blank pushed after the final route group).
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n") + "\n";
}

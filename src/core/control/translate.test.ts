import { describe, expect, it } from "vitest";
import { getModel, MODEL_IDS } from "../../models";
import { defaultPlan } from "../../models/initial-state";
import type { ModelId } from "../../models/types";
import { emptyPlan, ensureFixedConnections, setExclusiveConnection, SSMCS_INITIAL } from "../plan";
import type { Plan } from "../plan";
import {
  COLOR_OFF,
  COLOR_OFF_INDEX,
  COLOR_PALETTE,
  COMP_EQ_COMP_FIRST,
  COMP_EQ_SSMCS,
  D_GAIN_SOURCES,
  EQ_TYPE_PASS,
  INSERT_FX_NONE,
  OUTPUT_INSERT_FX_OPTIONS,
  PARAMS,
  paramNameForId,
  colorIndexToHex,
  colorIndexToPlan,
  hexToColorIndex,
  isPlanColor,
} from "./params";
import type { ParamSpec } from "./params";
import {
  addrKey,
  busGeq,
  channelDynamics,
  channelInputSlots,
  cmdAddr,
  collisionKey,
  collisionOwners,
  dynFromPos,
  dynPosRange,
  dynToPos,
  formatAddrKey,
  inputEq,
  inputStageOf,
  inputStageReaders,
  inputStageReadSet,
  insertFxControl,
  isStereoChannel,
  auditUnverified,
  nameControl,
  planToCommands,
  planToCommandsUncollapsed,
  hpfFreqLeftOut,
  planToCommandOrigins,
  planToFollowOnlyAddrs,
  planToNameWrites,
  nameSettingAt,
  recordSlots,
  ROUTING_SELECTORS,
  splitReceivers,
  processingSetting,
  processingSettingAt,
  outputSettingAt,
  oscillatorSettingAt,
  heldAsAsked,
  sendControl,
  SSMCS_INTERNAL_SETTINGS,
  ssmcsInternalCommand,
  ssmcsInternalTarget,
} from "./translate";
import type { DynField, VdCommand } from "./translate";
import { COMP_RATIO_CH_STEPS, COMP_RATIO_INF, COMP_RATIO_STEPS, nearestStepIndex } from "./comp-ratio";
import { GATE_RANGE_OFF_DB, VD_LEVEL_OFF } from "./vd";
import { channelOf } from "./input-targets";
import { isProcessingSetting } from "./package-setting";
import { EQ_TYPE_GEQ, GEQ_BAND_COUNT } from "../geq";
import { RECORD_FACTORY_RAW_AT } from "./processing-factory.test-util";
import { settingHandlers } from "@urx/device-control/operations";
import { ref } from "../../models/types";

// The broker REST uri a command addresses ("/vd/parameters/{id}:{x}:{y}?operation=value").
// The transport addresses hardware by paramId/x/y, so the uri is derived here for
// the address assertions rather than carried on every VdCommand.
const uri = (c: VdCommand): string => `/vd/parameters/${c.paramId}:${c.x}:${c.y}?operation=value`;

describe("planToCommands", () => {
  const model = getModel("URX44V");

  it("emits fader + pan for each channel's fixed STEREO main path", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const cmds = planToCommands(model, plan);
    // One CH_FADER + one CH_PAN per channel (4 mono + 4 stereo = 8 channels).
    expect(cmds.filter((c) => c.name === "CH_FADER")).toHaveLength(8);
    expect(cmds.filter((c) => c.name === "CH_PAN")).toHaveLength(8);
  });

  it("encodes edited level and pan into broker values", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const stereo = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in");
    stereo!.params = { level: -6, pan: 100 };
    const cmds = planToCommands(model, plan);
    const fader = cmds.find((c) => c.name === "CH_FADER" && c.y === 0);
    const pan = cmds.find((c) => c.name === "CH_PAN" && c.y === 0);
    expect(fader!.vdValue).toBe(-600);
    expect(uri(fader!)).toBe("/vd/parameters/139:0:0?operation=value");
    expect(pan!.vdValue).toBe(63);
    expect(uri(pan!)).toBe("/vd/parameters/141:0:0?operation=value");
  });

  it("emits a STEREO-assign ON per channel + FX, defaulting ON, independent of CH_ON", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const cmds = planToCommands(model, plan);
    // 8 channels (4 mono + 4 stereo) + 2 FX returns, all default ON (1).
    const assign = cmds.filter((c) => c.name === "STEREO_ASSIGN_ON");
    expect(assign).toHaveLength(10);
    expect(assign.every((c) => c.vdValue === 1)).toBe(true);
    // Mono CH1 = 142, stereo CH5/6 = 269, FX1 = 340 — distinct from CH_ON (140).
    expect(assign.some((c) => uri(c) === "/vd/parameters/142:0:0?operation=value")).toBe(true);
    expect(assign.some((c) => uri(c) === "/vd/parameters/269:0:0?operation=value")).toBe(true);
    expect(assign.some((c) => uri(c) === "/vd/parameters/340:0:0?operation=value")).toBe(true);
  });

  it("STEREO-assign ON follows the main-path connection's on, not the channel master", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // Turn the → STEREO send off but leave the channel master (CH_ON) on.
    plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in")!.params = { on: false };
    plan.nodeParams.ch1 = { on: true };
    const cmds = planToCommands(model, plan);
    expect(cmds.find((c) => c.name === "STEREO_ASSIGN_ON" && c.paramId === 142)!.vdValue).toBe(0);
    expect(cmds.find((c) => c.name === "CH_ON" && c.y === 0)!.vdValue).toBe(1);
  });

  it("defaults unedited channels to unity / center", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const cmds = planToCommands(model, plan);
    const fader = cmds.find((c) => c.name === "CH_FADER" && c.y === 0);
    expect(fader!.vdValue).toBe(0);
  });

  it("emits CH_ON / HPF_ON from node params, and the A.Gain of the jack the channel reads", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch1:in", "source");
    plan.nodeParams.ch1 = { on: false, hpf: true };
    plan.nodeParams["in.micline_1_2"] = { gainL: -8 };
    const cmds = planToCommands(model, plan);
    const on = cmds.find((c) => c.name === "CH_ON" && c.y === 0);
    const hpf = cmds.find((c) => c.name === "HPF_ON" && c.y === 0);
    const gain = cmds.find((c) => c.name === "HA_GAIN" && c.y === 0);
    expect(on!.vdValue).toBe(0);
    expect(uri(on!)).toBe("/vd/parameters/140:0:0?operation=value");
    expect(hpf!.vdValue).toBe(1);
    expect(uri(hpf!)).toBe("/vd/parameters/25:0:0?operation=value");
    expect(gain!.vdValue).toBe(-800);
    expect(uri(gain!)).toBe("/vd/parameters/1:0:0?operation=value");
  });

  it("maps a source's D.Gain to its own param, written once at its representative instance", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    setExclusiveConnection(plan, "in.aux:out", "ch_5_6:in", "source");
    plan.nodeParams["in.aux"] = { dGain: -24 };
    const cmds = planToCommands(model, plan).filter((c) => c.paramId === 9);
    // AUX D.Gain = param 9, written once to y0 (the unit carries it to y1, F03-G), -24 dB = -2400.
    expect(cmds.map((c) => uri(c))).toEqual(["/vd/parameters/9:0:0?operation=value"]);
    expect(cmds.every((c) => c.vdValue === -2400)).toBe(true);
    // It must NOT touch the analog A.Gain param 1.
    expect(planToCommands(model, plan).some((c) => c.paramId === 1)).toBe(false);
  });

  it("maps a stereo channel's fader/pan/ON to the 266/267/268 block", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const stereo = plan.connections.find((c) => c.from === "ch_5_6:out" && c.to === "bus.stereo:in");
    stereo!.params = { level: -6, pan: 63 };
    plan.nodeParams.ch_5_6 = { on: false };
    const cmds = planToCommands(model, plan);
    const fader = cmds.find((c) => c.name === "CH_FADER" && c.paramId === 266);
    const pan = cmds.find((c) => c.name === "CH_PAN" && c.paramId === 268);
    const on = cmds.find((c) => c.name === "CH_ON" && c.paramId === 267);
    // CH5/6 is stereo index 0; mono params 139/140/141 must not be used.
    expect(uri(fader!)).toBe("/vd/parameters/266:0:0?operation=value");
    expect(fader!.vdValue).toBe(-600);
    expect(uri(pan!)).toBe("/vd/parameters/268:0:0?operation=value");
    expect(uri(on!)).toBe("/vd/parameters/267:0:0?operation=value");
    expect(on!.vdValue).toBe(0);
  });

  it("encodes HPF frequency in 0.1 Hz units on mono channels", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { hpfFreq: 42.5 };
    plan.nodeParams.ch_5_6 = { hpfFreq: 42.5 };
    const cmds = planToCommands(model, plan);
    const freq = cmds.find((c) => c.name === "HPF_FREQ");
    // 42.5 Hz = broker 425 at param 26:0:0; stereo channels have no HPF.
    expect(freq!.vdValue).toBe(425);
    expect(uri(freq!)).toBe("/vd/parameters/26:0:0?operation=value");
    expect(cmds.filter((c) => c.name === "HPF_FREQ")).toHaveLength(1);
  });

  // 120 Hz was a detent of the earlier firmware and is not a stop of the 1.5 knob: a plan still
  // holding it sends the stop below, the nearest.
  it("sends an HPF frequency between two stops as the nearest stop", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { hpfFreq: 120 };
    plan.nodeParams.ch2 = { hpfFreq: 41 };
    const sent = planToCommands(model, plan)
      .filter((c) => c.name === "HPF_FREQ")
      .map((c) => `${c.node} ${c.vdValue}`);
    expect(sent).toEqual(["ch1 1180", "ch2 400"]);
  });

  // The link refuses a write outside 40 … 120 Hz, and one refused command stops the whole
  // write. A stop out there is therefore not emitted — and is followed instead, so a turn of
  // the unit's own knob still reaches the plan.
  it("leaves an HPF frequency outside the link's window out of the write, and follows it", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { hpfFreq: 250 };
    plan.nodeParams.ch2 = { hpfFreq: 37.5 };
    plan.nodeParams.ch3 = { hpfFreq: 125 };
    plan.nodeParams.ch4 = { hpfFreq: 118 };
    const hpf = (c: { name: string }): boolean => c.name === "HPF_FREQ";
    expect(
      planToCommands(model, plan)
        .filter(hpf)
        .map((c) => c.node),
    ).toEqual(["ch4"]);
    expect(hpfFreqLeftOut(model, plan)).toEqual([
      { node: "ch1", hz: 250, y: 0 },
      { node: "ch2", hz: 37.5, y: 1 },
      { node: "ch3", hz: 125, y: 2 },
    ]);
    expect(
      planToFollowOnlyAddrs(model, plan)
        .filter(hpf)
        .map((f) => `${f.node} ${f.param}:${f.x}:${f.y}`),
    ).toEqual(["ch1 26:0:0", "ch2 26:0:1", "ch3 26:0:2"]);
    // Nothing the emit builds after the skipped value is named as coming from it.
    const fromHpfFreq = [...planToCommandOrigins(model, plan).values()].filter((o) => o?.endsWith("hpfFreq"));
    expect(fromHpfFreq).toEqual([expect.stringContaining("ch4")]);
  });

  it("follows no HPF frequency the write carries, and names none as left out", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { hpfFreq: 40 };
    plan.nodeParams.ch2 = { hpfFreq: 118 };
    expect(hpfFreqLeftOut(model, plan)).toEqual([]);
    expect(planToFollowOnlyAddrs(model, plan).filter((f) => f.name === "HPF_FREQ")).toEqual([]);
  });

  it("omits HPF on stereo channels", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch_5_6 = { hpf: true };
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.name === "HPF_ON")).toBe(false);
  });

  it("emits +48V / Clip Safe at the jack and phase at the channel, and no jack switch off a MIC/LINE node", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch1:in", "source");
    setExclusiveConnection(plan, "in.aux:out", "ch_5_6:in", "source");
    plan.nodeParams.ch1 = { phase: true };
    plan.nodeParams["in.micline_1_2"] = { phantomL: true, clipSafeL: true };
    plan.nodeParams["in.aux"] = { phantomL: true, clipSafeL: true };
    const cmds = planToCommands(model, plan);
    const phantom = cmds.find((c) => c.name === "PHANTOM");
    const phase = cmds.find((c) => c.name === "PHASE");
    const clip = cmds.find((c) => c.name === "CLIP_SAFE");
    // Jack 1: +48V=param 0, Clip Safe=5 at y0; CH1's phase=24 at y0.
    expect(uri(phantom!)).toBe("/vd/parameters/0:0:0?operation=value");
    expect(phantom!.node).toBe("in.micline_1_2");
    expect(uri(phase!)).toBe("/vd/parameters/24:0:0?operation=value");
    expect(uri(clip!)).toBe("/vd/parameters/5:0:0?operation=value");
    // A digital source has neither +48V nor Clip Safe.
    expect(cmds.filter((c) => ["PHANTOM", "PHASE", "CLIP_SAFE"].includes(c.name))).toHaveLength(3);
  });

  // Clip Safe OFF landing together with an A.Gain write puts that A.Gain back, so the
  // switch goes out after the gain and the senders hold it for the gain's announcement.
  it("emits a jack's Clip Safe after its A.Gain", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch1:in", "source");
    plan.nodeParams["in.micline_1_2"] = { gainL: -5, clipSafeL: false };
    const jack = planToCommands(model, plan).filter((c) => c.node === "in.micline_1_2" && c.y === 0);
    const gain = jack.findIndex((c) => c.name === "HA_GAIN");
    const clip = jack.findIndex((c) => c.name === "CLIP_SAFE");
    expect(gain, "the A.Gain is emitted").toBeGreaterThanOrEqual(0);
    expect(clip, "the Clip Safe is emitted").toBeGreaterThan(gain);
  });

  it("emits independent L/R phase on a stereo channel (211/212)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch_5_6 = { phaseL: true, phaseR: false };
    const cmds = planToCommands(model, plan);
    const l = cmds.find((c) => c.name === "PHASE_L");
    const r = cmds.find((c) => c.name === "PHASE_R");
    // CH5/6 = stereo index 0: L=211:0:0, R=212:0:0, independent.
    expect(l!.vdValue).toBe(1);
    expect(uri(l!)).toBe("/vd/parameters/211:0:0?operation=value");
    expect(r!.vdValue).toBe(0);
    expect(uri(r!)).toBe("/vd/parameters/212:0:0?operation=value");
  });

  it("emits Insert FX on mono channels but not stereo", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { insertFx: 257 }; // Crunch
    plan.nodeParams.ch_5_6 = { insertFx: 257 };
    const cmds = planToCommands(model, plan).filter((c) => c.name === "INSERT_FX");
    // Mono CH1 = param 135 at y0, raw enum value 257; stereo has no insert FX.
    expect(cmds).toHaveLength(1);
    expect(cmds[0].vdValue).toBe(257);
    expect(uri(cmds[0])).toBe("/vd/parameters/135:0:0?operation=value");
  });

  it("emits output insert FX once at each output: STEREO, and a MIX at its first instance", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.stereo"] = { insertFx: 1793 }; // Compander-H
    plan.nodeParams["bus.mix1"] = { insertFx: 1792 }; // M.B.Comp
    const cmds = planToCommands(model, plan).filter((c) => c.name === "INSERT_FX");
    const stereo = cmds.filter((c) => c.paramId === 578);
    const mix = cmds.filter((c) => c.paramId === 671);
    // STEREO = 578 single; MIX1 = 671 at y0 alone: the unit moves y1 with it (the control package's F03-G).
    expect(stereo.map((c) => uri(c))).toEqual(["/vd/parameters/578:0:0?operation=value"]);
    expect(stereo[0].vdValue).toBe(1793);
    expect(mix.map((c) => uri(c))).toEqual(["/vd/parameters/671:0:0?operation=value"]);
    expect(mix[0].vdValue).toBe(1792);
    expect(mix[0].setting).toEqual({ model: "URX44V", id: "bus.insert-fx.type", target: { bus: "mix-1" } });
  });

  it("uses the URX22 INS FX selector/ON instances", () => {
    const u22 = getModel("URX22");
    expect(insertFxControl(u22, "ch1")).toMatchObject({ param: 135, onParam: 134, isOutput: false, instances: [0] });
    expect(insertFxControl(u22, "ch2")).toMatchObject({ param: 135, onParam: 134, isOutput: false, instances: [1] });
    expect(insertFxControl(u22, "bus.stereo")).toMatchObject({
      param: 578,
      onParam: 577,
      isOutput: true,
      instances: [0],
    });
    expect(insertFxControl(u22, "bus.mix1")).toMatchObject({
      param: 671,
      onParam: 670,
      isOutput: true,
      instances: [0, 1],
    });
    expect(insertFxControl(u22, "bus.mix2")).toMatchObject({
      param: 671,
      onParam: 670,
      isOutput: true,
      instances: [2, 3],
    });
    expect(insertFxControl(u22, "ch_3_4")).toBeNull();
  });

  // A URX22 plan carrying both shapes the emit loop can take: an input channel on a
  // single instance, and an output bus whose linked legs share one engine. One `it` per
  // claim — vitest stops at the first failure, so a bundled case leaves the second
  // claim unmeasured on the commit it is supposed to be a net for.
  const u22InsertFxPlan = (): ReturnType<typeof emptyPlan> => {
    const u22 = getModel("URX22");
    const plan = emptyPlan("URX22");
    ensureFixedConnections(u22, plan);
    plan.nodeParams.ch2 = { insertFx: 512, insertFxParams: { "18": 37 }, insertFxOn: false };
    plan.nodeParams["bus.mix2"] = { insertFx: 1792, insertFxParams: { "9": 99 }, insertFxOn: false };
    return plan;
  };

  // Every holder's selector goes before any engine value, and every engine value before any bypass:
  // the control package checks each value against every holder's selector, so a selector written
  // after a value of another holder's engine would leave that check reading the replaced effect.
  it("emits every insert-FX selector, then every engine value, then every bypass intent", () => {
    const cmds = planToCommands(getModel("URX22"), u22InsertFxPlan());
    const at = (pred: (c: VdCommand) => boolean): number[] => cmds.flatMap((c, i) => (pred(c) ? [i] : []));
    const selectors = at((c) => c.name === "INSERT_FX");
    const values = at((c) => c.name === "INSERT_FX_EFFECT" || c.name === "INSERT_FX_DRIVER");
    const ons = at((c) => c.name === "INSERT_FX_ON");
    expect(selectors.map((i) => [cmds[i].paramId, cmds[i].y, cmds[i].vdValue])).toEqual([
      [135, 1, 512],
      [671, 2, 1792],
    ]);
    expect(cmds.find((c) => c.paramId === 701 && c.y === 18)?.vdValue).toBe(37);
    expect(cmds.find((c) => c.paramId === 693 && c.y === 9)?.vdValue).toBe(99);
    expect(ons.map((i) => [cmds[i].paramId, cmds[i].y, cmds[i].vdValue])).toEqual([
      [134, 1, 0],
      [670, 2, 0],
    ]);
    // Max and min, so one command out of its group is a failure rather than an average.
    expect(Math.max(...selectors)).toBeLessThan(Math.min(...values));
    expect(Math.max(...values)).toBeLessThan(Math.min(...ons));
  });

  it("writes a MIX's selector and bypass once, at its first instance", () => {
    const cmds = planToCommands(getModel("URX22"), u22InsertFxPlan());
    expect(cmds.filter((c) => c.paramId === 671).map((c) => c.y)).toEqual([2]);
    expect(cmds.filter((c) => c.paramId === 670).map((c) => c.y)).toEqual([2]);
  });

  it("writes a linked MONO IN pair's insert FX at its primary alone, the unit moving the other member", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch3 = { stereoLink: true, insertFx: 1794, insertFxOn: false };
    plan.nodeParams.ch4 = { insertFx: 1794, insertFxOn: false };
    const cmds = planToCommands(model, plan);
    expect(cmds.filter((c) => c.paramId === 135).map((c) => c.y)).toEqual([2]);
    expect(cmds.filter((c) => c.paramId === 134).map((c) => c.y)).toEqual([2]);
    // Unlinked, each member writes its own.
    plan.nodeParams.ch3 = { ...plan.nodeParams.ch3, stereoLink: false };
    const apart = planToCommands(model, plan);
    expect(apart.filter((c) => c.paramId === 135).map((c) => c.y)).toEqual([2, 3]);
  });

  it("carries the control package's parameter setting on every engine value, and writes no Pitch mirror", () => {
    const cmds = planToCommands(getModel("URX22"), u22InsertFxPlan());
    const engine = cmds.filter((c) => c.name === "INSERT_FX_EFFECT" || c.name === "INSERT_FX_DRIVER");
    expect(engine.every((c) => c.setting !== undefined)).toBe(true);
    expect(cmds.find((c) => c.paramId === 701 && c.y === 18)?.setting).toEqual({
      model: "URX22",
      id: "channel.insert-fx.parameter",
      target: { channel: 2, effect: "pitch-fix", parameter: "speed" },
    });
    expect(cmds.find((c) => c.paramId === 693 && c.y === 9)?.setting?.target).toEqual({
      bus: "mix-2",
      effect: "multi-band-comp",
      parameter: "threshold",
      band: "low",
    });
    expect(cmds.some((c) => c.paramId === 701 && [9, 10, 11].includes(c.y))).toBe(false);
  });

  it("writes REV-X's Room Size before the rest of its array, Reverb Time carrying it", () => {
    const plan = defaultPlan("URX44V");
    const cmds = planToCommands(model, plan).filter((c) => c.paramId === 681 || c.paramId === 679);
    expect(cmds[0]!.paramId).toBe(679);
    expect(cmds[1]!.y).toBe(12);
    const time = cmds.find((c) => c.y === 7)!;
    expect(time.setting).toMatchObject({ id: "bus.fx.parameter", roomSize: cmds[1]!.vdValue });
  });

  it("emits COMP/EQ type on mono channels but not stereo", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { compEqType: 1 }; // SSMCS
    plan.nodeParams.ch_5_6 = { compEqType: 1 };
    const cmds = planToCommands(model, plan).filter((c) => c.name === "COMP_EQ_TYPE");
    // Mono CH1 = param 21 at y0, value 1 (SSMCS); stereo channels have none.
    expect(cmds).toHaveLength(1);
    expect(cmds[0].vdValue).toBe(1);
    expect(uri(cmds[0])).toBe("/vd/parameters/21:0:0?operation=value");
  });

  it("emits channel-strip section ON, swapping COMP/EQ bank by type", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // CH1 COMP->EQ: standard bank (GATE 28, COMP 34, EQ 44, all 1 = on).
    plan.nodeParams.ch1 = { gateOn: true, compOn: true, eqOn: false };
    // CH2 SSMCS: morphing bank (GATE 28, COMP 94, EQ 106, inverted: 0 = on).
    plan.nodeParams.ch2 = { compEqType: 1, compOn: true, eqOn: true };
    const cmds = planToCommands(model, plan);
    const at = (name: string, y: number) => cmds.find((c) => c.name === name && c.y === y);
    // CH1 (y0): GATE on = 1, COMP on = 1, EQ off = 0 (off is the on-complement).
    expect(at("GATE_ON", 0)!.vdValue).toBe(1);
    expect(at("COMP_ON", 0)!.vdValue).toBe(1);
    expect(uri(at("EQ_ON", 0)!)).toBe("/vd/parameters/44:0:0?operation=value");
    expect(at("EQ_ON", 0)!.vdValue).toBe(0);
    // CH2 (y1) SSMCS: COMP/EQ use the inverted 94/106 bank, on = 0.
    expect(uri(at("SSMCS_COMP_ON", 1)!)).toBe("/vd/parameters/94:0:1?operation=value");
    expect(at("SSMCS_COMP_ON", 1)!.vdValue).toBe(0);
    expect(uri(at("SSMCS_EQ_ON", 1)!)).toBe("/vd/parameters/106:0:1?operation=value");
    expect(at("SSMCS_EQ_ON", 1)!.vdValue).toBe(0);
  });

  it("emits only EQ (no COMP/GATE) on a stereo channel, param 213", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch_5_6 = { eqOn: false, compOn: true, gateOn: true };
    const cmds = planToCommands(model, plan);
    const eq = cmds.filter((c) => c.name === "STEREO_CH_EQ_ON");
    // Stereo EQ = 213 at stereo index 0, normal polarity: off = 0.
    expect(eq.map((c) => uri(c))).toEqual(["/vd/parameters/213:0:0?operation=value"]);
    expect(eq[0].vdValue).toBe(0);
    // No GATE/COMP on a stereo channel even though the params were set.
    expect(cmds.some((c) => ["GATE_ON", "COMP_ON", "SSMCS_COMP_ON"].includes(c.name))).toBe(false);
  });

  it("emits Hi-Z only on jacks 3/4, not other jacks", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch1:in", "source");
    setExclusiveConnection(plan, "in.micline_3_4:out", "ch3:in", "source");
    plan.nodeParams["in.micline_1_2"] = { hiZL: true };
    plan.nodeParams["in.micline_3_4"] = { hiZL: true };
    const cmds = planToCommands(model, plan).filter((c) => c.name === "HI_Z");
    // Jack 3 = param 6 at y2; jack 1 has no Hi-Z so it is dropped.
    expect(cmds).toHaveLength(1);
    expect(uri(cmds[0])).toBe("/vd/parameters/6:0:2?operation=value");
  });

  it("emits STEREO_MASTER_ON from the stereo bus node param", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.stereo"] = { on: false };
    const cmds = planToCommands(model, plan);
    const master = cmds.find((c) => c.name === "STEREO_MASTER_ON");
    expect(master!.vdValue).toBe(0);
    expect(uri(master!)).toBe("/vd/parameters/582:0:0?operation=value");
  });

  it("emits master balance for STEREO (583 single) and MIX (676 L/R-linked)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.stereo"] = { pan: -20 };
    plan.nodeParams["bus.mix1"] = { pan: 30 };
    const cmds = planToCommands(model, plan);
    const st = cmds.find((c) => c.name === "STEREO_MASTER_BAL");
    expect(st!.vdValue).toBe(-20);
    expect(uri(st!)).toBe("/vd/parameters/583:0:0?operation=value");
    expect(st!.setting).toEqual({ model: "URX44V", id: "bus.balance", target: { bus: "stereo" } });
    const mix = cmds.filter((c) => c.name === "OUT_MASTER_BAL");
    expect(mix.map((c) => `${uri(c)}=${c.vdValue}`)).toEqual(["/vd/parameters/676:0:0?operation=value=30"]);
  });

  it("emits the MIX → STEREO TO ST switch at the MIX L instance", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const c1 = plan.connections.find((c) => c.from === "bus.mix1:out" && c.to === "bus.stereo:in")!;
    c1.params = { on: true };
    const c2 = plan.connections.find((c) => c.from === "bus.mix2:out" && c.to === "bus.stereo:in")!;
    c2.params = { on: false };
    const cmds = planToCommands(model, plan).filter((c) => c.name === "TO_ST");
    expect(cmds.map((c) => `${uri(c)}=${c.vdValue}`)).toEqual([
      "/vd/parameters/677:0:0?operation=value=1",
      "/vd/parameters/677:0:2?operation=value=0",
    ]);
  });

  it("emits Pan Link at the MIX L instance", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.mix1"] = { panLink: true };
    plan.nodeParams["bus.mix2"] = { panLink: false };
    const cmds = planToCommands(model, plan).filter((c) => c.name === "PAN_LINK");
    expect(cmds.map((c) => `${uri(c)}=${c.vdValue}`)).toEqual([
      "/vd/parameters/589:0:0?operation=value=1",
      "/vd/parameters/589:0:2?operation=value=0",
    ]);
  });

  // While Pan Link is on the unit drives every send pan into that MIX from its source, and a
  // send pan written there moves the source instead — so none is written, for a mono channel,
  // a stereo channel or an FX channel alike, and the unlinked MIX next to it keeps its own.
  it("writes no send pan into a Pan-Linked MIX, and every send pan into an unlinked one", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.mix1"] = { panLink: true };
    plan.nodeParams["bus.mix2"] = { panLink: false };
    const sendPans = (): string[] =>
      planToCommands(model, plan)
        .filter((c) => c.name === "SEND_PAN")
        .map((c) => `${c.paramId}:${c.y}`);
    const into = (mix: "bus.mix1" | "bus.mix2"): string[] =>
      ["ch1", "ch_5_6", "bus.fx1"].flatMap((src) => {
        // Each send pan goes out once, at the send's L slot.
        const sc = sendControl(model, src, mix)!;
        return [`${sc.pan[0]}:${sc.y}`];
      });
    expect(into("bus.mix1").length).toBe(3);
    for (const a of into("bus.mix1")) expect(sendPans()).not.toContain(a);
    for (const a of into("bus.mix2")) expect(sendPans()).toContain(a);
    // The same plan with the link off writes them: the gate is the switch, not the route.
    plan.nodeParams["bus.mix1"] = { panLink: false };
    for (const a of into("bus.mix1")) expect(sendPans()).toContain(a);
  });

  // The switch has to reach the unit before the pans it governs. Written after them, a write
  // that turns Pan Link off would land its send pans while the MIX is still linked, and each
  // one would move its source's pan rather than the send's. BUS Type goes ahead of it: writing
  // it turns the unit's Pan Link off, so a Pan Link written before it is undone by it.
  it("writes BUS Type, then Pan Link, ahead of every source pan and send pan", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.mix1"] = { busType: 1, panLink: false };
    plan.nodeParams["bus.mix2"] = { busType: 0, panLink: false };
    const cmds = planToCommands(model, plan);
    const indices = (names: string[], ys?: number[]): number[] =>
      cmds.flatMap((c, i) => (names.includes(c.name) && (!ys || ys.includes(c.y)) ? [i] : []));
    const pans = indices(["CH_PAN", "FX_CHANNEL_BAL", "SEND_PAN"]);
    expect(pans.length).toBeGreaterThan(0);
    // Per MIX: its own BUS Type (both instances) ahead of its own Pan Link (the L instance).
    for (const ys of [
      [0, 1],
      [2, 3],
    ]) {
      const types = indices(["BUS_TYPE"], ys);
      const links = indices(["PAN_LINK"], ys);
      // Once each, at the MIX's L instance: the unit moves the R one with BUS Type.
      expect(types).toHaveLength(1);
      expect(links).toHaveLength(1);
      expect(Math.max(...types)).toBeLessThan(links[0]);
      expect(links[0]).toBeLessThan(Math.min(...pans));
    }
  });

  // One write at the primary links or unlinks the whole pair (the unit sets the partner's link
  // with it), and it goes out through the control package.
  it("emits Signal Type and PAN/BAL once each, at the pair's primary", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["ch1"] = { stereoLink: true, panBal: 1 };
    const sig = planToCommands(model, plan).filter((c) => c.name === "SIGNAL_TYPE");
    expect(sig.map((c) => uri(c))).toEqual(["/vd/parameters/23:0:0?operation=value"]);
    expect(sig[0].setting).toEqual({ model: "URX44V", id: "channel.stereo-link", target: { channel: 1 } });
    const pb = planToCommands(model, plan).filter((c) => c.name === "PAN_BAL");
    expect(pb).toHaveLength(1);
    expect(uri(pb[0])).toBe("/vd/parameters/891:0:0?operation=value");
    expect(pb[0].vdValue).toBe(1);
  });

  // The unit keeps a BAL written to an unlinked pair, but its channel view still reads PAN and the
  // write centres the pair's pans; the write bounds PAN/BAL the way a load does.
  it("writes PAN/BAL as PAN while the pair is not linked", () => {
    for (const [stereoLink, panBal, sent] of [
      [false, 1, 0],
      [undefined, 1, 0],
      [false, 0, 0],
      [true, 1, 1],
      [true, 0, 0],
    ] as const) {
      const plan = emptyPlan("URX44V");
      ensureFixedConnections(model, plan);
      plan.nodeParams["ch1"] = { stereoLink, panBal };
      const pb = planToCommands(model, plan).filter((c) => c.name === "PAN_BAL");
      expect(
        pb.map((c) => [uri(c), c.vdValue]),
        `stereoLink ${stereoLink}, panBal ${panBal}`,
      ).toEqual([["/vd/parameters/891:0:0?operation=value", sent]]);
    }
  });

  it("emits Signal Type / PAN-BAL before every pan the switch slams", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["ch1"] = { stereoLink: true, panBal: 0 };
    const cmds = planToCommands(model, plan);
    const indices = (names: string[]): number[] => cmds.flatMap((c, i) => (names.includes(c.name) ? [i] : []));
    const selectors = indices(["SIGNAL_TYPE", "PAN_BAL"]);
    const pans = indices(["CH_PAN", "SEND_PAN"]);
    expect(selectors.length).toBeGreaterThan(0);
    expect(pans.length).toBeGreaterThan(0);
    // Switching either selector makes the device slam the pair's CH_PAN and every
    // send pan, so a pan sent ahead of the selector is discarded rather than misread.
    expect(Math.max(...selectors)).toBeLessThan(Math.min(...pans));
  });

  it("emits SSMCS Sweet Spot Data as a 4-digit string write", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["ch1"] = { compEqType: 1, ssmcs: { sweetSpotData: 2 } };
    const writes = planToNameWrites(model, plan).filter((w) => w.param === 91);
    // It carries its catalog name, which a node's own name does not: that is what lets the
    // live flush see it is a sideEffect head. Both carry the node that owns them, which is
    // the node a head reads back and the node a scoped read covers. The control package writes it
    // as the channel's preset.
    expect(writes).toEqual([
      {
        param: 91,
        y: 0,
        value: "0002",
        name: "SWEET_SPOT_DATA",
        node: "ch1",
        setting: { model: "URX44V", id: "channel.ssmcs.preset", target: { channel: 1 } },
      },
    ]);
    const named = { ...plan, nodeNames: { ...plan.nodeNames, ch1: "KICK" } };
    const chName = planToNameWrites(model, named).find((w) => w.value === "KICK");
    expect(chName).toBeDefined();
    expect(chName?.name).toBeUndefined();
    expect(chName?.node).toBe("ch1");
    // COMP->EQ mode (not SSMCS) emits no preset write.
    plan.nodeParams["ch1"] = { compEqType: 0, ssmcs: { sweetSpotData: 2 } };
    expect(planToNameWrites(model, plan).filter((w) => w.param === 91)).toEqual([]);
  });

  it("emits a mono CH → MIX send once, at its L slot, with its tap", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // CH → MIX is a fixed (always-wired) send; set its params on the seeded wire.
    const conn = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.mix1:in")!;
    conn.params = { level: 5, pan: 100, tap: "pre" };
    const cmds = planToCommands(model, plan);
    // The send param ids are shared across channels (y selects ch1 = y0), so scope
    // to y0 to isolate ch1 from the other channels' also-seeded MIX1 sends.
    const lvl = cmds.filter((c) => c.name === "SEND_LEVEL" && c.y === 0 && [146, 152].includes(c.paramId));
    // MIX1 mono = base 146: level at 146 alone, 5 dB = 500, through the control package; the unit
    // moves the R slot (152) with it.
    expect(lvl.map((c) => [uri(c), c.vdValue])).toEqual([["/vd/parameters/146:0:0?operation=value", 500]]);
    expect(lvl[0]!.setting).toEqual({
      model: "URX44V",
      id: "send.level",
      target: { source: "channel-1", destination: "mix-1" },
    });
    // This send's ON param (base 146 → 148 at ch1's y0) is on; the param id is the send type and y
    // selects the channel, so scope to y0.
    const on = cmds.filter((c) => c.name === "SEND_ON" && c.y === 0 && [148, 154].includes(c.paramId));
    expect(on.map((c) => [c.paramId, c.vdValue])).toEqual([[148, 1]]);
    const tap = cmds.find((c) => c.name === "SEND_TAP");
    // PRE = 1, single param at base+5 = 151.
    expect(tap!.vdValue).toBe(1);
    expect(uri(tap!)).toBe("/vd/parameters/151:0:0?operation=value");
  });

  it("emits a stereo CH → MIX send from the 273-based block", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const conn = plan.connections.find((c) => c.from === "ch_5_6:out" && c.to === "bus.mix2:in")!;
    conn.params = { level: 0 };
    // Scope to ch_5_6 (stereo index y0) to isolate it from the other stereo
    // channels' also-seeded MIX2 sends (param ids shared, y selects the channel).
    const cmds = planToCommands(model, plan).filter(
      (c) => c.name === "SEND_LEVEL" && c.y === 0 && [285, 291].includes(c.paramId),
    );
    // Stereo MIX2 = base 273 + 12 = 285: level at 285 alone (the unit moves 291 with it), stereo
    // index y0, named by the channel's first number.
    expect(cmds.map((c) => uri(c))).toEqual(["/vd/parameters/285:0:0?operation=value"]);
    expect(cmds[0]!.setting?.target).toEqual({ source: "channel-5", destination: "mix-2" });
  });

  it("emits a CH → FX send as a single mono level/on, no pan, and no tap (read-only)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // CH → FX sends are fixed (always wired); set params on the seeded wires.
    const fx1 = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.fx1:in")!;
    fx1.params = { level: 7.2, pan: 50, tap: "pre" };
    const fx2 = plan.connections.find((c) => c.from === "ch_5_6:out" && c.to === "bus.fx2:in")!;
    fx2.params = { level: 0 };
    const cmds = planToCommands(model, plan);
    // Mono FX1 block base 193: level 194, on 196 (single, no pan). Scope to ch1
    // (y0) — the param ids are shared across channels.
    const monoLvl = cmds.filter((c) => c.name === "SEND_LEVEL" && c.paramId === 194 && c.y === 0);
    expect(monoLvl).toHaveLength(1);
    expect(monoLvl[0].vdValue).toBe(720);
    expect(cmds.find((c) => c.name === "SEND_ON" && c.paramId === 196 && c.y === 0)!.vdValue).toBe(1);
    // CH → FX taps are read-only (broker max_value=0 rejects a PRE write), so even a
    // tap="pre" wire emits no SEND_TAP for the FX block (193/197/320/324).
    expect(cmds.some((c) => c.name === "SEND_TAP" && [193, 197, 320, 324].includes(c.paramId))).toBe(false);
    // Stereo FX2 = base 320+4 = 324: level 325 (ch_5_6 = stereo index y0).
    expect(cmds.some((c) => c.name === "SEND_LEVEL" && c.paramId === 325 && c.y === 0)).toBe(true);
    // FX sends carry no pan.
    expect(cmds.some((c) => c.name === "SEND_PAN" && [195, 197].includes(c.paramId))).toBe(false);
  });

  it("emits an FX channel → MIX send once, at its L slot, with a single tap", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // FX1 → MIX1 is a fixed (always-wired) send; set its params on the seeded wire.
    // L slot base 342 (tap 342 / level 343 / BAL 344 / on 345), R slot base 347.
    // The param ids are shared across FX channels (y selects FX1=0 / FX2=1), so
    // scope to y0 to isolate FX1 from the also-seeded FX2 → MIX1 send.
    const conn = plan.connections.find((c) => c.from === "bus.fx1:out" && c.to === "bus.mix1:in")!;
    conn.params = { level: -22.4, pan: -11, tap: "pre", on: true };
    const cmds = planToCommands(model, plan);
    // Once, at the L slot, through the control package: the unit moves the R slot with it.
    const lvl = cmds.filter((c) => c.name === "SEND_LEVEL" && c.y === 0 && [343, 348].includes(c.paramId));
    expect(lvl.map((c) => [c.paramId, c.vdValue, c.setting?.id])).toEqual([[343, -2240, "send.level"]]);
    expect(lvl[0]!.setting?.target).toEqual({ source: "fx-1", destination: "mix-1" });
    const bal = cmds.filter((c) => c.name === "SEND_PAN" && c.y === 0 && [344, 349].includes(c.paramId));
    expect(bal.map((c) => [c.paramId, c.vdValue])).toEqual([[344, -11]]);
    const on = cmds.filter((c) => c.name === "SEND_ON" && c.y === 0 && [345, 350].includes(c.paramId));
    expect(on.map((c) => [c.paramId, c.vdValue])).toEqual([[345, 1]]);
    // Tap is written once on the L slot (342); the device links the R slot.
    const tap = cmds.filter((c) => c.name === "SEND_TAP" && c.y === 0 && [342, 347].includes(c.paramId));
    expect(tap).toHaveLength(1);
    expect(tap[0].paramId).toBe(342);
    expect(tap[0].vdValue).toBe(1);
  });

  it("emits SEND_ON = 0 for a fixed FX channel → MIX send turned off (params.on)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const conn = plan.connections.find((c) => c.from === "bus.fx1:out" && c.to === "bus.mix1:in")!;
    conn.params = { ...conn.params, on: false };
    const cmds = planToCommands(model, plan);
    // FX1 → MIX1 ON params 345 / 350 at y0 are off; the wire stays (fixed).
    const on = cmds.filter((c) => c.name === "SEND_ON" && c.y === 0 && [345, 350].includes(c.paramId));
    expect(on.map((c) => [c.paramId, c.vdValue])).toEqual([[345, 0]]);
  });

  it("emits the FX channel → STEREO main path as FX_CHANNEL_FADER / BAL", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // The fixed FX channel → STEREO send already exists; set its level / pan.
    const conn = plan.connections.find((c) => c.from === "bus.fx2:out" && c.to === "bus.stereo:in")!;
    conn.params = { level: -6, pan: 20 };
    const cmds = planToCommands(model, plan);
    // FX2 = y 1. Master fader 337, balance 339.
    expect(cmds.find((c) => c.name === "FX_CHANNEL_FADER" && c.paramId === 337 && c.y === 1)!.vdValue).toBe(-600);
    expect(cmds.find((c) => c.name === "FX_CHANNEL_BAL" && c.paramId === 339 && c.y === 1)!.vdValue).toBe(20);
  });

  // A MIX's second instance follows its first on the unit, so the control package writes the first
  // alone.
  it("emits output EQ ON for STEREO (498) and MIX (591), once at the first instance", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.stereo"] = { eqOn: false };
    plan.nodeParams["bus.mix1"] = { eqOn: false };
    const cmds = planToCommands(model, plan);
    const stereo = cmds.filter((c) => c.name === "STEREO_EQ_ON");
    const mix = cmds.filter((c) => c.name === "OUT_EQ_ON");
    expect(stereo.map((c) => uri(c))).toEqual(["/vd/parameters/498:0:0?operation=value"]);
    expect(stereo[0].vdValue).toBe(0);
    expect(mix.map((c) => uri(c))).toEqual(["/vd/parameters/591:0:0?operation=value"]);
    expect(mix.every((c) => c.vdValue === 0)).toBe(true);
  });

  it("emits output PEQ band values: STEREO and MIX once at the first instance, encodings", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // STEREO LOW band: HPF type, 200 Hz, +6 dB. MIX1 HIGH-MID band: Q 2.0.
    plan.nodeParams["bus.stereo"] = { eqBands: [{ type: EQ_TYPE_PASS, freq: 200, gain: 6 }] };
    plan.nodeParams["bus.mix1"] = { eqBands: [{}, {}, { q: 2 }] };
    const cmds = planToCommands(model, plan);
    // STEREO band1 block base = 498 + 5 = 503; type 504, freq 506, gain 507, single y0.
    const sType = cmds.find((c) => c.name === "EQ_BAND_TYPE" && c.paramId === 504);
    expect(uri(sType!)).toBe("/vd/parameters/504:0:0?operation=value");
    expect(sType!.vdValue).toBe(EQ_TYPE_PASS);
    expect(cmds.find((c) => c.paramId === 506)!.vdValue).toBe(2000); // 200 Hz × 10
    expect(cmds.find((c) => c.paramId === 507)!.vdValue).toBe(600); // +6 dB centi
    // A pass filter still writes freq/type; gain was set so it is emitted too.
    // MIX1 band3 (HIGH-MID) Q = param 596 + 10 + 2 = 608, at the L instance alone.
    const mq = cmds.filter((c) => c.name === "EQ_BAND_Q" && c.paramId === 608);
    expect(mq.map((c) => uri(c))).toEqual(["/vd/parameters/608:0:0?operation=value"]);
    expect(mq.every((c) => c.vdValue === 200)).toBe(true); // Q 2.0 × 100
  });

  // The wire takes any 0.01 of Q and holds it, so a Q a scene held between two of the knob's
  // stops goes out as it is held rather than moved onto the stop nearest it.
  it("sends a band Q held between the knob's stops as it is held", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.mix1"] = { eqBands: [{}, {}, { q: 0.7 }] };
    const mq = planToCommands(model, plan).filter((c) => c.name === "EQ_BAND_Q" && c.paramId === 608);
    expect(mq.map((c) => c.vdValue)).toEqual([70]);
  });

  it("does not emit a filter type for the fixed-peaking mid bands", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // Set a type on band2 (mid, fixed peaking) — it must be dropped.
    plan.nodeParams["bus.stereo"] = { eqBands: [{}, { type: 2, gain: 3 }] };
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.name === "EQ_BAND_TYPE")).toBe(false);
    // The gain on that band still emits (param 503 + 5 + 4 = 512).
    expect(cmds.find((c) => c.paramId === 512)!.vdValue).toBe(300);
  });

  it("emits input PEQ in COMP->EQ mode (base 49) but not SSMCS", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // CH1 COMP->EQ: LOW band gain +12 dB → 49+4 = 53 at input y0.
    plan.nodeParams.ch1 = { eqBands: [{ gain: 12 }] };
    // CH2 SSMCS: no 4-band PEQ, so its band values are dropped.
    plan.nodeParams.ch2 = { compEqType: 1, eqBands: [{ gain: 6 }] };
    const cmds = planToCommands(model, plan);
    const ch1 = cmds.find((c) => c.name === "EQ_BAND_GAIN" && c.y === 0);
    expect(uri(ch1!)).toBe("/vd/parameters/53:0:0?operation=value");
    expect(ch1!.vdValue).toBe(1200);
    // CH2 (y1) in SSMCS emits no band gain (no PEQ there).
    expect(cmds.some((c) => c.name === "EQ_BAND_GAIN" && c.y === 1)).toBe(false);
  });

  it("emits input PEQ for a stereo channel at base 218", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // Stereo CH5/6 HIGH band gain -3 dB → 218 + 15 + 4 = 237 at stereo index 0.
    plan.nodeParams.ch_5_6 = { eqBands: [{}, {}, {}, { gain: -3 }] };
    const cmds = planToCommands(model, plan);
    const eq = cmds.find((c) => c.name === "EQ_BAND_GAIN" && c.paramId === 237);
    expect(uri(eq!)).toBe("/vd/parameters/237:0:0?operation=value");
    expect(eq!.vdValue).toBe(-300);
  });

  it("emits EQ 1-knob ON/TYPE/LEVEL at the EQ-ON+2/3/4 ids (mono input 46/47/48)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { eqOneKnob: { on: true, type: 1, level: 80 } };
    const cmds = planToCommands(model, plan);
    expect(cmds.find((c) => c.name === "EQ_ONE_KNOB_ON" && c.paramId === 46)!.vdValue).toBe(1);
    expect(cmds.find((c) => c.name === "EQ_ONE_KNOB_TYPE" && c.paramId === 47)!.vdValue).toBe(1); // Vocal
    expect(cmds.find((c) => c.name === "EQ_ONE_KNOB_LEVEL" && c.paramId === 48)!.vdValue).toBe(80);
    expect(uri(cmds.find((c) => c.name === "EQ_ONE_KNOB_LEVEL")!)).toBe("/vd/parameters/48:0:0?operation=value");
  });

  it("skips the 4-band PEQ commands when 1-knob is on (device drives the bands)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { eqOneKnob: { on: true }, eqBands: [{ gain: 12 }] };
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.name === "EQ_BAND_GAIN" && c.y === 0)).toBe(false);
    // With 1-knob off, the bands emit as usual.
    plan.nodeParams.ch1 = { eqOneKnob: { on: false }, eqBands: [{ gain: 12 }] };
    expect(planToCommands(model, plan).some((c) => c.name === "EQ_BAND_GAIN" && c.y === 0)).toBe(true);
  });

  // The unit computes the bands from the base curve at a Level that changes, and ON and a type
  // write replace the base: so the base goes after the type, the level after the base, and the
  // level carries the neighbouring value a sender writes first once the base has gone out.
  it("sends the 1-knob base curve between the type and the level while the knob is on at Intensity", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const base = { low: -6, lowMid: -4, highMid: 4, high: 6 };
    plan.nodeParams.ch3 = { eqOneKnob: { on: true, type: 0, level: 50 }, eqOneKnobBase: base };
    const chain = planToCommands(model, plan).filter((c) => c.name.startsWith("EQ_ONE_KNOB") && c.y === 2);
    expect(chain.map((c) => [c.name, c.paramId, c.vdValue])).toEqual([
      ["EQ_ONE_KNOB_ON", 46, 1],
      ["EQ_ONE_KNOB_TYPE", 47, 0],
      ["EQ_ONE_KNOB_BASE_GAIN", 73, -600],
      ["EQ_ONE_KNOB_BASE_GAIN", 78, -400],
      ["EQ_ONE_KNOB_BASE_GAIN", 83, 400],
      ["EQ_ONE_KNOB_BASE_GAIN", 88, 600],
      ["EQ_ONE_KNOB_LEVEL", 48, 50],
    ]);
    expect(new Set(chain.map((c) => c.group)).size).toBe(1);
    expect(chain[0].group).toBeDefined();
    for (const c of chain.slice(2, 6)) expect(c.resend).toEqual({ after: ["EQ_ONE_KNOB_ON", "EQ_ONE_KNOB_TYPE"] });
    expect(chain[6].resend).toEqual({ after: ["EQ_ONE_KNOB_BASE_GAIN"], lead: 51 });
    // At the top of the range the neighbour is below it.
    plan.nodeParams.ch3 = { eqOneKnob: { on: true, type: 0, level: 100 }, eqOneKnobBase: base };
    const top = planToCommands(model, plan).find((c) => c.name === "EQ_ONE_KNOB_LEVEL" && c.y === 2);
    expect(top!.resend?.lead).toBe(99);
    // A gain past the band's own window is sent at its edge.
    plan.nodeParams.ch3 = { eqOneKnob: { on: true, type: 0, level: 50 }, eqOneKnobBase: { low: 30 } };
    const edge = planToCommands(model, plan).find((c) => c.name === "EQ_ONE_KNOB_BASE_GAIN" && c.y === 2);
    expect(edge!.vdValue).toBe(1800);
  });

  it("leaves the 1-knob base curve out while the knob is off, at a preset type, or with no base", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const base = { low: -6, lowMid: -4, highMid: 4, high: 6 };
    for (const node of [
      { eqOneKnob: { on: false, type: 0, level: 50 }, eqOneKnobBase: base },
      { eqOneKnob: { on: true, type: 1, level: 50 }, eqOneKnobBase: base },
      { eqOneKnob: { on: true, type: 0, level: 50 } },
    ]) {
      plan.nodeParams.ch3 = node;
      const cmds = planToCommands(model, plan);
      expect(
        cmds.some((c) => c.name === "EQ_ONE_KNOB_BASE_GAIN"),
        JSON.stringify(node),
      ).toBe(false);
      expect(cmds.find((c) => c.name === "EQ_ONE_KNOB_LEVEL" && c.y === 2)!.resend).toBeUndefined();
    }
  });

  // The load bounds a base gain that is a number and leaves anything else where it is, since the
  // factory carries no base: such a gain is not sent, and the rest of the base still goes out.
  it("sends only the base gains that are numbers", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const base = { low: "x", lowMid: null, highMid: Number.NaN, high: 3 } as unknown as Record<string, number>;
    plan.nodeParams.ch3 = { eqOneKnob: { on: true, type: 0, level: 50 }, eqOneKnobBase: base };
    const cmds = planToCommands(model, plan).filter((c) => c.y === 2);
    expect(cmds.filter((c) => c.name === "EQ_ONE_KNOB_BASE_GAIN").map((c) => [c.paramId, c.vdValue])).toEqual([
      [88, 300],
    ]);
    expect(cmds.find((c) => c.name === "EQ_ONE_KNOB_LEVEL")!.resend?.lead).toBe(51);
  });

  it("addresses the 1-knob base curve 25 params past each EQ-ON anchor (stereo CH 238, STEREO 523, MIX 616)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const base = { low: 1, lowMid: 2, highMid: 3, high: 4 };
    plan.nodeParams.ch_5_6 = { eqOneKnob: { on: true, type: 0, level: 60 }, eqOneKnobBase: base };
    plan.nodeParams["bus.stereo"] = { eqOneKnob: { on: true, type: 0, level: 60 }, eqOneKnobBase: base };
    plan.nodeParams["bus.mix1"] = { eqOneKnob: { on: true, type: 0, level: 60 }, eqOneKnobBase: base };
    const at = (ids: number[]) =>
      planToCommands(model, plan)
        .filter((c) => c.name === "EQ_ONE_KNOB_BASE_GAIN" && ids.includes(c.paramId))
        .map((c) => [c.paramId, c.y, c.vdValue]);
    expect(at([242, 247, 252, 257])).toEqual([
      [242, 0, 100],
      [247, 0, 200],
      [252, 0, 300],
      [257, 0, 400],
    ]);
    expect(at([527, 532, 537, 542]).map(([id]) => id)).toEqual([527, 532, 537, 542]);
    // A MIX writes its first instance; the unit moves the second with it.
    expect(at([620, 625, 630, 635])).toEqual([
      [620, 0, 100],
      [625, 0, 200],
      [630, 0, 300],
      [635, 0, 400],
    ]);
  });

  // The base gains are the control package's settings, and a read of each address names the same one.
  it("writes the 1-knob base curve through the package's base-gain settings, and reads it back as them", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const base = { low: 1, lowMid: 2, highMid: 3, high: 4 };
    for (const id of ["ch3", "ch_5_6", "bus.stereo", "bus.mix1"])
      plan.nodeParams[id] = { eqOneKnob: { on: true, type: 0, level: 60 }, eqOneKnobBase: base };
    const sent = planToCommands(model, plan).filter((c) => c.name === "EQ_ONE_KNOB_BASE_GAIN");
    expect(sent.map((c) => [c.paramId, c.setting?.id, c.setting?.target])).toEqual([
      [73, "channel.eq.one-knob.base-gain", { channel: 3, band: "low" }],
      [78, "channel.eq.one-knob.base-gain", { channel: 3, band: "low-mid" }],
      [83, "channel.eq.one-knob.base-gain", { channel: 3, band: "high-mid" }],
      [88, "channel.eq.one-knob.base-gain", { channel: 3, band: "high" }],
      [242, "channel.eq.one-knob.base-gain", { channel: 5, band: "low" }],
      [247, "channel.eq.one-knob.base-gain", { channel: 5, band: "low-mid" }],
      [252, "channel.eq.one-knob.base-gain", { channel: 5, band: "high-mid" }],
      [257, "channel.eq.one-knob.base-gain", { channel: 5, band: "high" }],
      [527, "bus.peq.one-knob.base-gain", { bus: "stereo", band: "low" }],
      [532, "bus.peq.one-knob.base-gain", { bus: "stereo", band: "low-mid" }],
      [537, "bus.peq.one-knob.base-gain", { bus: "stereo", band: "high-mid" }],
      [542, "bus.peq.one-knob.base-gain", { bus: "stereo", band: "high" }],
      [620, "bus.peq.one-knob.base-gain", { bus: "mix-1", band: "low" }],
      [625, "bus.peq.one-knob.base-gain", { bus: "mix-1", band: "low-mid" }],
      [630, "bus.peq.one-knob.base-gain", { bus: "mix-1", band: "high-mid" }],
      [635, "bus.peq.one-knob.base-gain", { bus: "mix-1", band: "high" }],
    ]);
    for (const c of sent) {
      const read = c.node?.startsWith("bus.")
        ? outputSettingAt(model, c.node, c.paramId, c.y)
        : processingSettingAt(model, c.node!, c.paramId);
      expect(read, `${c.paramId} on ${c.node}`).toEqual(c.setting);
    }
  });

  it("emits EQ 1-knob for output STEREO (500/501/502) and MIX (593-595, once at the first instance)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.stereo"] = { eqOneKnob: { on: true, type: 2, level: 60 } }; // Loudness
    plan.nodeParams["bus.mix1"] = { eqOneKnob: { on: true, type: 2, level: 50 } };
    const cmds = planToCommands(model, plan);
    expect(cmds.find((c) => c.name === "EQ_ONE_KNOB_TYPE" && c.paramId === 501)!.vdValue).toBe(2);
    expect(cmds.find((c) => c.name === "EQ_ONE_KNOB_LEVEL" && c.paramId === 502)!.vdValue).toBe(60);
    // MIX 1 writes its first instance (y0); the second follows it on the unit.
    const mixLevel = cmds.filter((c) => c.name === "EQ_ONE_KNOB_LEVEL" && c.paramId === 595);
    expect(mixLevel.map((c) => c.y)).toEqual([0]);
    expect(mixLevel.every((c) => c.vdValue === 50)).toBe(true);
  });

  it("emits GATE/COMP detail values with the right encodings", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = {
      gate: { threshold: -40, attack: 10.12, hold: 10.1, decay: 100.1 },
      comp: { threshold: -30, ratio: 4, knee: 0, gain: 6, attack: 20.17, release: 200.3 },
    };
    const cmds = planToCommands(model, plan);
    const v = (name: string) => cmds.find((c) => c.name === name && c.y === 0)!.vdValue;
    // GATE: threshold centi-dB; attack µs; hold ×100; decay ×10.
    expect(v("GATE_THRESHOLD")).toBe(-4000);
    expect(v("GATE_ATTACK")).toBe(10120);
    expect(v("GATE_HOLD")).toBe(1010);
    expect(v("GATE_DECAY")).toBe(1001);
    // COMP: threshold/gain centi-dB; ratio ×100; knee enum; attack µs; release ×10.
    expect(v("COMP_THRESHOLD")).toBe(-3000);
    expect(v("COMP_RATIO")).toBe(400);
    expect(v("COMP_KNEE")).toBe(0);
    expect(v("COMP_GAIN")).toBe(600);
    expect(v("COMP_ATTACK")).toBe(20170);
    expect(v("COMP_RELEASE")).toBe(2003);
  });

  it("emits COMP Auto Makeup / 1-knob params", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { comp: { autoMakeup: true, oneKnob: true, oneKnobLevel: 50 } };
    const cmds = planToCommands(model, plan);
    expect(uri(cmds.find((c) => c.name === "COMP_AUTO_MAKEUP")!)).toBe("/vd/parameters/41:0:0?operation=value");
    expect(cmds.find((c) => c.name === "COMP_AUTO_MAKEUP")!.vdValue).toBe(1);
    expect(cmds.find((c) => c.name === "COMP_ONE_KNOB")!.vdValue).toBe(1);
    // 1-knob level is a raw 0-100 value (param 43).
    const lvl = cmds.find((c) => c.name === "COMP_ONE_KNOB_LEVEL")!;
    expect(uri(lvl)).toBe("/vd/parameters/43:0:0?operation=value");
    expect(lvl.vdValue).toBe(50);
  });

  it("skips the COMP values the 1-knob drives while it is on", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const comp = { threshold: -18, ratio: 3, gain: 6, knee: 1, attack: 20, release: 150, autoMakeup: false };
    plan.nodeParams.ch1 = { comp: { ...comp, oneKnob: true, oneKnobLevel: 50 } };
    const on = planToCommands(model, plan).filter((c) => c.node === "ch1");
    const has = (list: typeof on, name: string): boolean => list.some((c) => c.name === name);
    const driven = ["COMP_THRESHOLD", "COMP_RATIO", "COMP_GAIN", "COMP_KNEE", "COMP_ATTACK", "COMP_RELEASE"];
    for (const name of driven) expect(has(on, name)).toBe(false);
    // Only those six. Auto Makeup and the knob's own two params are the write.
    for (const name of ["COMP_AUTO_MAKEUP", "COMP_ONE_KNOB", "COMP_ONE_KNOB_LEVEL"]) expect(has(on, name)).toBe(true);

    // Off: the plan authors all six again.
    plan.nodeParams.ch1 = { comp: { ...comp, oneKnob: false, oneKnobLevel: 50 } };
    const off = planToCommands(model, plan).filter((c) => c.node === "ch1");
    for (const name of driven) expect(has(off, name)).toBe(true);

    // The escape hatch reaches them while it is on, for a caller that wants every
    // address the unit holds rather than the ones the plan authors.
    plan.nodeParams.ch1 = { comp: { ...comp, oneKnob: true, oneKnobLevel: 50 } };
    const all = planToCommands(model, plan, "all", { includeDeviceDriven: true }).filter((c) => c.node === "ch1");
    for (const name of driven) expect(has(all, name)).toBe(true);
  });

  // Auto Makeup computes the gain whenever the threshold or the ratio moves, so the writer
  // leaves the gain to the unit while it is on and follows it instead. Sent, a converge
  // sharing the flush writes the plan's stale gain back over the one the unit computed.
  it("skips the COMP gain Auto Makeup drives while it is on, and follows it", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const comp = { threshold: -18, ratio: 3, gain: 6, knee: 1, attack: 20, release: 150, oneKnob: false };
    const ch1 = (p: Plan): string[] =>
      planToCommands(model, p)
        .filter((c) => c.node === "ch1")
        .map((c) => c.name);
    const followed = (p: Plan): string[] =>
      planToFollowOnlyAddrs(model, p)
        .filter((f) => f.node === "ch1" && f.name.startsWith("COMP_"))
        .map((f) => `${f.name} ${f.param}:${f.x}:${f.y}`);
    const y = channelDynamics(model, "ch1", COMP_EQ_COMP_FIRST)!.y;

    plan.nodeParams.ch1 = { comp: { ...comp, autoMakeup: true } };
    expect(ch1(plan)).not.toContain("COMP_GAIN");
    for (const name of ["COMP_THRESHOLD", "COMP_RATIO", "COMP_KNEE", "COMP_ATTACK", "COMP_RELEASE", "COMP_AUTO_MAKEUP"])
      expect(ch1(plan), name).toContain(name);
    expect(followed(plan)).toEqual([`COMP_GAIN ${PARAMS.COMP_GAIN.id}:0:${y}`]);

    // Off: the plan authors the gain again, and nothing is followed in its place.
    plan.nodeParams.ch1 = { comp: { ...comp, autoMakeup: false } };
    expect(ch1(plan)).toContain("COMP_GAIN");
    expect(followed(plan)).toEqual([]);

    // With the 1-knob on as well it is the knob's set, whose level is a refetch head.
    plan.nodeParams.ch1 = { comp: { ...comp, autoMakeup: true, oneKnob: true, oneKnobLevel: 50 } };
    expect(ch1(plan)).not.toContain("COMP_GAIN");
    expect(followed(plan)).toEqual([]);
  });

  it("drops COMP detail in SSMCS mode but keeps GATE", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { compEqType: 1, gate: { threshold: -40 }, comp: { threshold: -30 } };
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.name === "GATE_THRESHOLD")).toBe(true);
    expect(cmds.some((c) => c.name === "COMP_THRESHOLD")).toBe(false);
  });

  it("emits SSMCS detail (raw) only in SSMCS mode on mono channels", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = {
      compEqType: 1,
      ssmcs: {
        on: true,
        compDrive: 100,
        morphing: 16,
        outGain: 180,
        comp: { attack: 170, release: 159, ratio: 60, knee: 1, threshold: 100, makeup: 70 },
        sc: { on: true, q: 12, freq: 30, gain: 133 },
        eq: {
          low: { on: true, freq: 32, gain: 180 },
          mid: { on: true, q: 12, freq: 72, gain: 243 },
          high: { on: true, freq: 112, gain: 180 },
        },
      },
    };
    const cmds = planToCommands(model, plan);
    const at = (name: string) => cmds.find((c) => c.name === name && c.y === 0);
    // Master ON (89), Comp Drive (95), Morphing (93), Out Gain (117) — raw, y0.
    expect(uri(at("SSMCS_ON")!)).toBe("/vd/parameters/89:0:0?operation=value");
    expect(at("SSMCS_COMP_DRIVE")!.vdValue).toBe(100);
    expect(uri(at("SSMCS_MORPHING")!)).toBe("/vd/parameters/93:0:0?operation=value");
    expect(at("SSMCS_OUT_GAIN")!.vdValue).toBe(180);
    // Comp detail raw, Mid Q (111), High freq (115).
    expect(at("SSMCS_COMP_RATIO")!.vdValue).toBe(60);
    expect(at("SSMCS_COMP_THRESHOLD")!.vdValue).toBe(100);
    expect(at("SSMCS_SC_FREQ")!.vdValue).toBe(30);
    expect(uri(at("SSMCS_EQ_MID_Q")!)).toBe("/vd/parameters/111:0:0?operation=value");
    expect(at("SSMCS_EQ_HIGH_FREQ")!.vdValue).toBe(112);
    // Low/High bands carry no Q.
    expect(cmds.some((c) => c.name === ("SSMCS_EQ_LOW_Q" as never))).toBe(false);
  });

  // The SSMCS compressor's internal Threshold and Makeup: one definition each, and every path
  // through it — the write, the plan's bound, and the order and count of the strip's commands.
  describe("the SSMCS internal settings", () => {
    const [threshold, makeup] = SSMCS_INTERNAL_SETTINGS;

    it("are Threshold and Makeup, each an integer 0..200 at its own catalog row", () => {
      expect(SSMCS_INTERNAL_SETTINGS.map((s) => [s.key, s.name, s.min, s.max])).toEqual([
        ["threshold", "SSMCS_COMP_THRESHOLD", 0, 200],
        ["makeup", "SSMCS_COMP_MAKEUP", 0, 200],
      ]);
      expect([PARAMS.SSMCS_COMP_THRESHOLD.id, PARAMS.SSMCS_COMP_MAKEUP.id]).toEqual([100, 101]);
    });

    it.each(MODEL_IDS)("target exactly the MONO IN channels of the %s", (id) => {
      const m = getModel(id);
      const targets = m.nodes.flatMap((n) => {
        const y = ssmcsInternalTarget(m, n.id);
        return y === null ? [] : [[n.id, y]];
      });
      const mono = id === "URX22" ? 2 : 4;
      expect(targets).toEqual(Array.from({ length: mono }, (_, i) => [`ch${i + 1}`, i]));
      // A mono id the model does not have is no target either.
      expect(ssmcsInternalTarget(m, `ch${mono + 1}`)).toBeNull();
    });

    it.each([0, 200])("write %d once, at x 0 and the channel's y", (v) => {
      for (const s of SSMCS_INTERNAL_SETTINGS) {
        const c = ssmcsInternalCommand(getModel("URX22"), "ch2", s, v);
        expect(uri(c)).toBe(`/vd/parameters/${PARAMS[s.name].id}:0:1?operation=value`);
        expect([c.name, c.planValue, c.vdValue]).toEqual([s.name, v, v]);
      }
    });

    it.each([[-1], [201], [99.5], [0.25], [Number.NaN], [Infinity], ["100"], [null], [undefined], [true]])(
      "refuse %s rather than move it onto the range",
      (v) => {
        for (const s of SSMCS_INTERNAL_SETTINGS)
          expect(() => ssmcsInternalCommand(model, "ch1", s, v)).toThrow(RangeError);
      },
    );

    it.each(["ch_5_6", "bus.stereo", "ch5"])("refuse %s as a target", (node) => {
      expect(() => ssmcsInternalCommand(model, node, threshold, 100)).toThrow(RangeError);
    });

    const ssmcsPlan = (comp: Record<string, number>) => {
      const plan = emptyPlan("URX44V");
      ensureFixedConnections(model, plan);
      plan.nodeParams.ch3 = { compEqType: 1, ssmcs: { compDrive: 100, comp: { attack: 170, knee: 1, ...comp } } };
      return planToCommands(model, plan).filter((c) => c.name.startsWith("SSMCS_COMP_"));
    };

    it("send a plan's values through that write, once each and after the knee", () => {
      for (const v of [0, 70, 100, 200]) {
        const cmds = ssmcsPlan({ threshold: v, makeup: v });
        expect(cmds.map((c) => c.name)).toEqual([
          "SSMCS_COMP_DRIVE",
          "SSMCS_COMP_ATTACK",
          "SSMCS_COMP_KNEE",
          "SSMCS_COMP_THRESHOLD",
          "SSMCS_COMP_MAKEUP",
        ]);
        for (const c of cmds.slice(3)) expect([uri(c), c.vdValue]).toEqual([uri({ ...c, x: 0, y: 2 }), v]);
      }
    });

    it("send nothing for a value the plan does not hold", () => {
      const names = ssmcsPlan({ makeup: 70 }).map((c) => c.name);
      expect(names).not.toContain("SSMCS_COMP_THRESHOLD");
      expect(names.filter((n) => n === "SSMCS_COMP_MAKEUP")).toHaveLength(1);
    });

    // A document's value outside the set never reaches the write: the load bounds it (rawRule),
    // and the emit bounds a hand-built plan the same way before the write admits it.
    it("bound a hand-built plan's value the way the load does", () => {
      const at = (cmds: VdCommand[], name: string) => cmds.find((c) => c.name === name)?.vdValue;
      const cmds = ssmcsPlan({ threshold: 250, makeup: 69.6 });
      expect([at(cmds, threshold.name), at(cmds, makeup.name)]).toEqual([200, 70]);
    });
  });

  it("emits no SSMCS detail in COMP->EQ mode", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { compEqType: 0, ssmcs: { compDrive: 100 } };
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.name.startsWith("SSMCS_"))).toBe(false);
  });

  it("emits no GATE/COMP detail on a stereo channel", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch_5_6 = { gate: { threshold: -40 }, comp: { threshold: -30 } };
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.name === "GATE_THRESHOLD" || c.name === "COMP_THRESHOLD")).toBe(false);
  });

  it("emits Ducker ON at its parent stereo channel's instance", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // out.ducker1 hangs under the first stereo channel (ch_5_6 = stereo index 0).
    plan.nodeParams["out.ducker1"] = { duckerOn: true };
    const cmds = planToCommands(model, plan);
    const d = cmds.find((c) => c.name === "DUCKER_ON");
    expect(uri(d!)).toBe("/vd/parameters/258:0:0?operation=value");
    expect(d!.vdValue).toBe(1);
  });

  it("emits Ducker detail values at the parent stereo channel's instance", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // out.ducker1 → ch_5_6 (stereo index 0). Decay shares the ×10 release scale.
    plan.nodeParams["out.ducker1"] = { ducker: { threshold: -50, range: -20, attack: 25.63, decay: 1500 } };
    const cmds = planToCommands(model, plan);
    const v = (name: string) => cmds.find((c) => c.name === name && c.y === 0)!;
    expect(v("DUCKER_THRESHOLD").vdValue).toBe(-5000);
    expect(v("DUCKER_RANGE").vdValue).toBe(-2000);
    expect(v("DUCKER_ATTACK").vdValue).toBe(25630);
    // 1500 ms × 10 = 15000 (within the widened release clamp, not truncated).
    expect(v("DUCKER_DECAY").vdValue).toBe(15000);
    expect(uri(v("DUCKER_DECAY"))).toBe("/vd/parameters/263:0:0?operation=value");
  });

  it("emits the STEREO master fader on its single instance", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.stereo"] = { level: 2 };
    const cmds = planToCommands(model, plan);
    const fader = cmds.filter((c) => c.name === "STEREO_MASTER_FADER");
    expect(fader).toHaveLength(1);
    expect(fader[0].vdValue).toBe(200);
    expect(uri(fader[0])).toBe("/vd/parameters/581:0:0?operation=value");
  });

  it("emits the MIX output fader once, at its L instance, through the control package", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.mix2"] = { level: 1.2 };
    const cmds = planToCommands(model, plan).filter((c) => c.name === "OUT_FADER");
    // MIX2 = param 674 at y2; the unit moves y3 with it. 1.2 dB = 120.
    expect(cmds.map((c) => [uri(c), c.vdValue, c.setting])).toEqual([
      ["/vd/parameters/674:0:2?operation=value", 120, { model: "URX44V", id: "bus.fader", target: { bus: "mix-2" } }],
    ]);
  });

  it("emits MONITOR_LEVEL for the monitor buses", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["bus.mon1"] = { level: -6 };
    plan.nodeParams["bus.mon2"] = { level: 0 };
    const cmds = planToCommands(model, plan);
    const m1 = cmds.find((c) => c.name === "MONITOR_LEVEL" && c.y === 0);
    const m2 = cmds.find((c) => c.name === "MONITOR_LEVEL" && c.y === 1);
    expect(m1!.vdValue).toBe(-600);
    expect(uri(m1!)).toBe("/vd/parameters/724:0:0?operation=value");
    expect(m2!.vdValue).toBe(0);
    expect(uri(m2!)).toBe("/vd/parameters/724:0:1?operation=value");
  });

  it("emits PHONES level per monitor (PHONES 1 ↔ mon1 = y0, PHONES 2 ↔ mon2 = y1)", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.mon1"] = { phonesLevel: 10 };
    plan.nodeParams["bus.mon2"] = { phonesLevel: 0 };
    const cmds = planToCommands(model, plan);
    const p1 = cmds.find((c) => c.name === "PHONES_LEVEL" && c.y === 0);
    const p2 = cmds.find((c) => c.name === "PHONES_LEVEL" && c.y === 1);
    expect(p1!.vdValue).toBe(100); // 10.0 = raw 100
    expect(uri(p1!)).toBe("/vd/parameters/725:0:0?operation=value");
    expect(p2!.vdValue).toBe(0); // 0.0 = raw 0
    expect(uri(p2!)).toBe("/vd/parameters/725:0:1?operation=value");
  });

  it("emits monitor CUE-interrupt / MONO toggles per monitor", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.mon1"] = { cueInterrupt: false, mono: true };
    const cmds = planToCommands(model, plan);
    const cue = cmds.find((c) => c.name === "MONITOR_CUE_INTERRUPT" && c.y === 0);
    const mono = cmds.find((c) => c.name === "MONITOR_MONO" && c.y === 0);
    expect(cue!.vdValue).toBe(0);
    expect(uri(cue!)).toBe("/vd/parameters/721:0:0?operation=value");
    expect(mono!.vdValue).toBe(1);
    expect(uri(mono!)).toBe("/vd/parameters/722:0:0?operation=value");
  });

  it("emits oscillator generator params from the bus.osc node", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.osc"] = { osc: { on: true, level: -20, mode: 0, freq: 2000 } };
    const cmds = planToCommands(model, plan);
    expect(cmds.find((c) => c.name === "OSC_ON")!.vdValue).toBe(1);
    expect(cmds.find((c) => c.name === "OSC_LEVEL")!.vdValue).toBe(-2000);
    expect(cmds.find((c) => c.name === "OSC_FREQ")!.vdValue).toBe(20000);
    expect(uri(cmds.find((c) => c.name === "OSC_ON")!)).toBe("/vd/parameters/710:0:0?operation=value");
  });

  it("emits STREAMING DELAY params from the bus.stream node", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.stream"] = { delay: { on: true, time: 100, frameRate: 7 } };
    const cmds = planToCommands(model, plan);
    expect(cmds.find((c) => c.name === "STREAM_DELAY_ON")!.vdValue).toBe(1);
    expect(cmds.find((c) => c.name === "STREAM_DELAY_TIME")!.vdValue).toBe(10000); // 100.00 ms = ms×100
    expect(cmds.find((c) => c.name === "STREAM_DELAY_FRAME_RATE")!.vdValue).toBe(7); // 120 fps index
    expect(uri(cmds.find((c) => c.name === "STREAM_DELAY_ON")!)).toBe("/vd/parameters/707:0:0?operation=value");
    expect(uri(cmds.find((c) => c.name === "STREAM_DELAY_TIME")!)).toBe("/vd/parameters/708:0:0?operation=value");
    expect(uri(cmds.find((c) => c.name === "STREAM_DELAY_FRAME_RATE")!)).toBe("/vd/parameters/830:0:0?operation=value");
  });

  it("omits STREAMING DELAY commands when the bus.stream node has no delay", () => {
    const plan = emptyPlan("URX44V");
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.name.startsWith("STREAM_DELAY_"))).toBe(false);
  });

  it("emits OSC assign with independent L/R for stereo buses, mono for FX", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push({
      from: "bus.osc:out",
      to: "bus.stereo:in",
      kind: "sendSwitch",
      params: { oscL: true, oscR: false },
    });
    plan.connections.push({ from: "bus.osc:out", to: "bus.mix2:in", kind: "sendSwitch" });
    plan.connections.push({ from: "bus.osc:out", to: "bus.fx1:in", kind: "sendSwitch" });
    const cmds = planToCommands(model, plan);
    // STEREO: L on (716:0), R off (716:1).
    expect(cmds.find((c) => c.name === "OSC_ASSIGN_STEREO" && c.y === 0)!.vdValue).toBe(1);
    expect(cmds.find((c) => c.name === "OSC_ASSIGN_STEREO" && c.y === 1)!.vdValue).toBe(0);
    // MIX2 defaults both on at instances 2/3.
    expect(cmds.find((c) => c.name === "OSC_ASSIGN_MIX" && c.y === 2)!.vdValue).toBe(1);
    expect(cmds.find((c) => c.name === "OSC_ASSIGN_MIX" && c.y === 3)!.vdValue).toBe(1);
    // FX is mono (one instance, no R): FX1 wired on (y0), FX2 unwired off (y1).
    const fx = cmds.filter((c) => c.name === "OSC_ASSIGN_FX");
    expect(fx.map((c) => [c.y, c.vdValue])).toEqual([
      [0, 1],
      [1, 0],
    ]);
  });

  it("omits node-param commands when none are set", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.name === "CH_ON" || c.name === "HPF_ON")).toBe(false);
  });

  it("emits a mono channel pair's input source as L/R ports at adjacent slots", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push({ from: "in.aux:out", to: "ch1:in", kind: "source" });
    plan.connections.push({ from: "in.aux:out", to: "ch2:in", kind: "source" });
    const cmds = planToCommands(model, plan);
    const c1 = cmds.find((c) => c.name === "INPUT_SOURCE" && c.y === 0);
    const c2 = cmds.find((c) => c.name === "INPUT_SOURCE" && c.y === 1);
    expect(c1!.vdValue).toBe(256);
    expect(uri(c1!)).toBe("/vd/parameters/22:0:0?operation=value");
    expect(c2!.vdValue).toBe(257);
  });

  it("emits a stereo channel's input source via 209/210 at the stereo index", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push({ from: "in.usbdaw_5_6:out", to: "ch_5_6:in", kind: "source" });
    const cmds = planToCommands(model, plan);
    // ch_5_6 is stereo index 0: L port -> 209:0:0, R port -> 210:0:0 (not param 22,
    // which the device only honors for the mono slots 0-3).
    const l = cmds.find((c) => c.name === "STEREO_INPUT_SOURCE_L");
    const r = cmds.find((c) => c.name === "STEREO_INPUT_SOURCE_R");
    expect(l!.vdValue).toBe(548);
    expect(uri(l!)).toBe("/vd/parameters/209:0:0?operation=value");
    expect(r!.vdValue).toBe(549);
    expect(uri(r!)).toBe("/vd/parameters/210:0:0?operation=value");
    // No param 22 write touches a stereo slot.
    expect(cmds.some((c) => c.name === "INPUT_SOURCE" && c.y >= 4)).toBe(false);
  });

  it("emits streaming source select as a tagged L/R port ref", () => {
    const plan = emptyPlan("URX44V");
    plan.connections = plan.connections.filter((c) => c.to !== "bus.stream:in");
    plan.connections.push({ from: "bus.mix1:out", to: "bus.stream:in", kind: "source" });
    const cmds = planToCommands(model, plan);
    const l = cmds.find((c) => c.name === "STREAM_SRC_L");
    const r = cmds.find((c) => c.name === "STREAM_SRC_R");
    expect(l!.vdValue).toBe((0x80000000 | 288) >>> 0);
    expect(uri(l!)).toBe("/vd/parameters/705:0:0?operation=value");
    expect(r!.vdValue).toBe((0x80000000 | 289) >>> 0);
  });

  it("emits a new plan's streaming source as STEREO", () => {
    const cmds = planToCommands(model, emptyPlan("URX44V"));
    expect(cmds.find((c) => c.name === "STREAM_SRC_L")!.vdValue).toBe((0x80000000 | 256) >>> 0);
    expect(cmds.find((c) => c.name === "STREAM_SRC_R")!.vdValue).toBe((0x80000000 | 257) >>> 0);
  });

  // STREAMING's list on the unit has no None. A plan that reaches the emit with no wire there —
  // what a follow read of a unit on NONE, or an undo, leaves — leaves the unit's source where it
  // is: the write sends neither NONE nor a source the plan does not hold, and the address stays
  // registered, so a source chosen on the unit's panel still reaches the plan.
  it.each(MODEL_IDS)("%s: sends nothing to STREAMING when no wire feeds it, and follows it instead", (id) => {
    const m = getModel(id);
    const plan = emptyPlan(id);
    ensureFixedConnections(m, plan);
    const follows = (p: Plan): string[] =>
      planToFollowOnlyAddrs(m, p)
        .filter((f) => f.node === "bus.stream")
        .map((f) => `${f.name} ${f.param}:${f.x}:${f.y}`);
    // The control: with its wire, STREAMING is written and so needs no follow-only entry.
    expect(planToCommands(m, plan).filter((c) => c.name.startsWith("STREAM_SRC"))).toHaveLength(2);
    expect(follows(plan)).toEqual([]);

    plan.connections = plan.connections.filter((c) => c.to !== "bus.stream:in");
    const cmds = planToCommands(m, plan);
    expect(cmds.filter((c) => c.name.startsWith("STREAM_SRC"))).toEqual([]);
    expect(cmds.some((c) => c.paramId === 705 || c.paramId === 706)).toBe(false);
    expect(follows(plan)).toEqual(["STREAM_SRC_L 705:0:0", "STREAM_SRC_R 706:0:0"]);
    // Inside the scene, like the write it stands in for: the scene scope follows it too.
    expect(
      planToFollowOnlyAddrs(m, plan, "scene")
        .filter((f) => f.node === "bus.stream")
        .map((f) => f.name),
    ).toEqual(["STREAM_SRC_L", "STREAM_SRC_R"]);
    // Track Count is outside the scene, and that scope does not follow it.
    const tracks = (scope: "all" | "scene"): boolean =>
      planToFollowOnlyAddrs(m, plan, scope).some((f) => f.name === "SD_REC_TRACK_COUNT");
    if (m.nodes.some((n) => n.id === "out.sdrec")) {
      expect(tracks("all")).toBe(true);
      expect(tracks("scene")).toBe(false);
    }
    // MONITOR's list does offer None, so a monitor with no wire is still cleared.
    const monitor = cmds.filter((c) => c.name === "MONITOR_SRC_L" || c.name === "MONITOR_SRC_R");
    expect(monitor).toHaveLength(4);
    expect(monitor.every((c) => c.vdValue === 0xffffffff)).toBe(true);
  });

  it("emits USB output source as a raw port ref (bus or channel)", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push({ from: "bus.mix2:out", to: "out.usbmain_a:in", kind: "patch" });
    plan.connections.push({ from: "ch1:out", to: "out.usbmain_c:in", kind: "patch" });
    plan.connections.push({ from: "ch_5_6:out", to: "out.usbmain_b:in", kind: "patch" });
    plan.connections.push({ from: "bus.stream:out", to: "out.usbsub:in", kind: "patch" });
    const cmds = planToCommands(model, plan);
    // USB out is a stereo slot pair: L at y=0, R at y=1 (same param). Writing only
    // L leaves R on its stale source (B=MIX1 sent as L=MIX1 alone leaves R on STEREO
    // until the device panel rewrites both slots).
    const usbOut = (name: string) => [0, 1].map((y) => cmds.find((c) => c.name === name && c.y === y)!);
    expect(usbOut("USB_OUT_SRC_A").map((c) => c.vdValue)).toEqual([290, 291]);
    expect(usbOut("USB_OUT_SRC_A").map((c) => uri(c))).toEqual([
      "/vd/parameters/732:0:0?operation=value",
      "/vd/parameters/732:0:1?operation=value",
    ]);
    // CH1 is mono: both slots take its single input port.
    expect(usbOut("USB_OUT_SRC_C").map((c) => c.vdValue)).toEqual([0, 0]);
    // CH5/6 is stereo (input slots 4/5): L=4, R=5.
    expect(usbOut("USB_OUT_SRC_B").map((c) => c.vdValue)).toEqual([4, 5]);
    expect(usbOut("USB_OUT_SRC_SUB").map((c) => c.vdValue)).toEqual([258, 259]);
  });

  // The unit's "CH 3/4" is two wires in the plan, one from each channel, and goes out as
  // the two channels' own slots — L = the primary's, R = the partner's — whichever order
  // the wires sit in.
  it("emits a USB output's mono pair as the primary's slot on L and the partner's on R", () => {
    const usbA = (plan: Plan) =>
      [0, 1].map((y) => planToCommands(model, plan).find((c) => c.name === "USB_OUT_SRC_A" && c.y === y)!.vdValue);
    for (const order of [
      ["ch3", "ch4"],
      ["ch4", "ch3"],
    ]) {
      const plan = emptyPlan("URX44V");
      for (const ch of order) plan.connections.push({ from: `${ch}:out`, to: "out.usbmain_a:in", kind: "patch" });
      expect(usbA(plan), order.join(" then ")).toEqual([2, 3]);
    }
    const one = emptyPlan("URX44V");
    one.connections.push({ from: "ch1:out", to: "out.usbmain_a:in", kind: "patch" });
    one.connections.push({ from: "ch2:out", to: "out.usbmain_a:in", kind: "patch" });
    expect(usbA(one)).toEqual([0, 1]);
    const urx22 = getModel("URX22");
    const u22 = emptyPlan("URX22");
    u22.connections.push({ from: "ch2:out", to: "out.usbsub:in", kind: "patch" });
    u22.connections.push({ from: "ch1:out", to: "out.usbsub:in", kind: "patch" });
    const sub = planToCommands(urx22, u22).filter((c) => c.name === "USB_OUT_SRC_SUB");
    expect(sub.map((c) => [c.y, c.vdValue])).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  // A USB output's list offers None, each source on its own and each mono pair, and a
  // shape outside it (the pair the wrong way round, two channels of different pairs, a
  // half left clear) is no selection the unit offers — the first of them blanks the unit's
  // source field. So whatever wires a plan holds, the two halves written are one of those.
  // Every set of up to three of an output's sources, in the order given and reversed, on
  // every model — and a set that is not a pair is its first wire alone.
  it("writes a USB output only as a selection its list offers, for any set of wires", () => {
    for (const id of MODEL_IDS) {
      const m = getModel(id);
      for (const out of ["out.usbmain_a", "out.usbmain_b", "out.usbmain_c", "out.usbsub"]) {
        const param = (
          {
            "out.usbmain_a": "USB_OUT_SRC_A",
            "out.usbmain_b": "USB_OUT_SRC_B",
            "out.usbmain_c": "USB_OUT_SRC_C",
            "out.usbsub": "USB_OUT_SRC_SUB",
          } as const
        )[out];
        if (!m.nodes.some((n) => n.id === out)) continue;
        const sources = m.rules.filter((r) => r.to === `${out}:in`).map((r) => r.from);
        const halves = (froms: string[]) => {
          const plan = emptyPlan(id);
          for (const from of froms) plan.connections.push({ from, to: `${out}:in`, kind: "patch" });
          return planToCommands(m, plan)
            .filter((c) => c.name === param)
            .sort((a, b) => a.y - b.y)
            .map((c) => c.vdValue)
            .join("/");
        };
        const single = new Map(sources.map((f) => [f, halves([f])]));
        const offered = new Set([halves([]), ...single.values()]);
        for (const [a, b] of m.channelPairs) {
          const [l] = single.get(`${a}:out`)!.split("/");
          const [r] = single.get(`${b}:out`)!.split("/");
          offered.add(`${l}/${r}`);
        }
        expect(offered.size, `${id} ${out}: None, every source and every pair`).toBe(
          1 + sources.length + m.channelPairs.length,
        );
        const sets: string[][] = [];
        for (let i = 0; i < sources.length; i++) {
          sets.push([sources[i]]);
          for (let j = i + 1; j < sources.length; j++) {
            sets.push([sources[i], sources[j]], [sources[j], sources[i]]);
            for (let k = j + 1; k < sources.length; k++)
              sets.push([sources[i], sources[j], sources[k]], [sources[k], sources[j], sources[i]]);
          }
        }
        const isPair = (froms: string[]) =>
          froms.length === 2 &&
          m.channelPairs.some(([a, b]) => froms.includes(`${a}:out`) && froms.includes(`${b}:out`));
        for (const froms of sets) {
          const written = halves(froms);
          expect(offered.has(written), `${id} ${out} ← ${froms.join(", ")} wrote ${written}`).toBe(true);
          // Any set that is not a pair is written as its first wire alone.
          if (!isPair(froms)) expect(written, `${id} ${out} ← ${froms.join(", ")}`).toBe(single.get(froms[0]));
        }
      }
    }
  });

  it("maps a higher stereo channel source to its input slot, not its node index", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push({ from: "ch_9_10:out", to: "out.usbmain_a:in", kind: "patch" });
    const cmds = planToCommands(model, plan);
    // CH9/10 = input slots 8/9; the source uses slot 8 (node index would be 6).
    expect(cmds.find((c) => c.name === "USB_OUT_SRC_A")!.vdValue).toBe(8);
  });

  it("emits monitor source select as an L/R bus port at the monitor's y", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push({ from: "bus.mix2:out", to: "bus.mon1:in", kind: "source" });
    const cmds = planToCommands(model, plan).filter((c) => c.name.startsWith("MONITOR_SRC"));
    expect(cmds.find((c) => c.name === "MONITOR_SRC_L" && c.y === 0)!.vdValue).toBe(290);
    expect(cmds.find((c) => c.name === "MONITOR_SRC_R" && c.y === 0)!.vdValue).toBe(291);
  });

  it("emits analog output patch (MAIN/LINE) as an L/R bus port", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push({ from: "bus.stream:out", to: "out.main:in", kind: "patch" });
    plan.connections.push({ from: "bus.mon2:out", to: "out.line:in", kind: "patch" });
    const cmds = planToCommands(model, plan);
    expect(cmds.find((c) => c.name === "OUT_PATCH_MAIN" && c.y === 0)!.vdValue).toBe(258);
    expect(cmds.find((c) => c.name === "OUT_PATCH_MAIN" && c.y === 1)!.vdValue).toBe(259);
    // Monitor 2 = bus port 338/339.
    expect(cmds.find((c) => c.name === "OUT_PATCH_LINE" && c.y === 0)!.vdValue).toBe(338);
    expect(cmds.find((c) => c.name === "OUT_PATCH_LINE" && c.y === 1)!.vdValue).toBe(339);
  });

  // A receiver whose halves the plan holds apart is written nothing — neither half, neither
  // track — and the unit keeps what it holds there; the receivers beside it are written as they
  // always are, and the halves the write leaves out are followed instead.
  describe("wires carrying lanes", () => {
    const halvesOf = (plan: Plan, name: string, y0: number, y1: number, other?: string) =>
      [
        planToCommands(model, plan).find((c) => c.name === name && c.y === y0)!.vdValue,
        planToCommands(model, plan).find((c) => c.name === (other ?? name) && c.y === y1)!.vdValue,
      ] as const;
    const NONE = 0xffffffff;
    /** The addresses a receiver's selector holds: both halves, or both tracks of a record pair. */
    const selectorOf = (to: string): string[] => {
      const row = ROUTING_SELECTORS.find(([id]) => id === to);
      if (row) return [`${PARAMS[row[2]].id}:0:${row[4]}`, `${PARAMS[row[3]].id}:0:${row[5]}`];
      const slot = recordSlots(model).find((s) => s.id === to)!;
      return [`${PARAMS.SD_REC_SOURCE.id}:0:${slot.trackL}`, `${PARAMS.SD_REC_SOURCE.id}:0:${slot.trackR}`];
    };
    const SPLIT = [
      "bus.stream",
      "bus.mon2",
      "out.main",
      "out.usbmain_a",
      "out.sdrec.t1",
      "out.sdrec.t2",
      "out.sdrec.t3",
    ];
    /** Every shape of halves held apart, on every kind of receiver, beside ordinary ones. */
    const heldApart = (): Plan => {
      const plan = emptyPlan("URX44V");
      plan.connections = plan.connections.filter((c) => c.to !== "bus.stream:in");
      plan.connections.push(
        // A swap.
        { from: "bus.stereo:out", to: "out.main:in", kind: "patch", lanes: { L: "R", R: "L" } },
        { from: "bus.stereo:out", to: "bus.stream:in", kind: "source", lanes: { L: "R", R: "L" } },
        // Two sources, a mono channel's one slot and a bus's R side.
        { from: "bus.mix1:out", to: "out.usbmain_a:in", kind: "patch", lanes: { R: "R" } },
        { from: "ch1:out", to: "out.usbmain_a:in", kind: "patch", lanes: { L: "M" } },
        // One half no lane feeds.
        { from: "bus.mix2:out", to: "bus.mon2:in", kind: "source", lanes: { R: "L" } },
        // Record tracks: two sources, a pair the wrong way round, one mono channel on both.
        { from: "ch4:out", to: "out.sdrec.t1:in", kind: "record", lanes: { L: "M" } },
        { from: "bus.mix1:out", to: "out.sdrec.t1:in", kind: "record", lanes: { R: "R" } },
        { from: "ch2:out", to: "out.sdrec.t2:in", kind: "record", lanes: { L: "M" } },
        { from: "ch1:out", to: "out.sdrec.t2:in", kind: "record", lanes: { R: "M" } },
        { from: "ch1:out", to: "out.sdrec.t3:in", kind: "record", lanes: { L: "M", R: "M" } },
        // Ordinary receivers beside them.
        { from: "ch1:out", to: "out.sdrec.t4:in", kind: "record" },
        { from: "bus.stereo:out", to: "out.usbmain_b:in", kind: "patch" },
        { from: "bus.mix1:out", to: "out.line:in", kind: "patch" },
      );
      return plan;
    };

    it("sends a receiver whose wires carry lanes nothing, neither half nor track", () => {
      const sent = new Set(planToCommands(model, heldApart()).map((c) => formatAddrKey(cmdAddr(c))));
      for (const to of SPLIT)
        expect(
          selectorOf(to).filter((a) => sent.has(a)),
          to,
        ).toEqual([]);
      // The control: the same receivers, each on one source in order, are written.
      const ordinary = emptyPlan("URX44V");
      for (const to of SPLIT) {
        const kind = to.startsWith("out.sdrec") ? "record" : to.startsWith("bus.") ? "source" : "patch";
        setExclusiveConnection(ordinary, "bus.stereo:out", `${to}:in`, kind);
      }
      const written = new Set(planToCommands(model, ordinary).map((c) => formatAddrKey(cmdAddr(c))));
      for (const to of SPLIT)
        expect(
          selectorOf(to).filter((a) => written.has(a)),
          to,
        ).toEqual(selectorOf(to));
    });

    it("writes the receivers beside it as it always has", () => {
      const plan = heldApart();
      expect(halvesOf(plan, "USB_OUT_SRC_B", 0, 1)).toEqual([256, 257]);
      expect(halvesOf(plan, "OUT_PATCH_LINE", 0, 1)).toEqual([288, 289]);
      expect(halvesOf(plan, "SD_REC_SOURCE", 6, 7), "the pair's plain wire").toEqual([0, 1]);
      expect(halvesOf(plan, "MONITOR_SRC_L", 0, 0, "MONITOR_SRC_R"), "a monitor with no wire").toEqual([NONE, NONE]);
    });

    // The halves the write leaves out are registered, so a source picked on the unit's own panel
    // there reaches the plan — and, like the write, the scene scope leaves MONITOR's source and the
    // record tracks out.
    it("follows both halves of such a receiver, and both tracks of a record pair, in the write's scope", () => {
      const plan = heldApart();
      const follows = (scope: "all" | "scene"): string[] =>
        planToFollowOnlyAddrs(model, plan, scope)
          .filter(
            (f) =>
              f.name !== "SD_REC_TRACK_COUNT" &&
              SPLIT.concat("out.usbmain_b", "out.line", "out.sdrec.t4").includes(f.node),
          )
          .map((f) => `${f.node} ${f.param}:${f.x}:${f.y}`);
      expect(follows("all").sort()).toEqual(SPLIT.flatMap((to) => selectorOf(to).map((a) => `${to} ${a}`)).sort());
      expect(follows("scene").sort()).toEqual(
        ["bus.stream", "out.main", "out.usbmain_a"].flatMap((to) => selectorOf(to).map((a) => `${to} ${a}`)).sort(),
      );
    });

    it("names those receivers in the model's order, and under the scene scope only those the scope writes", () => {
      expect(splitReceivers(model, heldApart())).toEqual(SPLIT);
      expect(splitReceivers(model, heldApart(), "scene")).toEqual(["bus.stream", "out.main", "out.usbmain_a"]);
      expect(splitReceivers(model, emptyPlan("URX44V")), "a plan with no lanes").toEqual([]);
    });

    // The fakes answer a track nothing wrote with this table; it is the factory assignment only
    // while it is what a new plan writes.
    it("gives the fakes' unwritten record tracks the new plan's own emit", () => {
      for (const id of ["URX44", "URX44V"] as const) {
        const emitted = planToCommands(getModel(id), defaultPlan(id))
          .filter((c) => c.name === "SD_REC_SOURCE")
          .map((c) => [`${c.paramId}:0:${c.y}`, c.vdValue]);
        expect(Object.fromEntries(emitted), id).toEqual(RECORD_FACTORY_RAW_AT);
      }
    });
  });

  it("emits ducker key source from the key wire (channel slot or bus port)", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push({ from: "ch4:out", to: "out.ducker1:in", kind: "key" });
    plan.connections.push({ from: "bus.stereo:out", to: "out.ducker2:in", kind: "key" });
    const cmds = planToCommands(model, plan).filter((c) => c.name === "DUCKER_SRC");
    // Ducker 1 hangs under CH5/6 (stereo idx 0); CH4 = input slot 3.
    expect(cmds.find((c) => c.y === 0)!.vdValue).toBe(3);
    // Ducker 2 under CH7/8 (idx 1); STEREO = bus port 256.
    expect(cmds.find((c) => c.y === 1)!.vdValue).toBe(256);
  });
});

// pushDynCommands clamps each value to its DynField plan-domain min/max before
// encoding, since the shared encoders only enforce the broker's raw int/scale
// bounds (e.g. ratio up to 655:1) not the per-field UI limits (ratio 1..20). A
// plan that holds an out-of-range value (loaded from an older file, or hand-edited
// JSON) must not push a broker value outside the field's range.
describe("pushDynCommands clamping", () => {
  const model = getModel("URX44V");
  const vOf = (cmds: ReturnType<typeof planToCommands>, name: string) =>
    cmds.find((c) => c.name === name && c.y === 0)!.vdValue;

  it("clamps GATE detail below min and above max to the field bounds", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // GATE_THRESHOLD range -72..0 dB; GATE_ATTACK 0.092..80 ms.
    plan.nodeParams.ch1 = { gate: { threshold: -200, attack: 500 } };
    const cmds = planToCommands(model, plan);
    expect(vOf(cmds, "GATE_THRESHOLD")).toBe(-72 * 100); // clamped to -72 dB
    expect(vOf(cmds, "GATE_ATTACK")).toBe(80 * 1000); // clamped to 80 ms (µs)
  });

  it("clamps COMP ratio and threshold to the field bounds", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // COMP_RATIO range 1..20; COMP_THRESHOLD range -54..0 dB.
    plan.nodeParams.ch1 = { comp: { ratio: 0.1, threshold: 50 } };
    const cmds = planToCommands(model, plan);
    expect(vOf(cmds, "COMP_RATIO")).toBe(1 * 100); // clamped up to 1.0:1
    expect(vOf(cmds, "COMP_THRESHOLD")).toBe(0); // clamped down to 0 dB
  });

  it("clamps DUCKER detail to the field bounds", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    // DUCKER_THRESHOLD range -60..0 dB; DUCKER_DECAY range 1.3..5000 ms.
    plan.nodeParams["out.ducker1"] = { ducker: { threshold: -120, decay: 99999 } };
    const cmds = planToCommands(model, plan);
    expect(vOf(cmds, "DUCKER_THRESHOLD")).toBe(-60 * 100); // clamped to -60 dB
    expect(vOf(cmds, "DUCKER_DECAY")).toBe(5000 * 10); // clamped to 5000 ms (×10)
  });

  it("leaves in-range values untouched", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { gate: { threshold: -40 }, comp: { ratio: 4 } };
    const cmds = planToCommands(model, plan);
    expect(vOf(cmds, "GATE_THRESHOLD")).toBe(-4000); // -40 dB, not clamped
    expect(vOf(cmds, "COMP_RATIO")).toBe(400); // 4:1, not clamped
  });

  it("emits GATE range -∞ as the off sentinel and finite values as centi-dB", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { gate: { range: GATE_RANGE_OFF_DB } };
    expect(vOf(planToCommands(model, plan), "GATE_RANGE")).toBe(VD_LEVEL_OFF); // -∞
    plan.nodeParams.ch1 = { gate: { range: -72 } };
    expect(vOf(planToCommands(model, plan), "GATE_RANGE")).toBe(-7200); // deepest finite step
  });

  it("clamps DUCKER range down to the -70 dB floor", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams["out.ducker1"] = { ducker: { range: -120 } };
    const cmds = planToCommands(model, plan);
    expect(vOf(cmds, "DUCKER_RANGE")).toBe(-70 * 100); // clamped to -70 dB (no -∞)
  });
});

// The channel COMP's Ratio is a ladder of stops rather than a range with one step, shared
// with the SSMCS strip's compressor and held in `comp-ratio.ts`. Three things a field can
// get wrong about it are pinned here: which stops it offers, that a slider position IS a
// stop, and that nothing off the ladder reaches the unit.
describe("COMP ratio ladder", () => {
  const model = getModel("URX44V");
  const vOf = (cmds: ReturnType<typeof planToCommands>, name: string) =>
    cmds.find((c) => c.name === name && c.y === 0)!.vdValue;
  const ratioField = (): DynField => {
    const dyn = channelDynamics(model, "ch1", 0);
    const f = dyn?.comp?.find((x) => x.key === "ratio");
    if (!f) throw new Error("no COMP ratio field");
    return f;
  };
  const stops = (): readonly number[] => {
    const s = ratioField().steps;
    if (!s) throw new Error("the COMP ratio field carries no stop table");
    return s;
  };

  it("offers the unit's own stops and nothing between them", () => {
    const f = ratioField();
    // The shared ladder, whole, with the top stop in the spelling a plan can hold.
    expect([...stops()]).toEqual([...COMP_RATIO_CH_STEPS]);
    expect(stops().length).toBe(COMP_RATIO_STEPS.length);
    expect(stops()[0]).toBe(f.min);
    expect(stops()[stops().length - 1]).toBe(f.max);
    // Values the linear field used to offer that the unit stops on nowhere…
    expect(stops()).not.toContain(5.1);
    expect(stops()).not.toContain(7.3);
    // …and the 0.05 spacing below 4.00:1 that a 0.1 step could not reach.
    expect(stops()).toContain(1.05);
    expect(stops()).toContain(3.95);
    // …and the stops past the old 20:1 ceiling.
    expect(stops()).toContain(500);
  });

  it("carries the top stop as a value a plan can hold, and writes the unit's own raw for it", () => {
    // The unit puts INF:1 on 65535, and a plan is JSON: Infinity does not survive it, and a
    // non-finite leaf is one the loader drops. So the top stop is that raw in the parameter's
    // own unit, which the ×100 encoder turns back into 65535 with no case of its own.
    expect(ratioField().max).toBe(COMP_RATIO_INF);
    expect(Number.isFinite(COMP_RATIO_INF)).toBe(true);
    expect(JSON.parse(JSON.stringify({ ratio: COMP_RATIO_INF })).ratio).toBe(COMP_RATIO_INF);
    expect(stops()).not.toContain(Infinity);
    // The SSMCS side keeps Infinity, because its raw is an index and carries no such value.
    expect(COMP_RATIO_STEPS.at(-1)).toBe(Infinity);

    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { comp: { ratio: COMP_RATIO_INF } };
    expect(vOf(planToCommands(model, plan), "COMP_RATIO")).toBe(65535);
  });

  it("puts every slider position on a stop, and every stop on a position", () => {
    const f = ratioField();
    expect(dynPosRange(f)).toEqual({ min: 0, max: stops().length - 1, step: 1 });
    const reached = new Set<number>();
    for (let pos = 0; pos < stops().length; pos++) {
      const v = dynFromPos(f, pos);
      expect(stops()).toContain(v);
      expect(dynToPos(f, v)).toBe(pos);
      reached.add(v);
    }
    expect(reached.size).toBe(stops().length);
  });

  it("answers a stop for a position off the table, so nothing carries a non-value", () => {
    const f = ratioField();
    expect(dynFromPos(f, -4)).toBe(stops()[0]);
    expect(dynFromPos(f, stops().length + 40)).toBe(f.max);
    expect(dynFromPos(f, NaN)).toBe(stops()[0]);
  });

  it("reads a value between two stops as the nearer one", () => {
    const f = ratioField();
    // A plan saved while the field was linear holds values like these.
    expect(dynFromPos(f, dynToPos(f, 5.15))).toBe(5.2);
    expect(dynFromPos(f, dynToPos(f, 7.3))).toBe(7.5);
    // A tie keeps the lower stop, so the mapping is total rather than order-dependent.
    expect(dynFromPos(f, dynToPos(f, 5.1))).toBe(5);
  });

  it("sends a stop for a plan value that is not one", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { comp: { ratio: 5.1 } };
    // ×100 of the stop beside it, not of the plan's own value (510).
    expect(vOf(planToCommands(model, plan), "COMP_RATIO")).toBe(500);
    plan.nodeParams.ch1 = { comp: { ratio: 7.3 } };
    expect(vOf(planToCommands(model, plan), "COMP_RATIO")).toBe(750);
    // A stop is sent as itself, which is what says the snap is not moving everything.
    plan.nodeParams.ch1 = { comp: { ratio: 3.95 } };
    expect(vOf(planToCommands(model, plan), "COMP_RATIO")).toBe(395);
  });

  it("clamps past the ceiling before it snaps, so nothing above it is sent", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { comp: { ratio: 9999 } };
    expect(vOf(planToCommands(model, plan), "COMP_RATIO")).toBe(65535);
    // And a value between the last two stops lands on one of them rather than between.
    plan.nodeParams.ch1 = { comp: { ratio: 600 } };
    expect(vOf(planToCommands(model, plan), "COMP_RATIO")).toBe(65535);
    plan.nodeParams.ch1 = { comp: { ratio: 520 } };
    expect(vOf(planToCommands(model, plan), "COMP_RATIO")).toBe(50000);
  });
});

describe("CH SETTING color", () => {
  const model = getModel("URX44V");

  it("round-trips palette hex ↔ index", () => {
    COLOR_PALETTE.forEach((c, i) => {
      expect(hexToColorIndex(c.hex)).toBe(i);
      expect(colorIndexToHex(i)).toBe(c.hex);
    });
    expect(colorIndexToHex(COLOR_OFF_INDEX)).toBeNull(); // Off → no cap
    expect(hexToColorIndex("#123456")).toBeNull(); // outside the palette
  });

  it("emits the palette index for an input channel at its input slot (param 20)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeColors.ch1 = COLOR_PALETTE[1].hex; // Orange = index 1
    const cmds = planToCommands(model, plan).filter((c) => c.name === "CH_COLOR");
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ paramId: 20, y: 0, vdValue: 1 });
  });

  it("writes a stereo channel's color to the stereo-index param (208), not the input slot", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeColors.ch_5_6 = COLOR_PALETTE[2].hex; // Yellow = index 2
    const cmds = planToCommands(model, plan).filter((c) => c.name === "STEREO_CH_COLOR");
    expect(cmds).toEqual([expect.objectContaining({ paramId: 208, y: 0, vdValue: 2 })]);
    // The mono-channel color param (20) is not used for a stereo channel.
    expect(planToCommands(model, plan).some((c) => c.name === "CH_COLOR")).toBe(false);
  });

  it("emits MIX color on both L/R instances (586) and STEREO on a single slot (496)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeColors["bus.mix1"] = COLOR_PALETTE[4].hex; // Cyan = 4
    plan.nodeColors["bus.stereo"] = COLOR_PALETTE[6].hex; // Red = 6
    const cmds = planToCommands(model, plan);
    const mix = cmds.filter((c) => c.name === "MIX_COLOR");
    expect(mix.map((c) => c.y)).toEqual([0, 1]);
    expect(mix.every((c) => c.paramId === 586 && c.vdValue === 4)).toBe(true);
    const stereo = cmds.filter((c) => c.name === "STEREO_COLOR");
    expect(stereo).toHaveLength(1);
    expect(stereo[0]).toMatchObject({ paramId: 496, y: 0, vdValue: 6 });
  });

  it("emits FX color on a single slot (335) and STREAMING once, at its L instance (704)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeColors["bus.fx1"] = COLOR_PALETTE[2].hex; // Yellow = 2
    plan.nodeColors["bus.fx2"] = COLOR_PALETTE[3].hex; // Purple = 3
    plan.nodeColors["bus.stream"] = COLOR_PALETTE[1].hex; // Orange = 1
    const cmds = planToCommands(model, plan);
    const fx = cmds.filter((c) => c.name === "FX_COLOR");
    expect(fx).toEqual([
      expect.objectContaining({ paramId: 335, y: 0, vdValue: 2 }),
      expect.objectContaining({ paramId: 335, y: 1, vdValue: 3 }),
    ]);
    // STREAMING once, at its L instance, through the control package: the unit moves the R one.
    const stream = cmds.filter((c) => c.name === "STREAM_COLOR");
    expect(stream.map((c) => [c.paramId, c.y, c.vdValue, c.setting?.id])).toEqual([[704, 0, 1, "bus.color"]]);
  });

  // The unit's Off is palette index 10 on every colour param: written as itself, never left to
  // the unit, and the one plan value besides the ten palette hexes.
  it("writes Off as the Off index, on every instance", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeColors.ch1 = COLOR_OFF;
    plan.nodeColors["bus.stereo"] = COLOR_OFF;
    const cmds = planToCommands(model, plan).filter((c) => c.name === "CH_COLOR" || c.name === "STEREO_COLOR");
    expect(cmds.length).toBeGreaterThan(1);
    expect(cmds.every((c) => c.vdValue === COLOR_OFF_INDEX)).toBe(true);
    expect([isPlanColor(COLOR_OFF), isPlanColor("#4A78C0"), isPlanColor("#abcdef"), isPlanColor("url(x)")]).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(colorIndexToPlan(COLOR_OFF_INDEX)).toBe(COLOR_OFF);
    expect(colorIndexToPlan(11)).toBeNull();
  });

  it("skips uncolored nodes and non-palette hex (never guesses a write)", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeColors.ch2 = "#abcdef"; // not a palette entry
    const cmds = planToCommands(model, plan).filter((c) => c.name === "CH_COLOR");
    expect(cmds).toHaveLength(0); // ch2 skipped (non-palette), ch1 uncolored
  });
});

describe("CH SETTING name", () => {
  const model = getModel("URX44V");

  it("maps each node kind to its name param + instances (color param − 2)", () => {
    expect(nameControl(model, "ch1")).toEqual({ param: 18, instances: [0] });
    // Stereo channels use the stereo-index param (206), not the input slot (18).
    expect(nameControl(model, "ch_5_6")).toEqual({ param: 206, instances: [0] });
    expect(nameControl(model, "ch_7_8")).toEqual({ param: 206, instances: [1] });
    expect(nameControl(model, "bus.mix1")).toEqual({ param: 584, instances: [0, 1] });
    expect(nameControl(model, "bus.mix2")).toEqual({ param: 584, instances: [2, 3] });
    expect(nameControl(model, "bus.stereo")).toEqual({ param: 494, instances: [0] });
    expect(nameControl(model, "bus.fx1")).toEqual({ param: 333, instances: [0] });
    expect(nameControl(model, "bus.fx2")).toEqual({ param: 333, instances: [1] });
    expect(nameControl(model, "bus.stream")).toEqual({ param: 702, instances: [0, 1] });
    // Monitor / OSC have no device name.
    expect(nameControl(model, "bus.mon1")).toBeNull();
    expect(nameControl(model, "bus.osc")).toBeNull();
  });

  it("emits a name write per instance the router writes, only for named nodes", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeNames.ch1 = "Vox";
    plan.nodeNames["bus.stream"] = "Live";
    const writes = planToNameWrites(model, plan);
    // A mixer channel's name carries the control package's setting it goes out as, and so does a bus's
    // the package addresses.
    expect(writes).toEqual([
      {
        param: 18,
        y: 0,
        value: "Vox",
        node: "ch1",
        setting: { model: "URX44V", id: "channel.name", target: { channel: 1 } },
      },
      // Once, at STREAMING's L instance, through the control package: the unit moves the R one.
      {
        param: 702,
        y: 0,
        value: "Live",
        node: "bus.stream",
        setting: { model: "URX44V", id: "bus.name", target: { bus: "stream" } },
      },
    ]);
  });

  // The control package refuses a control character in a name, so the router drops them first and
  // cuts what is left, from every name it sends.
  it("sends a name without the control characters the package refuses, then cut", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeNames.ch1 = "Vo\tcal\u007f \u0085Lead";
    plan.nodeNames["bus.mix1"] = "Mix\tA";
    const writes = planToNameWrites(model, plan);
    expect(writes.find((w) => w.node === "ch1")?.value).toBe("Vocal Le");
    // Every bus name loses them too, a MIX's written by the router at both instances included.
    expect(writes.filter((w) => w.node === "bus.mix1").map((w) => [w.y, w.value, w.setting])).toEqual([
      [0, "MixA", undefined],
      [1, "MixA", undefined],
    ]);
  });

  it("does not write names for unnamed or non-nameable nodes", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeNames["bus.osc"] = "Tone"; // not nameable on the device
    expect(planToNameWrites(model, plan)).toEqual([]);
  });

  // Where a name is read and written through the control package: a mixer channel's at every
  // address; a bus's at its first, read there and written there except a MIX's, which the router
  // writes at both addresses itself; nothing at a bus's second address, nor on a node with no name.
  it("names the package setting at each name address", () => {
    const name = (nodeId: string, y: number) => nameSettingAt(model, nodeId, y);
    const bus = (token: string) => ({ model: "URX44V", id: "bus.name", target: { bus: token } });
    const ch = { model: "URX44V", id: "channel.name", target: { channel: 5 } };
    expect(name("ch_5_6", 0)).toEqual({ read: ch, write: ch });
    expect(name("ch1", 0)).toEqual({
      read: { ...ch, target: { channel: 1 } },
      write: { ...ch, target: { channel: 1 } },
    });
    expect(name("bus.stream", 0)).toEqual({ read: bus("stream"), write: bus("stream") });
    expect(name("bus.stream", 1)).toBeUndefined();
    expect(name("bus.fx2", 1)).toEqual({ read: bus("fx-2"), write: bus("fx-2") });
    expect(name("bus.stereo", 0)).toEqual({ read: bus("stereo"), write: bus("stereo") });
    expect(name("bus.mix2", 2)).toEqual({ read: bus("mix-2") });
    expect(name("bus.mix2", 3)).toBeUndefined();
    expect(name("bus.osc", 0)).toBeUndefined();
  });
});

// An insert effect's parameters live in ONE engine array per effect family,
// addressed engine:0:slot with no channel axis (insert-fx-effect.ts), so two nodes
// holding the same family emit the same addresses with their own values. The
// emitted set keeps the last (collapseSharedAddrs) and stamps the survivor with
// the owners it displaced.
describe("shared device addresses (last wins)", () => {
  const model = getModel("URX44V");
  const addr = (c: VdCommand): string => `${c.paramId}:${c.x}:${c.y}`;
  const dupes = (cmds: VdCommand[]): string[] => {
    const seen = new Set<string>();
    return cmds.map(addr).filter((k) => (seen.has(k) ? true : (seen.add(k), false)));
  };
  // Compander slot 6 (Threshold): the one slot the input companders and the
  // output MBC both carry, so it is where three owners can meet on engine 693.
  // The slot is a parameter because 6 means different things per family: a compander's
  // Threshold, and the multi-band compressor's 1-knob — which the emit path reads as "the
  // unit owns every value here" and then emits none of them, so an owner given one would
  // drop out of a collision it is supposed to be in.
  const withCompander =
    (nodeId: string, selector: number, raw: number, slot = 6) =>
    (plan: Plan) => {
      plan.nodeParams[nodeId] = {
        ...plan.nodeParams[nodeId],
        insertFx: selector,
        insertFxParams: { [String(slot)]: raw },
      };
    };
  const planWith = (id: ModelId, ...edits: Array<(plan: Plan) => void>): Plan => {
    const plan = defaultPlan(id);
    for (const edit of edits) edit(plan);
    return plan;
  };

  // Insert FX is the only family that shares an address today. The day a second one
  // does, it fails here rather than on a unit — asked of the UNCOLLAPSED list, because
  // the collapse makes the question trivially true of planToCommands' output whatever
  // the plan holds. A default plan is the right subject: a family that shares an address
  // does so at its factory values too, where the two owners AGREE and nothing is
  // stamped `shadowed`, so a value-based check would not see it.
  it("emits no repeated address for any model's default plan", () => {
    for (const id of ["URX22", "URX44", "URX44V"] as ModelId[]) {
      expect(dupes(planToCommandsUncollapsed(getModel(id), defaultPlan(id)))).toEqual([]);
    }
  });

  it("collapses two owners of one engine slot to the last command", () => {
    const cmds = planToCommands(
      model,
      planWith("URX44V", withCompander("ch1", 1793, -1000), withCompander("ch2", 1794, -1500)),
    );
    const engine = cmds.filter((c) => c.paramId === 689 && c.y === 6);
    expect(engine).toHaveLength(1);
    expect(engine[0].vdValue).toBe(-1500);
    expect(engine[0].node).toBe("ch2");
    expect(engine[0].shadowed).toEqual(["ch1"]);
  });

  // The survivor keeps its OWN index. Hoisted to the first occurrence's, it would
  // be written before ch2's selector, which repopulates the engine array with that
  // type's defaults — the device would end up holding neither owner's value.
  it("keeps the survivor after the later owner's selector", () => {
    const cmds = planToCommands(
      model,
      planWith("URX44V", withCompander("ch1", 1793, -1000), withCompander("ch2", 1794, -1500)),
    );
    const selector = cmds.findIndex((c) => c.name === "INSERT_FX" && c.paramId === 135 && c.y === 1);
    const survivor = cmds.findIndex((c) => c.paramId === 689 && c.y === 6);
    expect(selector).toBeGreaterThan(-1);
    expect(survivor).toBeGreaterThan(selector);
  });

  // The state every device readback produces: both owners hold the same slot
  // values, so the duplicates agree and the collapse discards nothing.
  it("reports nothing when the owners agree", () => {
    const cmds = planToCommands(
      model,
      planWith("URX44V", withCompander("ch1", 1793, -1000), withCompander("ch2", 1794, -1000)),
    );
    const engine = cmds.filter((c) => c.paramId === 689 && c.y === 6);
    expect(engine).toHaveLength(1);
    expect(engine[0].shadowed).toBeUndefined();
    expect(collisionOwners(cmds)).toEqual([]);
    expect(collisionKey(collisionOwners(cmds))).toBe("");
  });

  it("collapses three owners of the output engine to one command", () => {
    const cmds = planToCommands(
      model,
      planWith(
        "URX44V",
        // Slot 9 rather than 6, because 6 is the multi-band compressor's 1-knob and the
        // writer reads that as the unit owning every value of the effect — an owner given
        // one emits nothing and drops out of the collision it is supposed to be in. Nine
        // is a value under all three: that one's LOW Threshold, and the companders'
        // Release, which is why the raws differ so widely.
        withCompander("bus.stereo", 1792, 100, 9),
        withCompander("bus.mix1", 1793, 1000, 9),
        withCompander("bus.mix2", 1794, 1500, 9),
      ),
    );
    const engine = cmds.filter((c) => c.paramId === 693 && c.y === 9);
    expect(engine).toHaveLength(1);
    expect(engine[0].node).toBe("bus.mix2");
    expect(engine[0].shadowed).toEqual(["bus.stereo", "bus.mix1"]);
    // The several slots one shared array carries read as ONE collision.
    expect(collisionOwners(cmds)).toEqual([{ kept: "bus.mix2", dropped: ["bus.stereo", "bus.mix1"] }]);
    expect(collisionKey(collisionOwners(cmds))).toBe("bus.mix2<bus.stereo+bus.mix1");
  });

  // The collapse runs before the scope filter. Collapsing after it would be the same
  // function only while no address carries two ParamNames: the filter is per name, so a
  // two-name address could drop the survivor and leave a scene-internal owner behind,
  // and the scene subset would stop being the full list filtered. The premise is the
  // load-bearing half and is asked of the UNCOLLAPSED list, where a second name on one
  // address still exists to be seen; the identity is pinned over a COLLIDING plan, which
  // scene-scope.test.ts's default-plan version cannot reach.
  it("leaves the scene subset a filter of the full list, over a colliding plan", () => {
    const plan = planWith("URX44V", withCompander("ch1", 1793, -1000), withCompander("ch2", 1794, -1500));
    const all = planToCommands(model, plan);
    const scene = planToCommands(model, plan, "scene");
    expect(scene).toEqual(all.filter((c) => (PARAMS[c.name] as ParamSpec).sceneExternal !== true));
    const names = new Map<string, string>();
    let compared = 0;
    for (const c of planToCommandsUncollapsed(model, plan)) {
      const prev = names.get(addr(c));
      if (prev !== undefined) compared++;
      expect(prev === undefined || prev === c.name).toBe(true);
      names.set(addr(c), c.name);
    }
    // The repeats this plan carries are what makes the loop above an assertion rather
    // than a walk over unique keys — the shape the vacuous first draft of it had.
    expect(compared).toBeGreaterThan(0);
  });
});

// The packed address key decides WHICH COMMANDS COLLAPSE, and live.ts keys its
// snapshot and follow index on the same packing. Two addresses that folded onto one
// key would drop a write in silence, so the bit layout's headroom is pinned here
// rather than trusted: the widths were chosen off these measured ranges.
describe("addrKey packing", () => {
  const triples = (): Array<[number, number, number]> => {
    const out: Array<[number, number, number]> = [];
    for (const id of MODEL_IDS) {
      for (const c of planToCommandsUncollapsed(getModel(id), defaultPlan(id))) out.push([c.paramId, c.x, c.y]);
    }
    return out;
  };

  it("keeps every emitted address, and the whole catalog, inside the layout", () => {
    const ids = Object.values(PARAMS).map((p) => (p as ParamSpec).id);
    // paramId occupies the bits above 2 * 10, leaving 11 of a non-negative int32.
    expect(Math.max(...ids)).toBeLessThan(1 << 11);
    for (const [paramId, x, y] of triples()) {
      expect(paramId).toBeLessThan(1 << 11);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1 << 10);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThan(1 << 10);
    }
  });

  it("is injective over every model's emitted addresses", () => {
    const byKey = new Map<number, string>();
    for (const [paramId, x, y] of triples()) {
      const triple = `${paramId}:${x}:${y}`;
      const prev = byKey.get(addrKey(paramId, x, y));
      expect(prev === undefined || prev === triple, `${prev} and ${triple} pack to one key`).toBe(true);
      byKey.set(addrKey(paramId, x, y), triple);
    }
    expect(byKey.size).toBeGreaterThan(0);
  });

  it("is injective at the corners of the layout, and stays a non-negative int32", () => {
    const edge = [0, 1, 17, 18, 1023];
    const seen = new Set<number>();
    for (const paramId of [0, 1, 891, 2047]) {
      for (const x of edge) {
        for (const y of edge) {
          const key = addrKey(paramId, x, y);
          expect(key).toBeGreaterThanOrEqual(0);
          expect(key).toBe(key | 0);
          expect(seen.has(key), `${paramId}:${x}:${y} collides`).toBe(false);
          seen.add(key);
          // The published form the trace probe and the race harness read.
          expect(formatAddrKey(key)).toBe(`${paramId}:${x}:${y}`);
        }
      }
    }
  });

  it("packs a command exactly as its own address does", () => {
    for (const id of MODEL_IDS) {
      for (const c of planToCommandsUncollapsed(getModel(id), defaultPlan(id))) {
        expect(cmdAddr(c)).toBe(addrKey(c.paramId, c.x, c.y));
      }
    }
  });
});

// A `sideEffect` param is by definition the head of a reset chain: writing it makes the
// device move parameters emitted after it. Emit order handles that for a full send;
// `group` is what carries it into a converge round, which re-sends only what differs
// (see client.ts roundCommands). Nothing derives the group from the flag, so this pins
// which heads carry one and — for the rest — why they do not, rather than leaving a new
// emitter to be forgotten until a device run turns up a residual.
// No Effect with the bypass OFF is what the panel's No Effect leaves in the plan. The unit
// ignores a bypass write while its selector is No Effect and engages the bypass on the next
// selection whatever it held, so the write sends the selector alone; with an effect selected the
// OFF goes out after the selector, which re-engages it.
describe("the insert-FX bypass beside No Effect", () => {
  const model = getModel("URX44V");
  const mix1 = (insertFx: number): VdCommand[] => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], insertFx, insertFxOn: false };
    return planToCommands(model, plan).filter((c) => c.node === "bus.mix1");
  };
  const names = (cmds: VdCommand[]): string[] =>
    cmds.filter((c) => c.name.includes("INSERT_FX")).map((c) => `${c.name}=${c.vdValue}`);

  it("writes no bypass for No Effect", () => {
    expect(names(mix1(INSERT_FX_NONE))).toEqual([`INSERT_FX=${INSERT_FX_NONE >>> 0}`]);
  });

  it("writes the OFF after the selector for an effect", () => {
    const mbc = OUTPUT_INSERT_FX_OPTIONS.find((o) => o.label === "M.B.Comp")!.value;
    const cmds = mix1(mbc);
    const on = cmds.filter((c) => c.name === "INSERT_FX_ON");
    expect(on.map((c) => c.vdValue)).toEqual([0]);
    const selector = cmds.findIndex((c) => c.name === "INSERT_FX");
    expect(selector, "the selector is written").toBeGreaterThanOrEqual(0);
    expect(cmds.indexOf(on[0])).toBeGreaterThan(selector);
  });
});

describe("reset chains (sideEffect heads vs converge groups)", () => {
  // On the unit, ON discards the type, a type write discards the level. Three links,
  // which a re-send of only what differs walks one round per link; the group lands all three in one.
  const GROUPED = new Set(["EQ_ONE_KNOB_ON", "EQ_ONE_KNOB_TYPE", "EQ_ONE_KNOB_LEVEL"]);
  // The head plus what it repopulates. A converge round that sends one is followed by another
  // past the base budget (client.ts sendConverging), which is what puts back what it moved.
  const UNGROUPED = new Set([
    "COMP_EQ_TYPE", // -> the channel-strip section toggles (bank swap)
    "INSERT_FX", // -> INSERT_FX_ON + the engine array it binds
    "OUTPUT_INSERT_FX_STEREO",
    "OUTPUT_INSERT_FX_MIX",
    "FX_EFFECT_TYPE", // -> the FX_EFFECT_PARAM array
    "SIGNAL_TYPE", // -> the SECONDARY channel's state, so a group cannot express it
    "PAN_BAL", // -> CH_PAN + every SEND_PAN; its order is pinned above
    // -> every SEND_LEVEL and SEND_ON into that MIX. Ungrouped for the ordinary reason and
    // driven rather than reasoned: writing it moves the bank, writing the bank back the way
    // a converge round would leaves nothing further moved, so the chain is two links. The
    // unit takes those writes under FIXED as well as VARI, so the round settles in either
    // direction instead of fighting the reset.
    "BUS_TYPE",
    // The COMP 1-knob, ungrouped for the same reason as the rest after all. Its chain LOOKS
    // like the EQ 1-knob's — writing 42 discards 43, the shape that earned the EQ
    // triple its group — but it is two links where the EQ's is three, and two is what one
    // extra round settles. Driven rather than reasoned: `client.test.ts` walks it from the
    // state that produces the longest path and it converges in round 2, with nothing further
    // discarded once the level lands (the values the level recomputes are not emitted at all
    // while the knob is on).
    "COMP_ONE_KNOB",
    "COMP_ONE_KNOB_LEVEL",
    // The bus EQ Type (V1.5). Switching to Flex12GEQ turns EQ ON on and, on a MIX, the GEQ Link
    // off; the round puts the plan's back and nothing further moves, so the chain is two links.
    "STEREO_EQ_TYPE",
    "OUT_EQ_TYPE",
  ]);

  // ⚠️ This only sees what the DEFAULT plan emits. A sideEffect head that needs a
  // non-default plan to appear at all — SSMCS_MORPHING needs a channel switched to the
  // morphing strip — is invisible here and reaches no decision. Adding one means recording
  // it by hand, because nothing fails when you do not.
  it("accounts for every emitted sideEffect param", () => {
    const emitted = new Set<string>();
    for (const id of MODEL_IDS) {
      for (const c of planToCommandsUncollapsed(getModel(id), defaultPlan(id))) {
        if ((PARAMS[c.name] as ParamSpec).sideEffect) emitted.add(c.name);
      }
    }
    for (const name of emitted) {
      expect(GROUPED.has(name) || UNGROUPED.has(name), `${name} is a reset-chain head with no decision recorded`).toBe(
        true,
      );
    }
  });

  // The 1-knob triple sits at EQ-ON + 2 / 3 / 4, so an anchor and a y name one chain
  // instance across every EQ block (mono channel, stereo channel, output bus).
  const CHAIN_OFFSET: Record<string, number> = { EQ_ONE_KNOB_ON: 2, EQ_ONE_KNOB_TYPE: 3, EQ_ONE_KNOB_LEVEL: 4 };

  it("gives one group to each chain instance of two or more, and to nothing else", () => {
    for (const id of MODEL_IDS) {
      const chains = new Map<string, VdCommand[]>();
      for (const c of planToCommands(getModel(id), defaultPlan(id))) {
        const offset = CHAIN_OFFSET[c.name];
        if (offset === undefined) {
          expect(c.group, `${c.name} carries a group but is not a known chain member`).toBeUndefined();
          continue;
        }
        const key = `${c.paramId - offset}:${c.y}`;
        chains.set(key, [...(chains.get(key) ?? []), c]);
      }
      expect(chains.size).toBeGreaterThan(0);
      for (const [key, members] of chains) {
        // A chain of one cannot be broken by a partial re-send, so it is never tagged.
        if (members.length < 2) expect(members[0].group, `${key} is a chain of one`).toBeUndefined();
        else
          expect(new Set(members.map((m) => m.group)), `${key} is not one group`).toEqual(new Set([members[0].group]));
        if (members.length > 1) expect(members[0].group, `${key} carries no group`).toBeDefined();
      }
    }
  });
});

describe("input stage resolver", () => {
  const wired = (id: ModelId, wires: Array<[string, string]>): Plan => {
    const plan = defaultPlan(id);
    for (const [from, to] of wires) setExclusiveConnection(plan, `${from}:out`, `${to}:in`, "source");
    return plan;
  };
  const unwired = (id: ModelId, channel: string): Plan => {
    const plan = defaultPlan(id);
    plan.connections = plan.connections.filter((c) => !(c.to === `${channel}:in` && c.kind === "source"));
    return plan;
  };
  const sorted = (set: Map<string, Set<string>>) =>
    Object.fromEntries([...set].sort().map(([k, v]) => [k, [...v].sort()]));

  // A wire from something that is no selectable input, a channel the model does not carry, and a
  // source this model has no D.Gain address for all read no input stage.
  it("reads no input stage where there is no jack or source to read", () => {
    const m = getModel("URX44V");
    const plan = wired("URX44V", [["bus.mix1", "ch1"]]);
    expect(inputStageOf(m, plan, "ch1")).toEqual({ kind: "none" });
    const lost = wired("URX44V", [["in.micline_1_2", "ch9"]]);
    expect(inputStageOf(m, lost, "ch9")).toEqual({ kind: "none" });
    const m22 = getModel("URX22");
    const hdmi = wired("URX22", [["in.hdmi", "ch1"]]);
    expect(inputStageOf(m22, hdmi, "ch1")).toEqual({ kind: "none" });
    expect(inputStageOf(m22, wired("URX22", [["in.aux", "ch1"]]), "ch1").kind, "the positive control").toBe("digital");
  });

  // A mono channel reads the jack its input slot's parity names (odd slot = the second jack),
  // whatever channel number it is; a stereo channel reads the side asked for.
  it("names the jack or source each channel reads", () => {
    const m = getModel("URX44V");
    const swapped = wired("URX44V", [
      ["in.micline_3_4", "ch1"],
      ["in.micline_3_4", "ch2"],
      ["in.micline_1_2", "ch3"],
      ["in.micline_1_2", "ch4"],
      ["in.micline_1_2", "ch_5_6"],
    ]);
    expect(inputStageOf(m, swapped, "ch1")).toEqual({
      kind: "jack",
      node: "in.micline_3_4",
      side: "L",
      jack: 2,
      hiZ: true,
    });
    expect(inputStageOf(m, swapped, "ch2")).toEqual({
      kind: "jack",
      node: "in.micline_3_4",
      side: "R",
      jack: 3,
      hiZ: true,
    });
    expect(inputStageOf(m, swapped, "ch3")).toEqual({
      kind: "jack",
      node: "in.micline_1_2",
      side: "L",
      jack: 0,
      hiZ: false,
    });
    expect(inputStageOf(m, swapped, "ch4")).toEqual({
      kind: "jack",
      node: "in.micline_1_2",
      side: "R",
      jack: 1,
      hiZ: false,
    });
    expect(inputStageOf(m, swapped, "ch_5_6", "R")).toEqual({
      kind: "jack",
      node: "in.micline_1_2",
      side: "R",
      jack: 1,
      hiZ: false,
    });
    const digital = wired("URX44V", [
      ["in.aux", "ch1"],
      ["in.usbdaw_3_4", "ch_7_8"],
    ]);
    expect(inputStageOf(m, digital, "ch1")).toEqual({ kind: "digital", node: "in.aux", param: 9, instances: [0] });
    expect(inputStageOf(m, digital, "ch_7_8")).toEqual({
      kind: "digital",
      node: "in.usbdaw_3_4",
      param: 12,
      instances: [2],
    });
    expect(inputStageOf(m, unwired("URX44V", "ch1"), "ch1")).toEqual({ kind: "none" });
    const u22 = getModel("URX22");
    expect(inputStageOf(u22, defaultPlan("URX22"), "ch2")).toEqual({
      kind: "jack",
      node: "in.micline_1_2",
      side: "R",
      jack: 1,
      hiZ: true,
    });
  });

  // The holders some channel reads — the factory routing on each model, and nothing on a plan
  // whose channels read no source.
  it("collects the jacks and sources the channels read", () => {
    for (const id of ["URX44V", "URX44"] as const) {
      const set = inputStageReadSet(getModel(id), defaultPlan(id));
      expect(sorted(set.jacks), id).toEqual({ "in.micline_1_2": ["L", "R"], "in.micline_3_4": ["L", "R"] });
      expect([...set.sources].sort(), id).toEqual(["in.aux", "in.usbmain_a", "in.usbmain_b", "in.usbmain_c"]);
    }
    const u22 = inputStageReadSet(getModel("URX22"), defaultPlan("URX22"));
    expect(sorted(u22.jacks)).toEqual({ "in.micline_1_2": ["L", "R"] });
    expect([...u22.sources].sort()).toEqual(["in.aux", "in.usbmain_a", "in.usbmain_b", "in.usbmain_c"]);
    const none = emptyPlan("URX44V");
    ensureFixedConnections(getModel("URX44V"), none);
    const empty = inputStageReadSet(getModel("URX44V"), none);
    expect(empty.jacks.size + empty.sources.size).toBe(0);
    // A stereo channel on a MIC/LINE node reads both of its jacks.
    const st = wired("URX44V", [
      ["in.aux", "ch1"],
      ["in.aux", "ch2"],
      ["in.micline_1_2", "ch_5_6"],
    ]);
    expect(sorted(inputStageReadSet(getModel("URX44V"), st).jacks)["in.micline_1_2"]).toEqual(["L", "R"]);
  });

  it("names the channels reading one holder, with the side a stereo reader reads", () => {
    const m = getModel("URX44V");
    const plan = wired("URX44V", [
      ["in.micline_1_2", "ch3"],
      ["in.micline_1_2", "ch4"],
      ["in.micline_1_2", "ch_5_6"],
    ]);
    expect(inputStageReaders(m, plan, "in.micline_1_2", "L")).toEqual([
      { channel: "ch1" },
      { channel: "ch3" },
      { channel: "ch_5_6", side: "L" },
    ]);
    expect(inputStageReaders(m, plan, "in.micline_1_2", "R")).toEqual([
      { channel: "ch2" },
      { channel: "ch4" },
      { channel: "ch_5_6", side: "R" },
    ]);
    expect(inputStageReaders(m, plan, "in.usbmain_a")).toEqual([{ channel: "ch_7_8" }]);
  });

  // The D.Gain table names the sources the unit keeps a D.Gain for, and no guess claims the
  // id the new catalog entry is named by.
  it("names the D.Gain addresses and keeps the guess audit clean", () => {
    expect([...new Set(Object.values(D_GAIN_SOURCES).map((s) => s.id))].sort((a, b) => a - b)).toEqual([
      9, 11, 12, 13, 14, 15, 16, 17,
    ]);
    expect(paramNameForId(9)).toBe("D_GAIN");
    for (const id of MODEL_IDS) expect(auditUnverified(id), id).toEqual([]);
  });
});

// The emit carries the input stage of the jacks and sources some channel reads (W2), after the
// source selects, each value bounded to its own address's range, with whichever of +48V / HI-Z
// the plan holds off sent first. The jacks no channel reads are registered for follow instead.
describe("input stage emit", () => {
  const model = getModel("URX44V");
  const JACKS = "in.micline_3_4";
  const plan = (wires: Array<[string, string]>): Plan => {
    const p = emptyPlan("URX44V");
    ensureFixedConnections(model, p);
    for (const [from, to] of wires) setExclusiveConnection(p, `${from}:out`, `${to}:in`, "source");
    p.nodeParams[JACKS] = { gainL: 20, gainR: 30, phantomL: false, phantomR: false, hiZL: false, hiZR: false };
    p.nodeParams["in.aux"] = { dGain: 6 };
    p.nodeParams["in.sdplay"] = { dGain: 3 };
    return p;
  };
  const stage = (cmds: VdCommand[]): string[] =>
    cmds
      .filter((c) => ["PHANTOM", "HA_GAIN", "CLIP_SAFE", "HI_Z", "D_GAIN"].includes(c.name))
      .map((c) => `${c.name}@${c.paramId}:${c.y}`);

  it("sends the jacks and sources a channel reads, and no other", () => {
    const cmds = planToCommands(
      model,
      plan([
        [JACKS, "ch3"],
        ["in.aux", "ch_5_6"],
      ]),
    );
    expect(stage(cmds)).toEqual(["HI_Z@6:2", "PHANTOM@0:2", "HA_GAIN@1:2", "D_GAIN@9:0"]);
  });

  it("sends every jack and source under everyInputHolder", () => {
    const cmds = planToCommands(model, plan([]), "all", { everyInputHolder: true });
    const sent = new Set(stage(cmds));
    for (const a of ["HA_GAIN@1:2", "HA_GAIN@1:3", "D_GAIN@9:0", "D_GAIN@11:0"]) expect(sent.has(a), a).toBe(true);
  });

  it("puts the source selects ahead of the input stage", () => {
    const cmds = planToCommands(model, plan([[JACKS, "ch3"]]));
    const select = cmds.findIndex((c) => c.name === "INPUT_SOURCE" && c.y === channelInputSlots(model, "ch3")![0]);
    const gain = cmds.findIndex((c) => c.name === "HA_GAIN");
    expect(select, "the premise: CH 3's source select goes out").toBeGreaterThanOrEqual(0);
    expect(select).toBeLessThan(gain);
  });

  it("sends HI-Z ON behind +48V OFF, and HI-Z OFF ahead of +48V ON", () => {
    const on = plan([[JACKS, "ch3"]]);
    on.nodeParams[JACKS] = { ...on.nodeParams[JACKS], hiZL: true, phantomL: false };
    expect(stage(planToCommands(model, on)).slice(0, 2)).toEqual(["PHANTOM@0:2", "HI_Z@6:2"]);
    const off = plan([[JACKS, "ch3"]]);
    off.nodeParams[JACKS] = { ...off.nodeParams[JACKS], hiZL: false, phantomL: true };
    expect(stage(planToCommands(model, off)).slice(0, 2)).toEqual(["HI_Z@6:2", "PHANTOM@0:2"]);
  });

  it("bounds A.Gain to -8..+70 dB and D.Gain to ±24 dB", () => {
    const p = plan([
      [JACKS, "ch3"],
      ["in.aux", "ch_5_6"],
    ]);
    p.nodeParams[JACKS] = { ...p.nodeParams[JACKS], gainL: 90 };
    p.nodeParams["in.aux"] = { dGain: -40 };
    const cmds = planToCommands(model, p);
    expect(cmds.find((c) => c.name === "HA_GAIN")!.planValue).toBe(70);
    expect(cmds.filter((c) => c.name === "D_GAIN").map((c) => c.planValue)).toEqual([-24]);
  });

  // Crossed: CH 1/2 read MIC/LINE 3/4 and CH 3/4 read MIC/LINE 1/2, each jack side holding its
  // own value, so a value taken off the channel's index would land on the wrong jack.
  it("addresses the jack a channel reads, not the channel's own index", () => {
    const p = plan([
      [JACKS, "ch1"],
      [JACKS, "ch2"],
      ["in.micline_1_2", "ch3"],
      ["in.micline_1_2", "ch4"],
    ]);
    p.nodeParams["in.micline_1_2"] = { gainL: 11, gainR: 12, phantomL: true, phantomR: false };
    p.nodeParams[JACKS] = { gainL: 13, gainR: 14, phantomL: false, phantomR: true, hiZL: false, hiZR: false };
    const at = (name: string, y: number) =>
      planToCommands(model, p)
        .filter((c) => c.name === name && c.y === y)
        .map((c) => [c.node, c.planValue]);
    expect(at("HA_GAIN", 0)).toEqual([["in.micline_1_2", 11]]);
    expect(at("HA_GAIN", 1)).toEqual([["in.micline_1_2", 12]]);
    expect(at("HA_GAIN", 2)).toEqual([[JACKS, 13]]);
    expect(at("HA_GAIN", 3)).toEqual([[JACKS, 14]]);
    expect(at("PHANTOM", 0)).toEqual([["in.micline_1_2", 1]]);
    expect(at("PHANTOM", 3)).toEqual([[JACKS, 1]]);
  });

  it("sends a source's D.Gain for a mono channel on it, and none for a stereo channel on no source", () => {
    const mono = plan([["in.aux", "ch1"]]);
    mono.connections = mono.connections.filter((c) => c.to !== "ch_5_6:in");
    const cmds = planToCommands(model, mono);
    expect(cmds.filter((c) => c.name === "D_GAIN").map((c) => `${c.paramId}:${c.y}`)).toEqual(["9:0"]);
    expect(
      cmds.some((c) => c.name === "HA_GAIN" && c.y === 0),
      "and no A.Gain at the channel's index",
    ).toBe(false);
    const none = plan([]);
    expect(planToCommands(model, none).some((c) => c.name === "D_GAIN")).toBe(false);
  });

  // A stereo channel on a MIC/LINE pair reads both jacks, one per side.
  it("sends both jacks of a MIC/LINE pair a stereo channel reads", () => {
    const p = plan([["in.micline_1_2", "ch_5_6"]]);
    p.nodeParams["in.micline_1_2"] = { phantomL: true, phantomR: false };
    expect(
      planToCommands(model, p)
        .filter((c) => c.name === "PHANTOM")
        .map((c) => [c.node, c.y, c.planValue]),
    ).toEqual([
      ["in.micline_1_2", 0, 1],
      ["in.micline_1_2", 1, 0],
    ]);
  });

  it("sends URX22's HI-Z at its second jack", () => {
    const m22 = getModel("URX22");
    const p = emptyPlan("URX22");
    ensureFixedConnections(m22, p);
    setExclusiveConnection(p, "in.micline_1_2:out", "ch2:in", "source");
    p.nodeParams["in.micline_1_2"] = { hiZR: true };
    expect(stage(planToCommands(m22, p)).filter((a) => a.startsWith("HI_Z"))).toEqual(["HI_Z@6:1"]);
  });

  // Several channels on one holder share one address per value, so the write sends each once
  // with one owner — no collision to report.
  it.each(MODEL_IDS)("sends each input-stage address once when channels share a holder, %s", (id) => {
    const m = getModel(id);
    const p = defaultPlan(id);
    for (const n of m.nodes.filter((n) => n.kind === "channel")) {
      const from = isStereoChannel(n.id) ? "in.usbdaw_1_2" : "in.micline_1_2";
      setExclusiveConnection(p, `${from}:out`, `${n.id}:in`, "source");
    }
    const cmds = planToCommands(m, p).filter((c) =>
      ["PHANTOM", "HA_GAIN", "CLIP_SAFE", "HI_Z", "D_GAIN"].includes(c.name),
    );
    const addrs = cmds.map((c) => `${c.paramId}:${c.y}`);
    expect(addrs.length, "the premise: the stage is sent").toBeGreaterThan(0);
    expect(new Set(addrs).size).toBe(addrs.length);
    expect(collisionOwners(planToCommands(m, p))).toEqual([]);
    expect(cmds.some((c) => c.shadowed?.length)).toBe(false);
  });

  it("registers for follow the jacks no channel reads, and none it sends", () => {
    const p = plan([[JACKS, "ch3"]]);
    const follow = planToFollowOnlyAddrs(model, p).filter((f) => f.node === JACKS);
    expect(follow.every((f) => f.scoped && f.y === 3)).toBe(true);
    expect(new Set(follow.map((f) => f.name))).toEqual(new Set(["PHANTOM", "HA_GAIN", "CLIP_SAFE", "HI_Z"]));
  });
});

describe("Flex12GEQ (V1.5)", () => {
  const model = getModel("URX44V");
  const withGeq = (rate = 48000): Plan => {
    const p = defaultPlan("URX44V");
    p.sampleRate = rate;
    for (const id of ["bus.stereo", "bus.mix1", "bus.mix2"]) {
      const np = p.nodeParams[id]!;
      np.eqType = 2;
      np.geq!.sides![0].bands![17] = { gain: -3 };
      np.geq!.sides![1].limit = 2;
    }
    return p;
  };
  const named = (cmds: VdCommand[], name: string) => cmds.filter((c) => c.name === name);

  // STEREO's EQ Type is one address, at its L instance: there is none at y1, and a write there
  // is answered with no value, which stops a Live sync session. A MIX's is written at its L
  // instance alone, the R one following it on the unit.
  it("writes each bus's EQ Type ahead of its EQ ON, where the unit holds it", () => {
    const cmds = planToCommandsUncollapsed(model, withGeq());
    for (const [type, on, ys] of [
      ["STEREO_EQ_TYPE", "STEREO_EQ_ON", [0]],
      ["OUT_EQ_TYPE", "OUT_EQ_ON", [0, 2]],
    ] as const) {
      const t = named(cmds, type);
      expect(
        t.map((c) => [c.y, c.vdValue]),
        type,
      ).toEqual(ys.map((y) => [y, 2]));
      expect(Math.max(...t.map((c) => cmds.indexOf(c))), type).toBeLessThan(
        Math.min(...named(cmds, on).map((c) => cmds.indexOf(c))),
      );
    }
  });

  it("writes STEREO's 20 Hz band only, and every band of a MIX, per side", () => {
    const cmds = planToCommandsUncollapsed(model, withGeq());
    expect(named(cmds, "STEREO_GEQ_BAND").map((c) => uri(c))).toEqual([
      "/vd/parameters/545:0:0?operation=value",
      "/vd/parameters/545:0:1?operation=value",
    ]);
    const mix = named(cmds, "OUT_GEQ_BAND");
    expect(mix).toHaveLength(31 * 4);
    expect(mix.find((c) => c.paramId === 655 && c.y === 0)?.vdValue, "MIX 1 L 1 kHz at -3 dB").toBe(-300);
    expect(mix.find((c) => c.paramId === 655 && c.y === 2)?.vdValue, "MIX 2 L 1 kHz").toBe(-300);
  });

  it("writes the link at the L instance before the sides, and each side's limit before its bands", () => {
    const p = withGeq();
    p.nodeParams["bus.mix2"]!.geq!.link = 2; // R -> L
    const cmds = planToCommandsUncollapsed(model, p);
    expect(named(cmds, "OUT_GEQ_LINK").map((c) => [c.y, c.vdValue])).toEqual([
      [0, 0],
      [2, 2],
    ]);
    const limitR = cmds.findIndex((c) => c.name === "OUT_GEQ_LIMIT" && c.y === 1);
    expect(cmds[limitR].vdValue).toBe(2);
    const firstBandR = cmds.findIndex((c) => c.name === "OUT_GEQ_BAND" && c.y === 1);
    expect(limitR).toBeLessThan(firstBandR);
    expect(cmds.findIndex((c) => c.name === "OUT_GEQ_LINK" && c.y === 0)).toBeLessThan(
      cmds.findIndex((c) => c.name === "OUT_GEQ_ON" && c.y === 0),
    );
  });

  it("writes no GEQ value above 48 kHz, where the unit offers no Flex12GEQ", () => {
    const cmds = planToCommandsUncollapsed(model, withGeq(88_200));
    for (const name of [
      // …nor the type itself: a document loaded as written can name Flex12GEQ at that rate.
      "STEREO_EQ_TYPE",
      "OUT_EQ_TYPE",
      "STEREO_GEQ_ON",
      "STEREO_GEQ_LINK",
      "STEREO_GEQ_LIMIT",
      "STEREO_GEQ_BAND",
      "OUT_GEQ_ON",
      "OUT_GEQ_LINK",
      "OUT_GEQ_LIMIT",
      "OUT_GEQ_BAND",
    ])
      expect(named(cmds, name), name).toEqual([]);
  });

  it("writes only what a side names, and nothing for a side the document leaves out", () => {
    const p = withGeq();
    p.nodeParams["bus.mix1"]!.geq = { sides: [{ bands: [{ gain: -2 }] }] };
    const cmds = planToCommandsUncollapsed(model, p);
    const mix1 = (name: string) => named(cmds, name).filter((c) => c.y < 2);
    expect(mix1("OUT_GEQ_LINK")).toEqual([]);
    expect(mix1("OUT_GEQ_ON")).toEqual([]);
    expect(mix1("OUT_GEQ_LIMIT")).toEqual([]);
    expect(mix1("OUT_GEQ_BAND").map((c) => [c.paramId, c.y, c.vdValue])).toEqual([[638, 0, -200]]);
  });

  it("writes no GEQ value while a bus runs 4band PEQ, and its EQ Type all the same", () => {
    const p = withGeq();
    p.nodeParams["bus.mix2"]!.eqType = 0;
    const cmds = planToCommandsUncollapsed(model, p);
    expect(named(cmds, "OUT_EQ_TYPE").map((c) => [c.y, c.vdValue])).toEqual([
      [0, 2],
      [2, 0],
    ]);
    for (const name of ["OUT_GEQ_ON", "OUT_GEQ_LINK", "OUT_GEQ_LIMIT", "OUT_GEQ_BAND"])
      expect(
        named(cmds, name).filter((c) => c.y >= 2),
        name,
      ).toEqual([]);
    expect(
      named(cmds, "OUT_GEQ_BAND").filter((c) => c.y < 2),
      "MIX 1 still runs it",
    ).toHaveLength(62);
  });

  it("writes no band past the 31 a document's array may carry: a MIX's ids run on into other parameters", () => {
    const p = withGeq();
    const side = p.nodeParams["bus.mix1"]!.geq!.sides![0];
    side.bands = Array.from({ length: 40 }, () => ({ gain: -1 }));
    const ids = planToCommandsUncollapsed(model, p)
      .filter((c) => c.name === "OUT_GEQ_BAND")
      .map((c) => c.paramId);
    expect(Math.max(...ids)).toBe(668);
    expect(() => busGeq("bus.mix1")!.band(31)).toThrow(RangeError);
    expect(() => busGeq("bus.stereo")!.band(-1)).toThrow(RangeError);
  });

  it("registers STEREO's thirty unwritable bands, both sides, for the unit's own changes", () => {
    const follow = planToFollowOnlyAddrs(model, withGeq()).filter((a) => a.name === "STEREO_GEQ_BAND");
    expect(follow).toHaveLength(60);
    expect(
      follow.every(
        (a) => a.param === 545 && a.x >= 1 && a.x <= 30 && (a.y === 0 || a.y === 1) && a.node === "bus.stereo",
      ),
    ).toBe(true);
  });
});

// The basic channel controls go out through the control package: each command carries the setting
// it is written as, addressed by the package's channel number, and its raw value is the package's
// encoding of the value the package plans — inside the router's own bound.
describe("the basic channel controls through the control package", () => {
  const m = getModel("URX44V");
  const commandOf = (plan: Plan, name: string, y: number): VdCommand =>
    planToCommands(m, plan).find((c) => c.name === name && c.y === y)!;
  const mainOf = (plan: Plan, from: string) =>
    plan.connections.find((c) => c.from === `${from}:out` && c.to === "bus.stereo:in")!;

  it("carries each control's setting, mono and stereo, with a stereo channel's polarity by side", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(m, plan);
    plan.nodeParams.ch2 = { on: true, phase: true, recPoint: 2 };
    plan.nodeParams.ch_5_6 = { on: false, phaseL: true, phaseR: false, recPoint: 2 };
    plan.nodeColors.ch2 = COLOR_PALETTE[3]!.hex;
    const at = (channel: number, side?: "left" | "right") => (side ? { channel, side } : { channel });
    const settingOf = (name: string, y: number) => commandOf(plan, name, y).setting;
    expect(settingOf("CH_ON", 1)).toEqual({ model: "URX44V", id: "channel.on", target: at(2) });
    expect(settingOf("PHASE", 1)).toEqual({ model: "URX44V", id: "channel.polarity", target: at(2) });
    expect(settingOf("PHASE_L", 0)).toEqual({ model: "URX44V", id: "channel.polarity", target: at(5, "left") });
    expect(settingOf("PHASE_R", 0)).toEqual({ model: "URX44V", id: "channel.polarity", target: at(5, "right") });
    expect(settingOf("REC_POINT", 1)).toEqual({ model: "URX44V", id: "channel.rec-point", target: at(2) });
    expect(settingOf("CH_COLOR", 1)).toEqual({ model: "URX44V", id: "channel.color", target: at(2) });
    expect(settingOf("CH_FADER", 1)).toEqual({ model: "URX44V", id: "channel.fader", target: at(2) });
    expect(settingOf("CH_PAN", 1)).toEqual({ model: "URX44V", id: "channel.pan", target: at(2) });
    expect(settingOf("STEREO_ASSIGN_ON", 1)).toEqual({ model: "URX44V", id: "channel.stereo-assign", target: at(2) });
    expect(commandOf(plan, "PHASE_L", 0).vdValue).toBe(1);
  });

  it("sends a fader below its lowest level as -inf and one above +10 dB at +10 dB", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(m, plan);
    mainOf(plan, "ch1").params = { level: -200 };
    mainOf(plan, "ch2").params = { level: 12 };
    expect(commandOf(plan, "CH_FADER", 0).vdValue).toBe(VD_LEVEL_OFF);
    expect(commandOf(plan, "CH_FADER", 1).vdValue).toBe(1000);
    expect(commandOf(plan, "CH_FADER", 1).planValue).toBe(10);
  });

  it("plans a fader on its 0.01 dB grid and a pan on whole steps, a tie rounding down", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(m, plan);
    mainOf(plan, "ch1").params = { level: -0.005, pan: 0.5 };
    mainOf(plan, "ch2").params = { level: 0.005, pan: -0.5 };
    expect(commandOf(plan, "CH_FADER", 0).vdValue).toBe(-1);
    expect(commandOf(plan, "CH_FADER", 1).vdValue).toBe(0);
    expect(commandOf(plan, "CH_PAN", 0).vdValue).toBe(0);
    expect(commandOf(plan, "CH_PAN", 1).vdValue).toBe(-1);
  });

  it("holds a pan to ±63 before the package sees it", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(m, plan);
    mainOf(plan, "ch1").params = { pan: 80 };
    expect(commandOf(plan, "CH_PAN", 0).vdValue).toBe(63);
  });

  it("leaves a bus's colour off the package", () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(m, plan);
    plan.nodeColors["bus.mix1"] = COLOR_PALETTE[1]!.hex;
    expect(planToCommands(m, plan).find((c) => c.name === "MIX_COLOR")?.setting).toBeUndefined();
  });
});

// The outputs go out through the control package (K35 "Outputs and monitoring"): each output bus's
// EQ Type, EQ ON, 1-knob and PEQ bands, the STREAMING delay, and a MONITOR's MONO, CUE interrupt and
// PHONES level carry the package's setting, at the address the package writes it — a MIX's first
// instance alone — and a read names the same setting at each of those addresses (`outputSettingAt`).
// The Flex12GEQ bank stays the router's own.
describe("the outputs through the control package", () => {
  const OUTPUT_NAMES = new Set([
    "STEREO_EQ_TYPE",
    "OUT_EQ_TYPE",
    "STEREO_EQ_ON",
    "OUT_EQ_ON",
    "EQ_ONE_KNOB_ON",
    "EQ_ONE_KNOB_TYPE",
    "EQ_ONE_KNOB_LEVEL",
    "EQ_BAND_ON",
    "EQ_BAND_TYPE",
    "EQ_BAND_Q",
    "EQ_BAND_FREQ",
    "EQ_BAND_GAIN",
    "STREAM_DELAY_ON",
    "STREAM_DELAY_TIME",
    "STREAM_DELAY_FRAME_RATE",
    "MONITOR_MONO",
    "MONITOR_CUE_INTERRUPT",
    "PHONES_LEVEL",
  ]);
  const isOutput = (node: string | undefined): boolean => node !== undefined && /^bus\./.test(node);
  // The package's address for the setting; its preview, which the emit plans every value with, has
  // already refused a setting the package does not write there.
  const located = (c: VdCommand): { paramId: number; x: string; y: string } =>
    (
      settingHandlers as unknown as Record<
        string,
        { locate: (m: string, t: unknown) => { at: { paramId: number; x: string; y: string } } }
      >
    )[c.setting!.id]!.locate(c.setting!.model, c.setting!.target).at;
  const withOutputs = (id: ModelId): Plan => {
    const plan = defaultPlan(id);
    // Every 1-knob off, so the bands go out beside it, and the delay present.
    for (const bus of ["bus.stereo", "bus.mix1", "bus.mix2"]) {
      const np = plan.nodeParams[bus]!;
      plan.nodeParams[bus] = { ...np, eqOneKnob: { on: false, type: 1, level: 30 } };
    }
    return plan;
  };

  it("carries the package's setting at the address the package writes it, on every model", () => {
    for (const id of MODEL_IDS) {
      const commands = planToCommands(getModel(id), withOutputs(id)).filter(
        (c) => OUTPUT_NAMES.has(c.name) && isOutput(c.node),
      );
      expect(commands.length, `${id}: the premise, every output went out`).toBeGreaterThan(60);
      for (const c of commands) {
        expect(c.setting, `${id} ${c.name} ${c.node} ${c.paramId}:${c.y}`).toBeDefined();
        expect(located(c), `${id} ${c.name} ${c.node}`).toEqual({ paramId: c.paramId, x: "0", y: String(c.y) });
      }
      // A MIX's second instance is written by none of them.
      expect(commands.filter((c) => /^bus\.mix/.test(c.node!) && c.y % 2 === 1)).toEqual([]);
    }
  });

  it("names the same setting at each address a read takes, and none at a MIX's second instance", () => {
    const model = getModel("URX44V");
    let checked = 0;
    for (const c of planToCommands(model, withOutputs("URX44V"))) {
      if (!OUTPUT_NAMES.has(c.name) || !isOutput(c.node)) continue;
      expect(outputSettingAt(model, c.node!, c.paramId, c.y), `${c.name} ${c.node}`).toEqual(c.setting);
      expect(outputSettingAt(model, c.node!, c.paramId, c.y + 1), `${c.name} ${c.node} at y + 1`).toBeUndefined();
      checked++;
    }
    expect(checked).toBeGreaterThan(60);
    expect(outputSettingAt(model, "ch1", PARAMS.EQ_BAND_FREQ.id, 0)).toBeUndefined();
  });

  // The Flex12GEQ bank: the Link at the bus's first instance, and at each side's the [GEQ] button, the Limit and the
  // bands — STEREO's on x, of which the write sends the 20 Hz band alone, a MIX's on parameters of their own.
  it("carries the Flex12GEQ bank's setting at the address the package writes it, and names one at every band a read takes", () => {
    for (const id of MODEL_IDS) {
      const model = getModel(id);
      const plan = withOutputs(id);
      plan.sampleRate = 48_000;
      const buses = model.nodes.filter((n) => busGeq(n.id) !== null).map((n) => n.id);
      expect(buses.length, `${id}: the premise, a bus with the GEQ`).toBeGreaterThan(0);
      for (const bus of buses)
        plan.nodeParams[bus] = {
          ...plan.nodeParams[bus],
          eqType: EQ_TYPE_GEQ,
          geq: {
            link: 1,
            sides: [0, 1].map((s) => ({
              on: s === 0,
              limit: 1,
              bands: Array.from({ length: GEQ_BAND_COUNT }, (_, x) => ({ gain: x % 2 ? 1.5 : -2 })),
            })),
          },
        };
      const geq = planToCommands(model, plan).filter((c) => /GEQ_(LINK|ON|LIMIT|BAND)$/.test(c.name));
      expect(geq.length, `${id}: the premise, the bank went out`).toBeGreaterThan(30);
      for (const c of geq) {
        expect(c.setting?.id, `${id} ${c.name} ${c.node} ${c.paramId}:${c.x}:${c.y}`).toMatch(/^bus\.geq\./);
        expect(located(c), `${id} ${c.name} ${c.node}`).toEqual({ paramId: c.paramId, x: String(c.x), y: String(c.y) });
        expect(outputSettingAt(model, c.node!, c.paramId, c.y, c.x)).toEqual(c.setting);
      }
      // One Link per bus, at its first instance.
      for (const bus of buses)
        expect(geq.filter((c) => c.node === bus && c.setting!.id === "bus.geq.link").map((c) => c.y)).toEqual([
          busGeq(bus)!.sides[0],
        ]);
      // STEREO's bands past 20 Hz are not written, and every one of them is read as the band it is.
      if (buses.includes("bus.stereo")) {
        expect(geq.filter((c) => c.node === "bus.stereo" && c.setting!.id === "bus.geq.gain").map((c) => c.x)).toEqual([
          0, 0,
        ]);
        expect(outputSettingAt(model, "bus.stereo", PARAMS.STEREO_GEQ_BAND.id, 1, 30)).toEqual({
          model: id,
          id: "bus.geq.gain",
          target: { bus: "stereo", side: "right", band: "20000" },
        });
      }
    }
    const model = getModel("URX44V");
    // No band past the 31, no Link at a second instance, and nothing at x on a MIX.
    expect(outputSettingAt(model, "bus.stereo", PARAMS.STEREO_GEQ_BAND.id, 0, 31)).toBeUndefined();
    expect(outputSettingAt(model, "bus.mix1", PARAMS.OUT_GEQ_BAND.id + 31, 0)).toBeUndefined();
    expect(outputSettingAt(model, "bus.mix1", PARAMS.OUT_GEQ_LINK.id, 1)).toBeUndefined();
    expect(outputSettingAt(model, "bus.mix2", PARAMS.OUT_GEQ_ON.id, 1)).toBeUndefined();
    expect(outputSettingAt(model, "bus.mix1", PARAMS.OUT_GEQ_ON.id, 0, 1)).toBeUndefined();
    expect(outputSettingAt(model, "bus.mix2", PARAMS.OUT_GEQ_LIMIT.id, 3)).toEqual({
      model: "URX44V",
      id: "bus.geq.limit",
      target: { bus: "mix-2", side: "right" },
    });
  });
});

// The channel processing family goes out through the control package (K35 "Channel processing"):
// each command carries the package's setting — the input EQ's bands by the band their address
// belongs to, the SSMCS EQ's by their own, the ducker's at the stereo channel it hangs under — and a
// read names the same setting at each of those addresses, whichever bank the channel's mode selects
// (`processingSettingAt`). The SSMCS internal values keep their own read, so the read names none.
describe("channel processing through the control package", () => {
  const model = getModel("URX44V");
  const plan = defaultPlan("URX44V");
  plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, compEqType: COMP_EQ_SSMCS, ssmcs: structuredClone(SSMCS_INITIAL) };
  const ducker = model.nodes.find((n) => n.kind === "ducker")!;
  const commands = planToCommands(model, plan);
  const of = (name: string, node: string): VdCommand | undefined =>
    commands.find((c) => c.name === name && c.node === node);

  it("carries each command's package setting", () => {
    expect(of("HPF_FREQ", "ch1")?.setting).toEqual({
      model: "URX44V",
      id: "channel.hpf.frequency",
      target: { channel: 1 },
    });
    expect(of("SSMCS_EQ_MID_Q", "ch2")?.setting).toEqual({
      model: "URX44V",
      id: "channel.ssmcs.eq.band.q",
      target: { channel: 2, band: "mid" },
    });
    const lowMid = inputEq(model, "ch_5_6", COMP_EQ_COMP_FIRST)!.bands.find((b) => b.name === "lowMid")!;
    expect(commands.find((c) => c.paramId === lowMid.freq && c.node === "ch_5_6")?.setting).toEqual({
      model: "URX44V",
      id: "channel.eq.band.frequency",
      target: { channel: 5, band: "low-mid" },
    });
    expect(of("DUCKER_THRESHOLD", ducker.id)?.setting).toEqual({
      model: "URX44V",
      id: "channel.ducker.threshold",
      target: { channel: channelOf(ducker.attachTo!) },
    });
  });

  it("names no setting for a command outside the family, nor for a band the EQ does not have", () => {
    const fader = { name: "CH_FADER", paramId: PARAMS.CH_FADER.id } as VdCommand;
    expect(() => processingSetting(model, fader, 1)).toThrow(/no channel processing command/);
    const band = { name: "EQ_BAND_FREQ", paramId: PARAMS.EQ_BAND_FREQ.id } as VdCommand;
    expect(() => processingSetting(model, band, 1, inputEq(model, "ch1", COMP_EQ_COMP_FIRST))).toThrow(/is no band/);
  });

  it("names the same setting at each address a read takes, and none outside the family", () => {
    let checked = 0;
    for (const c of commands) {
      if (!c.setting || !isProcessingSetting(c.setting.id) || c.node === undefined) continue;
      const internal = SSMCS_INTERNAL_SETTINGS.some((s) => s.name === c.name);
      expect(processingSettingAt(model, c.node, c.paramId), `${c.name} ${c.node}`).toEqual(
        internal ? undefined : c.setting,
      );
      checked++;
    }
    expect(checked, "the premise: both banks and the ducker went out").toBeGreaterThan(100);
    expect(processingSettingAt(model, "ch1", PARAMS.CH_FADER.id)).toBeUndefined();
    expect(processingSettingAt(model, "bus.mix1", PARAMS.EQ_BAND_FREQ.id)).toBeUndefined();
  });

  // Only a value the package sends on a coarser step than the plan holds carries its exact raw:
  // nothing a model's own new plan holds does.
  it("carries the exact raw only where the package's step moves the value", () => {
    for (const id of MODEL_IDS) {
      const exact = planToCommands(getModel(id), defaultPlan(id)).filter((c) => c.exact !== undefined);
      expect(
        exact.map((c) => c.name),
        id,
      ).toEqual([]);
    }
    const off = structuredClone(plan);
    const np = off.nodeParams[ducker.id]!;
    off.nodeParams[ducker.id] = { ...np, ducker: { ...np.ducker, range: -40.5 } };
    const sent = planToCommands(model, off).find((c) => c.name === "DUCKER_RANGE" && c.node === ducker.id)!;
    expect([sent.vdValue, sent.exact]).toEqual([-4100, -4050]);
    expect([heldAsAsked(sent, -4050), heldAsAsked(sent, -4100), heldAsAsked(sent, -4000)]).toEqual([true, true, false]);
  });

  it("sends a value off the package's steps on the package's step, a tie going down", () => {
    const off = structuredClone(plan);
    const np = off.nodeParams[ducker.id]!;
    off.nodeParams[ducker.id] = { ...np, ducker: { ...np.ducker, threshold: -40.5 } };
    const sent = planToCommands(model, off).find((c) => c.name === "DUCKER_THRESHOLD" && c.node === ducker.id)!;
    expect(sent.vdValue).toBe(-4100);
    expect(of("DUCKER_THRESHOLD", ducker.id)!.vdValue).toBe(-4000);
  });
});

// The oscillator goes out through the control package (K35 "Oscillator and meters"): the generator's
// settings and each bus's assign switch carry the package's setting, at the address the package
// writes it, and a read names the same setting at each of those addresses (`oscillatorSettingAt`).
describe("the oscillator through the control package", () => {
  const OSC_NAMES = new Set([
    "OSC_ON",
    "OSC_LEVEL",
    "OSC_MODE",
    "OSC_FREQ",
    "OSC_BURST_WIDTH",
    "OSC_BURST_INTERVAL",
    "OSC_ASSIGN_STEREO",
    "OSC_ASSIGN_MIX",
    "OSC_ASSIGN_FX",
  ]);
  const located = (c: VdCommand): { paramId: number; x: string; y: string } =>
    (
      settingHandlers as unknown as Record<
        string,
        { locate: (m: string, t: unknown) => { at: { paramId: number; x: string; y: string } } }
      >
    )[c.setting!.id]!.locate(c.setting!.model, c.setting!.target).at;
  const withAssigns = (id: ModelId): Plan => {
    const plan = defaultPlan(id);
    plan.nodeParams["bus.osc"] = {
      ...plan.nodeParams["bus.osc"],
      osc: { on: true, level: -20, mode: 2, freq: 440, width: 0.5, interval: 3 },
    };
    for (const bus of ["bus.stereo", "bus.mix1", "bus.fx2"])
      setExclusiveConnection(plan, ref("bus.osc", "out"), ref(bus, "in"), "sendSwitch");
    return plan;
  };

  it("carries the package's setting at the address the package writes it, on every model", () => {
    for (const id of MODEL_IDS) {
      const commands = planToCommands(getModel(id), withAssigns(id)).filter((c) => OSC_NAMES.has(c.name));
      // Six generator settings, and the assign switches of STEREO and both MIX buses per side and of both FX buses.
      expect(commands.length, `${id}: the premise`).toBe(6 + 2 * 3 + 2);
      for (const c of commands) {
        expect(c.setting, `${id} ${c.name} ${c.paramId}:${c.y}`).toBeDefined();
        expect(located(c), `${id} ${c.name} ${c.node}`).toEqual({ paramId: c.paramId, x: "0", y: String(c.y) });
      }
    }
  });

  it("names the same setting at each address a read takes, and none elsewhere", () => {
    const model = getModel("URX44V");
    for (const c of planToCommands(model, withAssigns("URX44V"))) {
      if (!OSC_NAMES.has(c.name)) continue;
      expect(oscillatorSettingAt(model, c.node!, c.paramId, c.y), `${c.name} ${c.node}`).toEqual(c.setting);
    }
    expect(oscillatorSettingAt(model, "bus.osc", PARAMS.OSC_ON.id, 1)).toBeUndefined();
    expect(oscillatorSettingAt(model, "bus.fx1", PARAMS.OSC_ASSIGN_FX.id, 1)).toBeUndefined();
    expect(oscillatorSettingAt(model, "bus.mix1", PARAMS.OSC_ASSIGN_MIX.id, 2)).toBeUndefined();
    expect(oscillatorSettingAt(model, "bus.mon1", PARAMS.OSC_ASSIGN_MIX.id, 0)).toBeUndefined();
  });

  // The router bounds the level first, as it bounds every value it sends: the package writes
  // nothing below the generator's lowest level.
  it("sends a level below the generator's range at its lowest", () => {
    const plan = withAssigns("URX44V");
    plan.nodeParams["bus.osc"]!.osc!.level = -120;
    const level = planToCommands(getModel("URX44V"), plan).find((c) => c.name === "OSC_LEVEL")!;
    expect([level.planValue, level.vdValue]).toEqual([-96, -9600]);
  });
});

it("keeps the first-stop fallback and excludes the display INF marker from finite nearest-stop searches", () => {
  for (const value of [NaN, Infinity, -Infinity]) expect(nearestStepIndex(COMP_RATIO_STEPS, value)).toBe(0);
  expect(nearestStepIndex(COMP_RATIO_STEPS, 1000)).toBe(COMP_RATIO_STEPS.length - 2);
  expect(COMP_RATIO_STEPS[nearestStepIndex(COMP_RATIO_STEPS, 1.175)]).toBe(1.15);
});

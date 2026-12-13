import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getModel } from "../../models";
import { emptyPlan, ensureFixedConnections, setExclusiveConnection, type Plan, type PlanConnection } from "../plan";
import { ref } from "../../models/types";

// readback.ts pulls live values through platform.vdGet, so mock that module: the
// rest of platform.ts (file IO, dialogs) is untouched here.
// Every write and package read lands on the mocked platform (device-io.test-util.ts).
vi.mock("./device-write", async (importOriginal) =>
  (await import("./device-io.test-util")).writeThroughVdSet(await importOriginal()),
);
vi.mock("./device-read", async (importOriginal) =>
  (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
);
vi.mock("../platform", () => ({ vdGet: vi.fn(), vdGetStr: vi.fn() }));

import { vdGet, vdGetStr } from "../platform";
import { COLOR_OFF, COLOR_PALETTE, D_GAIN_SOURCES, MIC_LINE_JACK_BASE, PARAMS, silentKey } from "./params";
import { fxEffectTypes, fxParams, resolveFxEffectType } from "./fx-effect";
import { defaultPlan } from "../../models/initial-state";
import { applyDeviceState, applySilentState, applySourceState, formatReadbackReport, heldByHold } from "./readback";
import { readableContestKey } from "../plan-history";
import { SETTLE_TIMEOUT_MS, writeSettle } from "./settle";
import type { PendingWrites } from "./settle";
import {
  addrKey,
  eqOneKnob,
  insertFxControl,
  MIX_FADER_INSTANCES,
  outputEq,
  planToCommands,
  sendControl,
} from "./translate";
import {
  insertFxDefaults,
  insertFxEngine,
  insertFxFamilyOf,
  insertFxReadableSlots,
  seedInsertFxParams,
} from "./insert-fx-effect";
import { unwrittenRaw, unwrittenText } from "./device-io.test-util";
import { deviceRead, deviceReadHeldName } from "./device-read";
import { LEVEL_OFF_DB, VD_LEVEL_OFF } from "./vd";

const model = getModel("URX44V");

// Build the device's "current state" table from what emit would write for a plan,
// so vdGet returns exactly the values planToCommands produced. This is the heart
// of the emit↔readback round-trip: any address emit did not set falls back to a
// neutral default (0, or the none sentinel for port-refs).
function deviceTableFor(plan: Plan): Map<string, number> {
  // A unit holds every slot of the effect a selector names — it fills the engine when the effect is selected,
  // as the app's selection seeds the plan — where the plan's own emit sends only the slots the plan holds. The
  // read takes each slot through the control package, which refuses a 0 at some of them.
  const full = structuredClone(plan);
  for (const np of Object.values(full.nodeParams))
    if (np?.insertFx !== undefined) np.insertFxParams = seedInsertFxParams(np.insertFxParams, np.insertFx).params;
  const table = new Map<string, number>();
  for (const cmd of planToCommands(model, full)) table.set(`${cmd.paramId}:${cmd.x}:${cmd.y}`, cmd.vdValue);
  return table;
}

/** What the unit does when its panel moves a layout head at `at` to `value`: it fills the array the head lays
 *  out with the new effect's factory values (an FX type its FX array, an Insert-FX selector its engine). */
function moveHead(table: Map<string, number>, at: string, value: number): void {
  table.set(at, value);
  const paramId = Number(at.split(":")[0]);
  if (paramId === 679 || paramId === 683) {
    for (const d of fxParams(value)) table.set(`${paramId === 679 ? 681 : 685}:0:${d.slot}`, d.def);
    return;
  }
  const family = insertFxFamilyOf(value);
  if (!family) return;
  const engine = insertFxEngine(family, paramId !== 135);
  for (const [slot, raw] of Object.entries(insertFxDefaults(family, value))) table.set(`${engine}:0:${slot}`, raw);
}

function mockVdGetFrom(table: Map<string, number>): void {
  vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
    const hit = table.get(`${paramId}:${x}:${y}`);
    if (hit !== undefined) return Promise.resolve(hit);
    return Promise.resolve(unwrittenRaw(paramId, x, y));
  });
}

// Compare the wires that survive a round trip, ignoring iteration order. Fixed
// bus→STEREO FX channels carry a -∞ default emit/readback do not touch, so compare
// on (from,to,kind) plus the params the readback actually reconstructs.
function wireKey(c: PlanConnection): string {
  const p = c.params ?? {};
  // An unedited fader/pan/tap (undefined) means unity/center/POST; readback always
  // materializes those as 0/0/"post" off the device, so coalesce for an
  // apples-to-apples comparison rather than flagging a representation difference as
  // drift. (The fixed FX channel → MIX sends seed level only; readback adds tap.)
  return [c.from, c.to, c.kind, p.level ?? 0, p.pan ?? 0, p.tap ?? "post", p.oscL, p.oscR].join("|");
}

beforeEach(() => {
  vi.mocked(vdGet).mockReset();
  // Names read via the string IPC; default to empty (no custom name) so the
  // numeric round-trip tests see clean nodeNames. Name-specific tests override.
  vi.mocked(vdGetStr).mockReset();
  vi.mocked(vdGetStr).mockImplementation((id) => Promise.resolve(unwrittenText(id)));
});

// A representative plan touching every readback group: channel strip, sends,
// bus faders/EQ, insert FX, ducker, master/monitor, OSC + assign, and routing.
// Shared by the round-trip and provenance blocks (one definition, so the two
// cannot drift). Edits the seeded fixed sends in place rather than pushing
// duplicate wires.
function richPlan(): Plan {
  const plan = emptyPlan("URX44V");
  ensureFixedConnections(model, plan);

  // Channel main path level/pan on the fixed CH→STEREO send.
  const ch1Stereo = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in");
  // Use pan extremes that survive the ±63 device quantization exactly.
  ch1Stereo!.params = { level: -6, pan: 63 };

  // Mono channel strip (CH1): on/hpf/phase/comp-eq + GATE/COMP/EQ, reading jack 1, whose
  // A.Gain / +48V / Clip Safe it applies.
  setExclusiveConnection(plan, "in.micline_1_2:out", "ch1:in", "source");
  plan.nodeParams["in.micline_1_2"] = { gainL: -8, phantomL: true, clipSafeL: true };
  plan.nodeParams.ch1 = {
    on: false,
    hpf: true,
    hpfFreq: 118,
    phase: true,
    compEqType: 0,
    gateOn: true,
    compOn: true,
    eqOn: true,
    gate: { threshold: -40, range: -30, attack: 10.12, hold: 11.8, decay: 100.1 },
    comp: { threshold: -30, ratio: 4, gain: 6, attack: 20, release: 200 },
    eqBands: [
      { on: true, freq: 100, q: 1, gain: 3 },
      { on: false, freq: 1000, q: 2, gain: -3 },
      { on: true, freq: 3000, q: 0.7, gain: 1 },
      { on: true, freq: 8000, q: 1.5, gain: -2 },
    ],
  };

  // Stereo channel (CH5/6): independent L/R phase, reading USB MAIN A, whose D.Gain it applies.
  setExclusiveConnection(plan, "in.usbmain_a:out", "ch_5_6:in", "source");
  plan.nodeParams["in.usbmain_a"] = { dGain: -12 };
  plan.nodeParams.ch_5_6 = { phaseL: true, phaseR: false };

  // CH1 → MIX1 send (level/pan/PRE tap) and CH1 → FX1 send (level only — CH → FX
  // taps are read-only, so a tap cannot round-trip through a software write). Both
  // are fixed (always-wired) sends seeded above, so set their params in place.
  const ch1Mix1 = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.mix1:in");
  ch1Mix1!.params = { level: -3, pan: -63, tap: "pre" };
  const ch1Fx1 = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.fx1:in");
  ch1Fx1!.params = { level: -9 };

  // Bus faders / EQ / insert FX.
  plan.nodeParams["bus.stereo"] = { on: true, level: 2, eqOn: true, insertFx: 1793 };
  // Compander-S beside STEREO's Compander-H: one engine, one layout. A Multi-band compressor here would be two
  // layouts on that engine, which the load refuses and the control package reads no value of.
  plan.nodeParams["bus.mix1"] = { level: -4, insertFx: 1794 };

  // Ducker on + detail (out.ducker1 → ch_5_6, stereo index 0).
  plan.nodeParams["out.ducker1"] = {
    duckerOn: true,
    ducker: { threshold: -50, range: -20, attack: 25, decay: 1500 },
  };

  // Monitor buses + oscillator generator.
  plan.nodeParams["bus.mon1"] = { level: -10, cueInterrupt: true, mono: true };
  plan.nodeParams["bus.mon2"] = { level: -20, cueInterrupt: false, mono: false };
  plan.nodeParams["bus.osc"] = { osc: { on: true, level: -12, mode: 0, freq: 1000 } };

  // OSC → STEREO assign (L/R on).
  plan.connections.push({
    from: "bus.osc:out",
    to: "bus.stereo:in",
    kind: "sendSwitch",
    params: { oscL: true, oscR: true },
  });

  // Routing selectors: streaming source + monitor1 source from a MIX bus; an
  // input source on CH2; an output patch on out.main. STREAMING's MIX 1 takes the
  // place of the STEREO a new plan carries, since it holds one source.
  setExclusiveConnection(plan, "bus.mix1:out", "bus.stream:in", "source");
  plan.connections.push({ from: "bus.mix2:out", to: "bus.mon1:in", kind: "source" });
  plan.connections.push({ from: "in.aux:out", to: "ch2:in", kind: "source" });
  plan.connections.push({ from: "bus.stereo:out", to: "out.main:in", kind: "patch" });

  return plan;
}

describe("applyDeviceState round-trip", () => {
  it("reconstructs the plan's node params from the device's emitted state", async () => {
    const source = richPlan();
    mockVdGetFrom(deviceTableFor(source));

    // Start from a blank plan and let readback rebuild it from the device.
    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);

    expect(result.errors).toEqual([]);

    // Channel strip values decoded back to plan units.
    expect(target.nodeParams.ch1.on).toBe(false);
    expect(target.nodeParams["in.micline_1_2"].gainL).toBe(-8);
    expect(target.nodeParams.ch1.hpf).toBe(true);
    expect(target.nodeParams.ch1.hpfFreq).toBe(118);
    expect(target.nodeParams["in.micline_1_2"].phantomL).toBe(true);
    expect(target.nodeParams["in.micline_1_2"].clipSafeL).toBe(true);
    expect(target.nodeParams.ch1.phase).toBe(true);
    expect(target.nodeParams.ch1.gateOn).toBe(true);
    expect(target.nodeParams.ch1.compOn).toBe(true);
    expect(target.nodeParams.ch1.eqOn).toBe(true);
    expect(target.nodeParams.ch1.gate).toMatchObject({
      threshold: -40,
      range: -30,
      attack: 10.12,
      hold: 11.8,
      decay: 100.1,
    });
    expect(target.nodeParams.ch1.comp).toMatchObject({ threshold: -30, ratio: 4, gain: 6 });
    expect(target.nodeParams.ch1.eqBands?.[0]).toMatchObject({ on: true, gain: 3 });

    // The source's D.Gain + the stereo channel's L/R phase.
    expect(target.nodeParams["in.usbmain_a"].dGain).toBe(-12);
    expect(target.nodeParams.ch_5_6.phaseL).toBe(true);
    expect(target.nodeParams.ch_5_6.phaseR).toBe(false);

    // Bus faders / EQ / insert FX / master on.
    expect(target.nodeParams["bus.stereo"].level).toBe(2);
    expect(target.nodeParams["bus.stereo"].eqOn).toBe(true);
    expect(target.nodeParams["bus.stereo"].insertFx).toBe(1793);
    expect(target.nodeParams["bus.stereo"].on).toBe(true);
    expect(target.nodeParams["bus.mix1"].level).toBe(-4);
    expect(target.nodeParams["bus.mix1"].insertFx).toBe(1794);

    // Ducker.
    expect(target.nodeParams["out.ducker1"].duckerOn).toBe(true);
    expect(target.nodeParams["out.ducker1"].ducker).toMatchObject({ threshold: -50, range: -20 });

    // Monitor + oscillator.
    expect(target.nodeParams["bus.mon1"]).toMatchObject({ level: -10, cueInterrupt: true, mono: true });
    expect(target.nodeParams["bus.mon2"]).toMatchObject({ cueInterrupt: false, mono: false });
    expect(target.nodeParams["bus.osc"].osc).toMatchObject({ on: true, mode: 0, freq: 1000 });
  });

  it("round-trips a SSMCS-mode channel's raw detail values", async () => {
    const source = emptyPlan("URX44V");
    ensureFixedConnections(model, source);
    source.nodeParams.ch1 = {
      compEqType: 1,
      compOn: true,
      eqOn: true,
      ssmcs: {
        on: true,
        compDrive: 100,
        morphing: 16,
        outGain: 243,
        comp: { attack: 170, release: 159, ratio: 60, knee: 2, threshold: 100, makeup: 70 },
        sc: { on: true, q: 12, freq: 30, gain: 133 },
        eq: {
          low: { on: true, freq: 32, gain: 180 },
          mid: { on: true, q: 12, freq: 72, gain: 243 },
          high: { on: true, freq: 112, gain: 180 },
        },
      },
    };
    mockVdGetFrom(deviceTableFor(source));

    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);
    expect(result.errors).toEqual([]);

    const s = target.nodeParams.ch1.ssmcs!;
    expect(target.nodeParams.ch1.compEqType).toBe(1);
    expect(s.on).toBe(true);
    expect(s.compDrive).toBe(100);
    expect(s.morphing).toBe(16);
    expect(s.outGain).toBe(243);
    expect(s.comp).toMatchObject({ attack: 170, release: 159, ratio: 60, knee: 2, threshold: 100, makeup: 70 });
    expect(s.sc).toMatchObject({ on: true, q: 12, freq: 30, gain: 133 });
    expect(s.eq?.mid).toMatchObject({ on: true, q: 12, freq: 72, gain: 243 });
    expect(s.eq?.low?.q).toBeUndefined();
    expect(s.eq?.high?.q).toBeUndefined();
    // The 4-band PEQ is not present in SSMCS mode.
    expect(target.nodeParams.ch1.eqBands).toBeUndefined();
  });

  // The SSMCS compressor's internal Threshold and Makeup go through their own read: the address
  // once per channel, and a reading outside 0..200 fails the channel instead of reaching the plan.
  describe("the SSMCS internal settings", () => {
    const ssmcsSource = (threshold: number, makeup: number) => {
      const source = emptyPlan("URX44V");
      ensureFixedConnections(model, source);
      source.nodeParams.ch2 = { compEqType: 1, ssmcs: { comp: { threshold, makeup } } };
      return deviceTableFor(source);
    };
    const readsOf = (paramId: number) => vi.mocked(vdGet).mock.calls.filter(([id]) => id === paramId);

    it.each([0, 200])("read %d once each, at x 0 and the channel's y", async (v) => {
      mockVdGetFrom(ssmcsSource(v, v));
      const target = emptyPlan("URX44V");
      const result = await applyDeviceState(model, target);
      expect(result.errors).toEqual([]);
      expect(target.nodeParams.ch2.ssmcs?.comp).toMatchObject({ threshold: v, makeup: v });
      // Only ch2 is in SSMCS mode, so only its y is read.
      expect(readsOf(100)).toEqual([[100, 0, 1]]);
      expect(readsOf(101)).toEqual([[101, 0, 1]]);
    });

    it.each([
      ["above the range", 100, 201],
      ["below the range", 101, -1],
      ["a fraction", 100, 99.5],
    ])("fail the channel's read on a reading %s", async (_, paramId, reading) => {
      const table = ssmcsSource(100, 70);
      table.set(`${paramId}:0:1`, reading);
      mockVdGetFrom(table);
      const target = emptyPlan("URX44V");
      const result = await applyDeviceState(model, target);
      const name = paramId === 100 ? "SSMCS_COMP_THRESHOLD" : "SSMCS_COMP_MAKEUP";
      expect(result.errors).toEqual([expect.stringContaining(`${name}: read ${reading}`)]);
      expect(result.unreadNodes.has("ch2")).toBe(true);
      expect(target.nodeParams.ch2?.ssmcs).toBeUndefined();
    });
  });

  // The rest of a channel's processing is read through the control package (K35 "Channel
  // processing"), the ducker as the stereo channel it hangs under: a raw the package reads as an
  // invalid response fails the read of the node, where the router's own decode would have taken it
  // — a switch at 2 as on, a knee off its menu as it came.
  describe("a channel's processing, read through the control package", () => {
    const ducker = model.nodes.find((n) => n.kind === "ducker")!;
    it.each([
      ["an HPF switch at 2", "ch1", `${PARAMS.HPF_ON.id}:0:0`, 2],
      ["a COMP knee off its menu", "ch1", `${PARAMS.COMP_KNEE.id}:0:0`, 99],
      ["a stereo channel's LOW band frequency of 0", "ch_5_6", `${PARAMS.STEREO_CH_EQ_ON.id + 8}:0:0`, 0],
      ["a ducker switch at 2", ducker.id, `${PARAMS.DUCKER_ON.id}:0:0`, 2],
    ])("fails the read of a node on %s", async (_, node, at, raw) => {
      mockVdGetFrom(new Map([[at, raw]]));
      const target = emptyPlan("URX44V");
      const result = await applyDeviceState(model, target);
      const label = model.nodes.find((n) => n.id === node)!.label;
      expect(result.errors).toContain(`${label}: broker-bad-response: ${at}`);
      expect(result.unreadNodes.has(node)).toBe(true);
    });

    it("fails the read of a channel whose SSMCS preset is no preset", async () => {
      const source = emptyPlan("URX44V");
      ensureFixedConnections(model, source);
      source.nodeParams.ch2 = { compEqType: 1, ssmcs: { sweetSpotData: 3 } };
      mockVdGetFrom(deviceTableFor(source));
      const preset = `${PARAMS.SWEET_SPOT_DATA.id}:0:1`;
      vi.mocked(vdGetStr).mockImplementation((id, x, y) =>
        Promise.resolve(`${id}:${x}:${y}` === preset ? "" : unwrittenText(id)),
      );
      const target = emptyPlan("URX44V");
      const result = await applyDeviceState(model, target);
      expect(result.errors).toContain(`CH 2: broker-bad-response: ${preset}`);
      expect(result.unreadNodes.has("ch2")).toBe(true);
      // …and a preset the unit holds is read as its index.
      vi.mocked(vdGetStr).mockImplementation((id, x, y) =>
        Promise.resolve(`${id}:${x}:${y}` === preset ? "0003" : unwrittenText(id)),
      );
      const again = emptyPlan("URX44V");
      expect((await applyDeviceState(model, again)).errors).toEqual([]);
      expect(again.nodeParams.ch2?.ssmcs?.sweetSpotData).toBe(3);
    });
  });

  it("reconstructs the same wire set (sends, OSC assign, routing) as the source plan", async () => {
    const source = richPlan();
    mockVdGetFrom(deviceTableFor(source));

    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target);

    const sourceKeys = source.connections.map(wireKey).sort();
    const targetKeys = target.connections.map(wireKey).sort();
    expect(targetKeys).toEqual(sourceKeys);
  });

  it("round-trips the channel main fader/pan onto the fixed STEREO send", async () => {
    const source = richPlan();
    mockVdGetFrom(deviceTableFor(source));

    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target);

    const conn = target.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in");
    expect(conn!.params).toMatchObject({ level: -6, pan: 63 });
  });

  // Every jack and source holds its own value, so a read at the wrong y or the wrong id lands a
  // number that belongs to another holder. Read on a plan with no wires: the read takes every
  // jack and source whether or not a channel reads it.
  it("reads every jack's input stage and every source's D.Gain onto its own node", async () => {
    vi.mocked(vdGet).mockImplementation((paramId: number, _x: number, y: number) => {
      if (paramId === PARAMS.HA_GAIN.id) return Promise.resolve((10 + y) * 100);
      if (paramId === PARAMS.PHANTOM.id) return Promise.resolve(y % 2);
      if (paramId === PARAMS.CLIP_SAFE.id) return Promise.resolve((y + 1) % 2);
      if (paramId === PARAMS.HI_Z.id) return Promise.resolve(y === 2 ? 1 : 0);
      if (paramId === 12) return Promise.resolve(100 * (3 + y));
      if (Object.values(D_GAIN_SOURCES).some((a) => a.id === paramId)) return Promise.resolve(paramId * 100);
      return Promise.resolve(unwrittenRaw(paramId, _x, y));
    });
    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);
    expect(result.errors).toEqual([]);
    expect(target.nodeParams["in.micline_1_2"]).toEqual({
      gainL: 10,
      gainR: 11,
      phantomL: false,
      phantomR: true,
      clipSafeL: true,
      clipSafeR: false,
    });
    expect(target.nodeParams["in.micline_3_4"]).toEqual({
      gainL: 12,
      gainR: 13,
      phantomL: false,
      phantomR: true,
      clipSafeL: true,
      clipSafeR: false,
      hiZL: true,
      hiZR: false,
    });
    const dGain = Object.fromEntries(
      model.nodes.filter((n) => D_GAIN_SOURCES[n.id]).map((n) => [n.id, target.nodeParams[n.id]?.dGain]),
    );
    expect(dGain).toEqual({
      "in.aux": 9,
      "in.sdplay": 11,
      "in.usbdaw_1_2": 3,
      "in.usbdaw_3_4": 5,
      "in.usbdaw_5_6": 7,
      "in.usbdaw_7_8": 9,
      "in.usbdaw_9_10": 11,
      "in.usbdaw_11_12": 13,
      "in.usbmain_a": 13,
      "in.usbmain_b": 14,
      "in.usbmain_c": 15,
      "in.usbsub": 16,
      "in.hdmi": 17,
    });
    for (const id of ["ch1", "ch2", "ch3", "ch4", "ch_5_6"])
      for (const key of ["gain", "phantom", "clipSafe", "hiZ", "dGain"])
        expect(target.nodeParams[id], `${id} holds no ${key}`).not.toHaveProperty(key);
  });

  // A failed read at an address an unverified mapping names says which: on URX44 the jacks
  // rest on the jack axis.
  it("names the guess a failed input-stage read rests on", async () => {
    const m44 = getModel("URX44");
    vi.mocked(vdGet).mockImplementation((id: number, _x: number, y: number) =>
      id === PARAMS.HA_GAIN.id && y === 1
        ? Promise.reject(new Error("timeout"))
        : Promise.resolve(unwrittenRaw(id, _x, y)),
    );
    const result = await applyDeviceState(m44, emptyPlan("URX44"));
    const label = m44.nodes.find((n) => n.id === "in.micline_1_2")!.label;
    expect(result.errors).toEqual([`${label} (unverified mapping jack-axis): timeout`]);
    expect([...result.unreadNodes]).toEqual(["in.micline_1_2"]);
  });

  it("counts applied groups across every section, not just channels", async () => {
    // All-default device (every read returns 0 / none): only the groups that are
    // unconditionally read still increment `applied`. Confirms the count spans
    // sends, bus faders, EQ, duckers, master, monitors, OSC and selectors, not
    // only the channel-strip pass.
    mockVdGetFrom(new Map());
    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);

    expect(result.errors).toEqual([]);
    // Sum of every unconditionally-read group on URX44V. Each constant below
    // names its group so a count change is traceable to a specific readback pass.
    const channels = 8;
    const sends = 8 * 4 + 2 * 2; // 8 channels × (MIX1/2 + FX1/2) + 2 FX channels × MIX1/2
    const fxEffect = 2; // FX1 + FX2 effect type + parameter array
    const fxMainPath = 2; // FX1 + FX2 → STEREO main fader / balance
    const toSt = 2; // MIX1 + MIX2 → STEREO "TO ST" switch onto the connection
    const busFaders = 3; // STEREO + MIX1 + MIX2
    const insertFx = 3 + 4; // STEREO + 2 MIX outputs + 4 mono channels
    const busEqOn = 3; // STEREO + MIX1 + MIX2
    const busEqBands = 3; // STEREO + MIX1 + MIX2
    const busGeq = 3; // Flex12GEQ (V1.5): STEREO, MIX1, MIX2
    const duckers = 4;
    const master = 5; // bus master ON: STEREO + MIX1 + MIX2 + FX1 + FX2
    const monitors = 2;
    const osc = 1;
    const delay = 1; // STREAMING DELAY (bus.stream)
    const sampleRate = 1; // global sample rate (plan.sampleRate)
    const oscAssign = 5;
    const inputSource = 8;
    const selectors = 9;
    const colors = 8 + 6; // CH SETTING color: 8 channels + STEREO/MIX1/MIX2/FX1/FX2/STREAMING
    const names = 8 + 6; // CH SETTING name: same node set as color
    const sdRec = 8 + 1; // microSD Rec: 8 track-pair source slots + Track Count
    // The input stage: every MIC/LINE node and every digital source with a D.Gain address.
    const inputStage = model.nodes.filter((n) => MIC_LINE_JACK_BASE[n.id] !== undefined || D_GAIN_SOURCES[n.id]).length;
    expect(inputStage, "the premise: MIC/LINE 1/2 + 3/4 and 13 sources").toBe(15);
    const expected =
      channels +
      sends +
      fxEffect +
      fxMainPath +
      toSt +
      busFaders +
      insertFx +
      busEqOn +
      busEqBands +
      busGeq +
      duckers +
      master +
      monitors +
      osc +
      delay +
      sampleRate +
      oscAssign +
      inputSource +
      selectors +
      colors +
      names +
      sdRec +
      inputStage;
    expect(result.applied).toBe(expected);
    // Sanity: far more than the channel-only count, proving every group counts.
    expect(result.applied).toBeGreaterThan(channels);
  });

  it("records an unknown ducker key source without clearing the existing wire", async () => {
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    // Seed an existing ducker key wire that readback must preserve.
    target.connections.push({ from: "ch1:out", to: "out.ducker1:in", kind: "key" });

    // DUCKER_SRC (259) reads back a non-none port value that maps to no node: one the control
    // package does not offer as a key source, so its read is refused.
    const UNKNOWN_PORT = 9999;
    mockVdGetFrom(new Map([["259:0:0", UNKNOWN_PORT]]));

    const result = await applyDeviceState(model, target);

    const wire = target.connections.find((c) => c.to === ref("out.ducker1", "in") && c.kind === "key");
    expect(wire).toBeDefined();
    expect(wire!.from).toBe("ch1:out");
    expect(result.errors).toContainEqual(expect.stringContaining("broker-bad-response: 259:0:0"));
    // …and says so in the provenance, not only in `errors`. The wire the operator is
    // looking at is the PLAN's, unconfirmed, which is what "left at plan default"
    // means — and the badge and the report read that set, not the error list.
    expect(result.unreadNodes.has("out.ducker1")).toBe(true);
  });

  it("records an unknown input/routing source port without clearing its wire", async () => {
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    // Existing input-source wire on CH1 and a streaming-source wire to preserve.
    target.connections.push({ from: "in.aux:out", to: "ch1:in", kind: "source" });
    target.connections.push({ from: "bus.mix1:out", to: "bus.stream:in", kind: "source" });

    const UNKNOWN_PORT = 8888;
    mockVdGetFrom(
      new Map([
        ["22:0:0", UNKNOWN_PORT], // INPUT_SOURCE at CH1 slot 0
        ["705:0:0", 0x80000000 | UNKNOWN_PORT], // STREAM_SRC_L tagged, unknown port
      ]),
    );

    const result = await applyDeviceState(model, target);

    expect(target.connections.some((c) => c.to === ref("ch1", "in") && c.kind === "source")).toBe(true);
    expect(target.connections.some((c) => c.to === ref("bus.stream", "in") && c.kind === "source")).toBe(true);
    expect(result.errors.filter((e) => e.includes("unknown source port")).length).toBeGreaterThanOrEqual(2);
    // The wire kept is the plan's own, not the device's, so the destination is
    // unread — otherwise a later converge writes it over the real routing.
    expect(result.unreadNodes.has("bus.stream")).toBe(true);
    // The channel's input source is the same statement about the same kind of wire,
    // and it used to be the one exclusive selector that did not make it: the report
    // said CH1 had been read in full while its source wire was still the plan's.
    expect(result.unreadNodes.has("ch1")).toBe(true);
  });

  // The unit's USB output list carries a mono PAIR ("CH 3/4") beside the single mono
  // channels, and writes it as the two channels' own slots — 2 and 3 — where a single
  // channel is one slot twice. The plan holds that pair as two wires, one from each
  // channel, and reading the L half alone made it CH 3: the next absolute write then sent
  // 2/2 and moved the unit off what the operator had selected on it. What the list does
  // not offer — the pair the wrong way round, two channels of different pairs, one half
  // left clear — the unit still holds when a write gives it, and the plan holds it as
  // wires carrying `lanes`. The scene scope reads them like the full one: a scene keeps the
  // output patches.
  describe("USB output source, read from both halves", () => {
    const pairPlan = (): Plan => {
      const target = emptyPlan("URX44V");
      ensureFixedConnections(model, target);
      target.connections.push({ from: "bus.stereo:out", to: "out.usbmain_a:in", kind: "patch" });
      return target;
    };
    const usbA = (seed: Array<[number, number]>) =>
      new Map(seed.map(([y, v]) => [`${PARAMS.USB_OUT_SRC_A.id}:0:${y}`, v] as [string, number]));
    const sourcesOfA = (plan: Plan) =>
      plan.connections.filter((c) => c.to === ref("out.usbmain_a", "in") && c.kind === "patch").map((c) => c.from);

    it("takes a mono pair as two wires, one from each channel", async () => {
      const target = pairPlan();
      mockVdGetFrom(
        usbA([
          [0, 2],
          [1, 3],
        ]),
      ); // CH 3's slot on L, CH 4's on R — the unit's "CH 3/4"

      const result = await applyDeviceState(model, target);

      expect(sourcesOfA(target), "the pair, and nothing the plan held before").toEqual(["ch3:out", "ch4:out"]);
      expect(result.errors.filter((e) => e.includes("out.usbmain_a"))).toEqual([]);
      expect(result.unreadNodes.has("out.usbmain_a"), "read in full, so no badge").toBe(false);
    });

    it("takes a single mono channel, which is the same slot on both halves — and drops a partner the plan held", async () => {
      const target = pairPlan();
      target.connections = target.connections.filter((c) => c.to !== ref("out.usbmain_a", "in"));
      target.connections.push(
        { from: "ch3:out", to: "out.usbmain_a:in", kind: "patch" },
        { from: "ch4:out", to: "out.usbmain_a:in", kind: "patch" },
      );
      mockVdGetFrom(
        usbA([
          [0, 2],
          [1, 2],
        ]),
      );

      const result = await applyDeviceState(model, target);

      expect(sourcesOfA(target)).toEqual(["ch3:out"]);
      expect(result.unreadNodes.has("out.usbmain_a"), "read in full, so no badge").toBe(false);
    });

    // Every shape the unit's list does not offer, each its own row, read as the wires carrying
    // the halves each feeds: a read of L alone would have taken the half-clear ones for a single
    // channel or a clear, and a read placing only what the list offers left them unread.
    const lanesOfA = (plan: Plan) =>
      plan.connections
        .filter((c) => c.to === ref("out.usbmain_a", "in") && c.kind === "patch")
        .map((c) => [c.from, c.lanes]);
    const laned: Array<[string, Array<[number, number]>, unknown[]]> = [
      [
        "the pair the wrong way round",
        [
          [0, 3],
          [1, 2],
        ],
        [
          ["ch4:out", { L: "M" }],
          ["ch3:out", { R: "M" }],
        ],
      ],
      [
        "two channels of different pairs",
        [
          [0, 1],
          [1, 2],
        ],
        [
          ["ch2:out", { L: "M" }],
          ["ch3:out", { R: "M" }],
        ],
      ],
      ["only L selected", [[0, 2]], [["ch3:out", { L: "M" }]]],
      ["only R selected", [[1, 2]], [["ch3:out", { R: "M" }]]],
      [
        "a channel on L and a bus's R side on R",
        [
          [0, 0],
          [1, 289],
        ],
        [
          ["ch1:out", { L: "M" }],
          ["bus.mix1:out", { R: "R" }],
        ],
      ],
      [
        "a stereo channel swapped",
        [
          [0, 5],
          [1, 4],
        ],
        [["ch_5_6:out", { L: "R", R: "L" }]],
      ],
      [
        "STEREO's L side on both halves",
        [
          [0, 256],
          [1, 256],
        ],
        [["bus.stereo:out", { L: "L", R: "L" }]],
      ],
    ];
    it.each(laned)("takes %s as wires carrying the halves each feeds", async (_, seed, wires) => {
      const target = pairPlan();
      mockVdGetFrom(usbA(seed)); // an unseeded half reads NONE

      const result = await applyDeviceState(model, target);

      expect(lanesOfA(target), "the halves as the unit holds them, and nothing of the plan's wire").toEqual(wires);
      expect(result.errors.filter((e) => e.includes("out.usbmain_a"))).toEqual([]);
      expect(result.unreadNodes.has("out.usbmain_a"), "read in full, so no badge").toBe(false);
    });

    // What the read still cannot place keeps the plan's own wire and the unread badge: a port no
    // node owns, on either half.
    it.each([
      ["L", [[0, 8888]] as Array<[number, number]>],
      [
        "R",
        [
          [0, 2],
          [1, 8888],
        ] as Array<[number, number]>,
      ],
    ])("keeps the plan's wire and reports a port no node owns on %s", async (_, seed) => {
      const target = pairPlan();
      mockVdGetFrom(usbA(seed));

      const result = await applyDeviceState(model, target);

      expect(sourcesOfA(target), "the plan's own wire, not a guess made from the halves").toEqual(["bus.stereo:out"]);
      expect(result.errors.some((e) => e.includes("out.usbmain_a: unknown source port 8888"))).toBe(true);
      // The badge and the report read this set; a converge must not be built on a
      // value we could not read.
      expect(result.unreadNodes.has("out.usbmain_a")).toBe(true);
    });

    // URX22 has one mono pair, CH 1/2; its slots 2 and 3 are the stereo CH 3/4, which is
    // one source whose two slots are L and R.
    it("reads URX22's CH 1/2 as a pair and its slots 2 / 3 as the stereo CH 3/4", async () => {
      const urx22 = getModel("URX22");
      const target = emptyPlan("URX22");
      ensureFixedConnections(urx22, target);
      mockVdGetFrom(
        new Map([
          [`${PARAMS.USB_OUT_SRC_A.id}:0:0`, 0],
          [`${PARAMS.USB_OUT_SRC_A.id}:0:1`, 1],
          [`${PARAMS.USB_OUT_SRC_B.id}:0:0`, 2],
          [`${PARAMS.USB_OUT_SRC_B.id}:0:1`, 3],
        ]),
      );

      const result = await applyDeviceState(urx22, target);

      const sourcesOf = (to: string) =>
        target.connections.filter((c) => c.to === ref(to, "in") && c.kind === "patch").map((c) => c.from);
      expect(sourcesOf("out.usbmain_a")).toEqual(["ch1:out", "ch2:out"]);
      expect(sourcesOf("out.usbmain_b")).toEqual(["ch_3_4:out"]);
      expect(result.unreadNodes.has("out.usbmain_a")).toBe(false);
      expect(result.unreadNodes.has("out.usbmain_b")).toBe(false);
    });

    // The scene device scope leaves the monitor source selects and the microSD record assigns
    // to the unit: it restores the plan's own value for exactly those wires after the read, so
    // a verdict about one is a verdict about routing the session does not sync — and an
    // incomplete read stops a live session. Under that scope the read does not ask for them.
    // An output patch is not one of them: a scene keeps it, and the scope syncs it.
    describe("under the scene scope", () => {
      const sceneScoped = (target: Plan) =>
        applyDeviceState(model, target, undefined, undefined, undefined, false, true);

      it("reads a USB output and reports a port it cannot place, as the full scope does", async () => {
        const target = pairPlan();
        const seed = usbA([
          [0, 3],
          [1, 8888],
        ]);
        mockVdGetFrom(seed);

        const result = await sceneScoped(target);

        expect(result.errors.filter((e) => e.includes("out.usbmain_a"))).toHaveLength(1);
        expect(result.unreadNodes.has("out.usbmain_a")).toBe(true);
        expect(sourcesOfA(target)).toEqual(["bus.stereo:out"]);
        mockVdGetFrom(seed);
        const all = await applyDeviceState(model, pairPlan());
        expect(all.errors.filter((e) => e.includes("out.usbmain_a"))).toEqual(
          result.errors.filter((e) => e.includes("out.usbmain_a")),
        );
      });

      it("takes a USB output's halves held apart, as the full scope does", async () => {
        const target = pairPlan();
        mockVdGetFrom(
          usbA([
            [0, 3],
            [1, 2],
          ]),
        );
        const result = await sceneScoped(target);
        expect(result.unreadNodes.has("out.usbmain_a")).toBe(false);
        expect(target.connections.filter((c) => c.to === ref("out.usbmain_a", "in")).map((c) => c.lanes)).toEqual([
          { L: "M" },
          { R: "M" },
        ]);
      });

      it("takes a USB output the unit holds in a shape the list offers", async () => {
        const target = pairPlan();
        mockVdGetFrom(
          usbA([
            [0, 2],
            [1, 3],
          ]),
        );
        const result = await sceneScoped(target);
        expect(result.unreadNodes.has("out.usbmain_a")).toBe(false);
        expect(sourcesOfA(target)).toEqual(["ch3:out", "ch4:out"]);
      });

      it("does not ask for a monitor source", async () => {
        const target = pairPlan();
        target.connections.push({ from: "bus.stereo:out", to: "bus.mon1:in", kind: "source" });
        const seed = new Map([
          [`${PARAMS.MONITOR_SRC_L.id}:0:0`, 8888],
          [`${PARAMS.MONITOR_SRC_R.id}:0:0`, 8888],
        ]);
        mockVdGetFrom(seed);

        const result = await sceneScoped(target);

        expect(result.errors.filter((e) => e.includes("8888"))).toEqual([]);
        expect(result.unreadNodes.has("bus.mon1"), "not attempted, so not unread").toBe(false);
        // The scope's own restore is main.ts's; here the wire is simply never touched.
        expect(target.connections.filter((c) => c.to === "bus.mon1:in").map((c) => c.from)).toEqual(["bus.stereo:out"]);
        // …and the same read with the scope open does report it, which is what says the
        // difference is the scope rather than the seeding.
        mockVdGetFrom(seed);
        const all = await applyDeviceState(model, pairPlan());
        expect(all.errors.some((e) => e.includes("8888"))).toBe(true);
        expect(all.unreadNodes.has("bus.mon1")).toBe(true);
      });

      it("still reports a failure inside the scope", async () => {
        const target = pairPlan();
        target.connections.push({ from: "in.aux:out", to: "ch1:in", kind: "source" });
        mockVdGetFrom(
          new Map([
            [`${PARAMS.USB_OUT_SRC_A.id}:0:0`, 3],
            [`${PARAMS.USB_OUT_SRC_A.id}:0:1`, 2],
            [`${PARAMS.INPUT_SOURCE.id}:0:0`, 8888], // CH1's source: in scope, and undecodable
          ]),
        );

        const result = await sceneScoped(target);

        // A channel's input source is mixer state, which this scope DOES sync: the read
        // says so, and a live session still refuses to start on it.
        expect(result.errors.some((e) => e.includes("unknown source port 8888"))).toBe(true);
        expect(result.unreadNodes.has("ch1")).toBe(true);
      });

      it("does not ask for a record assign either", async () => {
        const target = pairPlan();
        mockVdGetFrom(new Map([[`${PARAMS.SD_REC_SOURCE.id}:0:0`, 7777]]));

        const result = await sceneScoped(target);

        expect(result.errors.filter((e) => e.includes("record source"))).toEqual([]);
        expect(result.unreadNodes.has("out.sdrec.t1")).toBe(false);
        // …and the same read with the scope open does report it, which is what says the
        // difference is the scope rather than the seeding.
        const all = await applyDeviceState(model, pairPlan());
        expect(all.errors.some((e) => e.includes("unknown record source port 7777"))).toBe(true);
        expect(all.unreadNodes.has("out.sdrec.t1")).toBe(true);
      });
    });
  });

  it("marks a fixed send OFF (params.on=false) but keeps its wire when the device reports OFF", async () => {
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    // The CH1 → MIX1 send is fixed (always wired); the device now reports it off
    // (all reads 0, so SEND_ON decodes false). Readback keeps the wire and flips
    // params.on to false rather than removing the routing.
    const seeded = target.connections.find((c) => c.from === "ch1:out" && c.to === "bus.mix1:in")!;
    seeded.params = { ...seeded.params, on: true };

    mockVdGetFrom(new Map());
    const result = await applyDeviceState(model, target);

    expect(result.errors).toEqual([]);
    const wire = target.connections.find((c) => c.from === "ch1:out" && c.to === "bus.mix1:in");
    expect(wire).toBeDefined();
    expect(wire!.params?.on).toBe(false);
  });

  it("clears a routing-selector wire when the device reports NONE", async () => {
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    // Pre-existing streaming source the device now reports as nothing selected
    // (default none sentinel from the empty table) → readback clears the wire.
    target.connections.push({ from: "bus.mix1:out", to: "bus.stream:in", kind: "source" });

    mockVdGetFrom(new Map());
    const result = await applyDeviceState(model, target);

    expect(result.errors).toEqual([]);
    expect(target.connections.some((c) => c.to === ref("bus.stream", "in") && c.kind === "source")).toBe(false);
  });
});

// Every selector that stores an L half and an R half apart — the analog output patches, the
// MONITOR and STREAMING sources, the USB outputs and each microSD Rec track — holds whatever a
// write over the control link gives each half. A read takes both halves and holds anything other
// than one source's L and R in order as wires carrying `lanes`, the halves each feeds; no write
// sends such a receiver anything back.
describe("applyDeviceState and an output's halves held apart", () => {
  const TAGGED = (port: number): number => (0x80000000 | port) >>> 0;
  const fresh = (): Plan => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    return plan;
  };
  const into = (plan: Plan, to: string) =>
    plan.connections.filter((c) => c.to === ref(to, "in")).map((c) => (c.lanes ? [c.from, c.lanes] : [c.from]));
  const at = (paramId: number, y: number): string => `${paramId}:0:${y}`;

  it("holds a STEREO swap at MAIN OUT as one wire feeding each half from the other side", async () => {
    const target = fresh();
    mockVdGetFrom(
      new Map([
        [at(PARAMS.OUT_PATCH_MAIN.id, 0), 257],
        [at(PARAMS.OUT_PATCH_MAIN.id, 1), 256],
      ]),
    );
    const result = await applyDeviceState(model, target);
    expect(into(target, "out.main")).toEqual([["bus.stereo:out", { L: "R", R: "L" }]]);
    expect(result.unreadNodes.has("out.main")).toBe(false);
    expect(result.errors).toEqual([]);
  });

  it("holds STEREO in order at MAIN OUT as the ordinary wire, with no lanes", async () => {
    const target = fresh();
    mockVdGetFrom(
      new Map([
        [at(PARAMS.OUT_PATCH_MAIN.id, 0), 256],
        [at(PARAMS.OUT_PATCH_MAIN.id, 1), 257],
      ]),
    );
    await applyDeviceState(model, target);
    expect(into(target, "out.main")).toEqual([["bus.stereo:out"]]);
  });

  // MAIN OUT's list offers no channel, and the unit holds one written over the link. A read takes
  // what decodes there as it always has for a source on both halves — the control above —
  // STREAMING alone refusing a source outside its list.
  it("holds a channel on MAIN's L and MIX 1's R side on its R as two wires", async () => {
    const target = fresh();
    mockVdGetFrom(
      new Map([
        [at(PARAMS.OUT_PATCH_MAIN.id, 0), 0],
        [at(PARAMS.OUT_PATCH_MAIN.id, 1), 289],
      ]),
    );
    const result = await applyDeviceState(model, target);
    expect(into(target, "out.main")).toEqual([
      ["ch1:out", { L: "M" }],
      ["bus.mix1:out", { R: "R" }],
    ]);
    expect(result.unreadNodes.has("out.main")).toBe(false);
  });

  it("holds MONITOR 1's source swapped, and a MONITOR with one half clear", async () => {
    const target = fresh();
    mockVdGetFrom(
      new Map([
        [at(PARAMS.MONITOR_SRC_L.id, 0), 289],
        [at(PARAMS.MONITOR_SRC_R.id, 0), 288],
        [at(PARAMS.MONITOR_SRC_L.id, 1), 290],
      ]),
    );
    const result = await applyDeviceState(model, target);
    expect(into(target, "bus.mon1")).toEqual([["bus.mix1:out", { L: "R", R: "L" }]]);
    expect(into(target, "bus.mon2")).toEqual([["bus.mix2:out", { L: "L" }]]);
    expect(result.unreadNodes.has("bus.mon1")).toBe(false);
    expect(result.unreadNodes.has("bus.mon2")).toBe(false);
  });

  it("holds STREAMING swapped, which names nothing outside its list", async () => {
    const target = fresh();
    mockVdGetFrom(
      new Map([
        [at(PARAMS.STREAM_SRC_L.id, 0), TAGGED(257)],
        [at(PARAMS.STREAM_SRC_R.id, 0), TAGGED(256)],
      ]),
    );
    const result = await applyDeviceState(model, target);
    expect(into(target, "bus.stream")).toEqual([["bus.stereo:out", { L: "R", R: "L" }]]);
    expect(result.sourceUnread).toBeUndefined();
    expect(result.unsourced).toBeUndefined();
  });

  it("does not take a channel's slot on one half of STREAMING: the plan's wire stays, unread", async () => {
    const target = fresh();
    mockVdGetFrom(
      new Map([
        [at(PARAMS.STREAM_SRC_L.id, 0), TAGGED(256)],
        [at(PARAMS.STREAM_SRC_R.id, 0), TAGGED(0)],
      ]),
    );
    const result = await applyDeviceState(model, target);
    expect(into(target, "bus.stream")).toEqual([["bus.stereo:out"]]);
    expect(result.errors).toEqual(["bus.stream: source port 0 names ch1, which is not in its source list"]);
    expect(result.sourceUnread).toEqual(["bus.stream"]);
  });

  // The recorder stores a source per TRACK. Each pair's two tracks are read, one by one.
  describe("the microSD Rec tracks", () => {
    const tracks = (seed: Array<[number, number]>) =>
      new Map(seed.map(([y, v]) => [at(PARAMS.SD_REC_SOURCE.id, y), v] as [string, number]));

    it("reads every track, both of each pair", async () => {
      mockVdGetFrom(new Map());
      await applyDeviceState(model, fresh());
      const read = vi
        .mocked(vdGet)
        .mock.calls.filter(([id]) => id === PARAMS.SD_REC_SOURCE.id)
        .map(([, , y]) => y)
        .sort((a, b) => a - b);
      expect(read).toEqual(Array.from({ length: 16 }, (_, y) => y));
    });

    it("holds a pair on STEREO's L and MIX 1's R side as two wires", async () => {
      const target = fresh();
      mockVdGetFrom(
        tracks([
          [0, 256],
          [1, 289],
        ]),
      );
      const result = await applyDeviceState(model, target);
      expect(into(target, "out.sdrec.t1")).toEqual([
        ["bus.stereo:out", { L: "L" }],
        ["bus.mix1:out", { R: "R" }],
      ]);
      expect(result.unreadNodes.has("out.sdrec.t1")).toBe(false);
    });

    // A mono channel is itself on a track, as anywhere: the pair the wrong way round is a lane from
    // each channel, never an L or an R of the pair's first channel.
    it("reads a MONO IN pair the wrong way round as a lane from each channel, and the pair in order as its one wire", async () => {
      const target = fresh();
      mockVdGetFrom(
        tracks([
          [0, 1],
          [1, 0],
          [2, 2],
          [3, 3],
        ]),
      );
      await applyDeviceState(model, target);
      expect(into(target, "out.sdrec.t1")).toEqual([
        ["ch2:out", { L: "M" }],
        ["ch1:out", { R: "M" }],
      ]);
      expect(target.connections.find((c) => c.from === "ch2:out" && c.to === "out.sdrec.t1:in")?.kind).toBe("record");
      // The control: the pair in order is the ordinary wire from its first channel.
      expect(into(target, "out.sdrec.t2")).toEqual([["ch3:out"]]);
    });

    it("holds one mono channel on both tracks as a lane, which the pair's plain wire is not", async () => {
      const target = fresh();
      mockVdGetFrom(
        tracks([
          [0, 0],
          [1, 0],
        ]),
      );
      await applyDeviceState(model, target);
      expect(into(target, "out.sdrec.t1")).toEqual([["ch1:out", { L: "M", R: "M" }]]);
    });

    it("holds a pair's second channel beside a bus's side as two lanes", async () => {
      const target = fresh();
      mockVdGetFrom(
        tracks([
          [0, 1],
          [1, 289],
        ]),
      );
      const result = await applyDeviceState(model, target);
      expect(into(target, "out.sdrec.t1")).toEqual([
        ["ch2:out", { L: "M" }],
        ["bus.mix1:out", { R: "R" }],
      ]);
      expect(result.unreadNodes.has("out.sdrec.t1")).toBe(false);
    });

    it("holds one track of a pair clear", async () => {
      const target = fresh();
      mockVdGetFrom(tracks([[3, 291]]));
      await applyDeviceState(model, target);
      expect(into(target, "out.sdrec.t2")).toEqual([["bus.mix2:out", { R: "R" }]]);
    });

    it("keeps the plan's wire and reports a port no node owns on a pair's second track", async () => {
      const target = fresh();
      target.connections.push({ from: "bus.stereo:out", to: "out.sdrec.t1:in", kind: "record" });
      mockVdGetFrom(
        tracks([
          [0, 256],
          [1, 7777],
        ]),
      );
      const result = await applyDeviceState(model, target);
      expect(into(target, "out.sdrec.t1")).toEqual([["bus.stereo:out"]]);
      expect(result.errors.some((e) => e.includes("out.sdrec.t1: unknown record source port 7777"))).toBe(true);
      expect(result.unreadNodes.has("out.sdrec.t1")).toBe(true);
    });
  });

  // Every kind of receiver reads its halves as the lanes they name, and the plan the read leaves
  // writes none of those halves back: the unit keeps what it holds there.
  it("reads the halves of every kind of receiver as lanes, which no write sends back", async () => {
    const unit = new Map([
      [at(PARAMS.OUT_PATCH_MAIN.id, 0), 257],
      [at(PARAMS.OUT_PATCH_MAIN.id, 1), 256],
      [at(PARAMS.OUT_PATCH_LINE.id, 1), 336],
      [at(PARAMS.USB_OUT_SRC_A.id, 0), 1],
      [at(PARAMS.USB_OUT_SRC_A.id, 1), 2],
      [at(PARAMS.USB_OUT_SRC_B.id, 0), 5],
      [at(PARAMS.USB_OUT_SRC_B.id, 1), 5],
      [at(PARAMS.MONITOR_SRC_L.id, 1), 291],
      [at(PARAMS.STREAM_SRC_L.id, 0), TAGGED(288)],
      [at(PARAMS.STREAM_SRC_R.id, 0), TAGGED(288)],
      [at(PARAMS.SD_REC_SOURCE.id, 0), 3],
      [at(PARAMS.SD_REC_SOURCE.id, 1), 256],
    ]);
    mockVdGetFrom(unit);
    const target = fresh();
    const result = await applyDeviceState(model, target);
    expect(result.errors).toEqual([]);
    expect(into(target, "out.main")).toEqual([["bus.stereo:out", { L: "R", R: "L" }]]);
    expect(into(target, "out.line")).toEqual([["bus.mon1:out", { R: "L" }]]);
    expect(into(target, "out.usbmain_a")).toEqual([
      ["ch2:out", { L: "M" }],
      ["ch3:out", { R: "M" }],
    ]);
    expect(into(target, "out.usbmain_b")).toEqual([["ch_5_6:out", { L: "R", R: "R" }]]);
    expect(into(target, "bus.mon2")).toEqual([["bus.mix2:out", { L: "R" }]]);
    expect(into(target, "bus.stream")).toEqual([["bus.mix1:out", { L: "L", R: "L" }]]);
    expect(into(target, "out.sdrec.t1")).toEqual([
      ["ch4:out", { L: "M" }],
      ["bus.stereo:out", { R: "L" }],
    ]);
    const halves = [...unit.keys(), at(PARAMS.OUT_PATCH_LINE.id, 0), at(PARAMS.MONITOR_SRC_R.id, 1)];
    const sent = new Set(planToCommands(model, target).map((c) => `${c.paramId}:${c.x}:${c.y}`));
    expect(halves.filter((a) => sent.has(a))).toEqual([]);
  });
});

// STREAMING's source list on the unit is STEREO / MIX 1 / MIX 2 and nothing else. NONE there is
// taken as the unit holds it — the read's own view has no wire — and named in `unsourced`, for
// the caller to give the plan what that list offers; a decoded source outside the list is not
// taken at all. MONITOR's list offers None and more, so neither applies to it.
describe("applyDeviceState and STREAMING's source list", () => {
  const TAGGED = (port: number): number => (0x80000000 | port) >>> 0;
  const streamSources = (plan: Plan): string[] =>
    plan.connections.filter((c) => c.to === ref("bus.stream", "in")).map((c) => c.from);
  const fresh = (): Plan => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    return plan;
  };

  it("reflects NONE as no wire, and names STREAMING — and only STREAMING — as unsourced", async () => {
    const target = fresh();
    mockVdGetFrom(new Map());
    const result = await applyDeviceState(model, target);
    expect(result.errors).toEqual([]);
    expect(streamSources(target)).toEqual([]);
    expect(result.unsourced).toEqual(["bus.stream"]);
    expect(result.sourceUnread).toBeUndefined();
    expect(result.unreadNodes.has("bus.stream")).toBe(false);
    // The control: MONITOR 1 read NONE as well, cleared the same way and not named.
    expect(target.connections.some((c) => c.to === ref("bus.mon1", "in"))).toBe(false);
  });

  it("names nothing when STREAMING holds a source its list offers", async () => {
    const target = fresh();
    mockVdGetFrom(
      new Map([
        ["705:0:0", TAGGED(290)],
        ["706:0:0", TAGGED(291)],
      ]),
    );
    const result = await applyDeviceState(model, target);
    expect(result.errors).toEqual([]);
    expect(streamSources(target)).toEqual(["bus.mix2:out"]);
    expect(result.unsourced).toBeUndefined();
    expect(result.sourceUnread).toBeUndefined();
  });

  it("does not take a channel's slot at STREAMING: the plan's wire stays, unread", async () => {
    const target = fresh();
    mockVdGetFrom(
      new Map([
        ["705:0:0", 0],
        ["706:0:0", 0],
        // The control: the same slot at MONITOR 1 is taken, as every other selector takes
        // what it decodes.
        [`${PARAMS.MONITOR_SRC_L.id}:0:0`, 0],
        [`${PARAMS.MONITOR_SRC_R.id}:0:0`, 0],
      ]),
    );
    const result = await applyDeviceState(model, target);
    expect(streamSources(target)).toEqual(["bus.stereo:out"]);
    expect(result.errors).toEqual(["bus.stream: source port 0 names ch1, which is not in its source list"]);
    expect(result.unreadNodes.has("bus.stream")).toBe(true);
    expect(result.sourceUnread).toEqual(["bus.stream"]);
    expect(result.unsourced).toBeUndefined();
    expect(target.connections.filter((c) => c.to === ref("bus.mon1", "in")).map((c) => c.from)).toEqual(["ch1:out"]);
  });

  // `unreadNodes` names the node, which carries STREAMING's DELAY as well; `sourceUnread` is what
  // says the source itself went unread, and only for a receiver the unit never leaves without one.
  it("names STREAMING in sourceUnread when its source read fails, and not when only its DELAY or MONITOR's source does", async () => {
    const failing = (id: number) => {
      const table = deviceTableFor(fresh());
      vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
        if (paramId === id) return Promise.reject(new Error("read timeout"));
        const hit = table.get(`${paramId}:${x}:${y}`);
        return Promise.resolve(hit ?? unwrittenRaw(paramId, x, y));
      });
    };
    failing(PARAMS.STREAM_SRC_R.id);
    let target = fresh();
    let result = await applyDeviceState(model, target);
    expect(result.sourceUnread).toEqual(["bus.stream"]);
    expect(result.unreadNodes.has("bus.stream")).toBe(true);
    expect(streamSources(target)).toEqual(["bus.stereo:out"]);

    failing(PARAMS.STREAM_DELAY_TIME.id);
    target = fresh();
    result = await applyDeviceState(model, target);
    expect(result.unreadNodes.has("bus.stream"), "the premise: the node is unread").toBe(true);
    expect(result.sourceUnread).toBeUndefined();

    failing(PARAMS.MONITOR_SRC_R.id);
    target = fresh();
    result = await applyDeviceState(model, target);
    expect(result.unreadNodes.has("bus.mon1"), "the premise: MONITOR's source read failed").toBe(true);
    expect(result.sourceUnread).toBeUndefined();
  });
});

// The unit acks a write before the value is readable (a GET answers the pre-write
// value until that write's own notify arrives).
// Live sync's sideEffect refetch reads a node it has just written, so it hands the
// read what it wrote — and the read answers those addresses with WHAT THE UNIT
// ANNOUNCED about them, never with what was sent.
describe("applyDeviceState and the other effects a node has held", () => {
  // The stored map is one namespace per family, so a node that has held several effects
  // keeps each one's values. A read answers for ONE of them, and the reader used to build a
  // fresh map from that answer alone — which deleted the rest. With live sync up, a 1-knob
  // write is enough to trigger a scoped read, and the loss shows only much later, when the
  // operator selects the old effect and finds it at the factory.
  it("keeps a family the read is not about, and takes the unit's values for the one it is", async () => {
    const source = emptyPlan("URX44V");
    ensureFixedConnections(model, source);
    source.nodeParams["bus.stereo"] = {
      insertFx: 1792,
      insertFxOn: true,
      insertFxParams: { "mbc:14": 97, "mbc:15": 3 },
    };
    mockVdGetFrom(deviceTableFor(source));

    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    // What the node holds now, plus what an earlier guitar amp left behind.
    target.nodeParams["bus.stereo"] = {
      insertFx: 1792,
      insertFxOn: true,
      insertFxParams: { "guitar-clean:7": 42, "mbc:14": 120 },
    };
    const result = await applyDeviceState(model, target);
    expect(result.errors).toEqual([]);

    const params = target.nodeParams["bus.stereo"].insertFxParams!;
    expect(params["guitar-clean:7"], "the amp the node is not holding").toBe(42);
    // The unit's answer for the family that WAS read, and not underneath the plan's older
    // copy of it: a qualified key wins over a bare one when the value is read.
    expect(params["mbc:14"]).toBeUndefined();
    expect(params["14"]).toBe(97);
    expect(params["15"]).toBe(3);
  });
});

describe("applyDeviceState write overlay", () => {
  // A plan whose ch1 EQ 1-knob is on: writing it makes the unit recompute the four
  // band gains, which is what the refetch is for.
  function oneKnobPlan(): Plan {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, eqOneKnob: { on: true, type: 0, level: 50 } };
    return plan;
  }
  function cmdFor(plan: Plan, name: string): { paramId: number; x: number; y: number; vdValue: number } {
    const cmd = planToCommands(model, plan).find((c) => c.name === name && c.node === "ch1");
    if (!cmd) throw new Error(`expected a ch1 ${name} command`);
    return cmd;
  }
  const oneKnobCommand = (plan: Plan): { paramId: number; x: number; y: number; vdValue: number } =>
    cmdFor(plan, "EQ_ONE_KNOB_ON");
  // The device still answering the value the write replaced: the staleness window.
  function staleTable(plan: Plan, cmd: { paramId: number; x: number; y: number }): Map<string, number> {
    const table = deviceTableFor(plan);
    table.set(`${cmd.paramId}:${cmd.x}:${cmd.y}`, 0);
    return table;
  }
  const keyOf = (cmd: { paramId: number; x: number; y: number }): number => addrKey(cmd.paramId, cmd.x, cmd.y);
  const wasRead = (cmd: { paramId: number; x: number; y: number }): boolean =>
    vi.mocked(vdGet).mock.calls.some(([id, x, y]) => id === cmd.paramId && x === cmd.x && y === cmd.y);

  /** A write the unit has ANNOUNCED, which is what makes answering a read from it
   *  legitimate at all. Nothing is left in scope to wait for, so these cases exercise
   *  the overlay alone; the wait has its own block below. */
  function announced(cmd: { paramId: number; x: number; y: number }, value: number): PendingWrites {
    const at = writeSettle.mark();
    writeSettle.note({ paramId: cmd.paramId, x: cmd.x, y: cmd.y, value });
    return { written: new Map([[keyOf(cmd), at]]), mustSettle: new Set(), mustAnnounce: new Set() };
  }

  // FAKE TIMERS FOR THE WHOLE BLOCK, and not for convenience: most of these cases
  // assert that no wait was taken, and on real timers a settle that spent 300 ms would
  // pass them all unnoticed. Here a wait nothing advances never ends, so the case times
  // out instead of quietly measuring a slower app.
  let armedSource: (() => void) | null = null;
  let reported: number[][] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    reported = [];
    armedSource = writeSettle.arm((addrs) => reported.push([...addrs]));
  });
  afterEach(() => {
    armedSource?.();
    armedSource = null;
    vi.useRealTimers();
  });

  it("answers an address the unit announced from the announcement, not from the device", async () => {
    const source = oneKnobPlan();
    const cmd = oneKnobCommand(source);
    mockVdGetFrom(staleTable(source, cmd));

    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target, undefined, undefined, announced(cmd, 1));

    expect(target.nodeParams.ch1.eqOneKnob?.on).toBe(true);
    // Not merely decoded to the same answer — the unit was never asked.
    expect(wasRead(cmd)).toBe(false);
  });

  // The overlay answers the announced addresses and nothing else: the rest is the source's own,
  // a mixer channel's name included, which the unit's source reads through the control package.
  it("reads a channel's name through the control package behind an announcement", async () => {
    const source = oneKnobPlan();
    const cmd = oneKnobCommand(source);
    mockVdGetFrom(staleTable(source, cmd));
    vi.mocked(vdGetStr).mockResolvedValue("Vox");
    const before = vi.mocked(deviceReadHeldName).mock.calls.length;

    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target, undefined, new Set(["ch1"]), announced(cmd, 1));

    expect(target.nodeNames.ch1).toBe("Vox");
    expect(vi.mocked(deviceReadHeldName).mock.calls.length - before).toBe(1);
    expect(wasRead(cmd)).toBe(false);
  });

  it("answers what the unit announced even when that is not what was sent", async () => {
    // The coerced write — a grid snap, a range clamp, a value the unit adjusts on the
    // way in. It needs no case of its own in the app: the notify carries the unit's
    // value and the unit's value is the answer. Here the flush sent ON and the unit
    // announced OFF, and what lands in the plan is OFF, with no read taken.
    const source = oneKnobPlan();
    const cmd = oneKnobCommand(source);
    mockVdGetFrom(deviceTableFor(source));

    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target, undefined, undefined, announced(cmd, 0));

    expect(target.nodeParams.ch1.eqOneKnob?.on).toBe(false);
    expect(wasRead(cmd)).toBe(false);
  });

  it("still reads every address the announcement does not name", async () => {
    const source = oneKnobPlan();
    source.nodeParams.ch1 = { ...source.nodeParams.ch1, hpf: true, hpfFreq: 118 };
    const cmd = oneKnobCommand(source);
    mockVdGetFrom(staleTable(source, cmd));

    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target, undefined, undefined, announced(cmd, 1));

    // One address is overlaid; the rest of the node is device truth as before.
    expect(target.nodeParams.ch1.hpfFreq).toBe(118);
  });

  it("reads a write the unit never announced rather than answering it from the write", async () => {
    // Nothing has established that the unit took this one. An acked write it silently
    // discarded looks exactly like it, and answering it from the send would record our
    // value as device truth: plan and snapshot then agree, no later flush finds a diff,
    // and only a reconcile heals it. Reading it is the blind read, for that address
    // alone.
    const source = oneKnobPlan();
    const cmd = oneKnobCommand(source);
    mockVdGetFrom(staleTable(source, cmd));

    const target = emptyPlan("URX44V");
    const silent: PendingWrites = {
      written: new Map([[keyOf(cmd), writeSettle.mark()]]),
      mustSettle: new Set(),
      mustAnnounce: new Set(),
    };
    await applyDeviceState(model, target, undefined, undefined, silent);

    expect(wasRead(cmd)).toBe(true);
    expect(target.nodeParams.ch1.eqOneKnob?.on).toBe(false);
  });

  // Two writes to ONE address inside a refetch's window, which is what a drag produces:
  // the flush goes out more often than an announcement comes back, so both take the same
  // mark. ONE notify arrives and it carries the FIRST write's value — the unit announced
  // that one on its own and acked-then-discarded the second, so the second really is lost.
  // The only thing that separates this from the ordinary overlap, where the notify carries
  // the LAST value and stands for both, is the value; a settle handed no values has to
  // guess, and guesses that both are answered.
  it("reports a write the refetch's own settle can only tell is lost by its value", async () => {
    const source = oneKnobPlan();
    const cmd = oneKnobCommand(source);
    mockVdGetFrom(staleTable(source, cmd));

    const at = writeSettle.mark();
    const target = emptyPlan("URX44V");
    const pending: PendingWrites = {
      written: new Map([[keyOf(cmd), at]]),
      // What the LATER write sent. The notify below carries the earlier value.
      expected: new Map([[keyOf(cmd), 0]]),
      mustSettle: new Set(),
      mustAnnounce: new Set([keyOf(cmd)]),
    };
    writeSettle.note({ paramId: cmd.paramId, x: cmd.x, y: cmd.y, value: 1 });
    await applyDeviceState(model, target, undefined, undefined, pending);
    await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS * 3);

    expect(reported).toEqual([[keyOf(cmd)]]);
  });

  // The other half, and the one that keeps the case above from being satisfied by a settle
  // that simply reports everything: the same overlap answered by the LATER value is the
  // ordinary drag, and it must arm nothing.
  it("says nothing when the announcement carries the value the write sent", async () => {
    const source = oneKnobPlan();
    const cmd = oneKnobCommand(source);
    mockVdGetFrom(staleTable(source, cmd));

    const at = writeSettle.mark();
    const target = emptyPlan("URX44V");
    writeSettle.note({ paramId: cmd.paramId, x: cmd.x, y: cmd.y, value: 1 });
    await applyDeviceState(model, target, undefined, undefined, {
      written: new Map([[keyOf(cmd), at]]),
      expected: new Map([[keyOf(cmd), 1]]),
      mustSettle: new Set(),
      mustAnnounce: new Set([keyOf(cmd)]),
    });
    await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS * 3);

    expect(reported).toEqual([]);
  });

  // The recorder's count arrives from the unit, and the unit may still be on a rate the
  // plan has already left — a rate write that was declined after its confirm, or one that
  // failed. Stored as reported, the plan then holds 16 tracks at 96 kHz: a count its own
  // ceiling forbids, and one the Inspector's menu does not contain, so the control has no
  // selected entry at all.
  // Spelled out rather than imported from PARAMS, the way this file already pins the port
  // refs: the addresses are what the test is about.
  const SD_REC_TRACK_COUNT_ID = 839;
  const SAMPLE_RATE_ID = 766;

  // The RATE the unit reports is what decides, since the read applies it to the plan first.
  const recorderTable = (rate: number): Map<string, number> => {
    const source = oneKnobPlan();
    const table = staleTable(source, oneKnobCommand(source));
    // 8 stereo pairs = the full 16 tracks.
    table.set(`${SD_REC_TRACK_COUNT_ID}:0:0`, 8);
    table.set(`${SAMPLE_RATE_ID}:0:0`, rate);
    return table;
  };

  // A read reports what the unit said. Clamping it to the plan's rate would turn a device
  // reading into a different number and count it as applied — with the rate read failing
  // and this one succeeding, a unit holding 16 would be written into the plan as 2 and the
  // plan would claim a value the device never gave.
  it("stores the count the unit reported, not one derived from the plan's rate", async () => {
    const table = recorderTable(96_000);
    // The rate read REJECTS. Deleting its row instead is not the same thing: the mock
    // answers a missing address 0, the plan then takes 0 as its rate, and a clamp against
    // trackCountCeiling(0) — which is 16 — is a no-op that lets the old behaviour pass.
    const answers = vi.mocked(vdGet).getMockImplementation();
    mockVdGetFrom(table);
    const withRateRead = vi.mocked(vdGet).getMockImplementation()!;
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) =>
      paramId === SAMPLE_RATE_ID ? Promise.reject(new Error("read timeout")) : withRateRead(paramId, x, y),
    );
    const target = emptyPlan("URX44V");
    target.sampleRate = 192_000;
    await applyDeviceState(model, target);
    // Both halves: the plan kept ITS rate, and the count is the unit's own answer. Clamped
    // to 192 kHz the count would read 2 — a value the device never gave.
    expect(target.sampleRate).toBe(192_000);
    expect(target.nodeParams["out.sdrec"]?.sdRecTrackCount).toBe(16);
    if (answers) vi.mocked(vdGet).mockImplementation(answers);
  });

  it("stores the count as reported when the rate can carry it", async () => {
    mockVdGetFrom(recorderTable(48_000));
    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target);
    expect(target.nodeParams["out.sdrec"]?.sdRecTrackCount).toBe(16);
  });

  // The rate is read through the control package: one outside the unit's set is a reading it refuses, so the read
  // of it fails — named for the rate — and the plan keeps its own; one inside it is taken.
  it.each([0, 47_999, 32_000])(
    "fails the rate read on a rate outside the unit's set (%i), keeping the plan's",
    async (rate) => {
      mockVdGetFrom(recorderTable(rate));
      const target = emptyPlan("URX44V");
      target.sampleRate = 96_000;
      const result = await applyDeviceState(model, target);
      expect(target.sampleRate).toBe(96_000);
      expect(result.errors).toContain(`sample rate: broker-bad-response: ${SAMPLE_RATE_ID}:0:0`);
      expect(vi.mocked(deviceRead).mock.calls.some(([setting]) => setting.id === "device.sample-rate")).toBe(true);
    },
  );

  it("takes a rate inside the unit's set from the package's read", async () => {
    mockVdGetFrom(recorderTable(88_200));
    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);
    expect(target.sampleRate).toBe(88_200);
    expect(result.errors.filter((e) => e.startsWith("sample rate"))).toEqual([]);
  });

  it("answers the announced write and reads the one beside it that nothing announced", async () => {
    // Both halves in one flush, which is the shape live sync actually produces: the
    // 1-knob write is what made it refetch, and an HPF frequency moved in the same
    // window rides along in `written`. One statement each — announced is answered from
    // the announcement, silent is asked for — and the pair is the point: handing over
    // only the announced subset would answer the second address on nothing at all.
    const source = oneKnobPlan();
    source.nodeParams.ch1 = { ...source.nodeParams.ch1, hpf: true, hpfFreq: 118 };
    const knob = oneKnobCommand(source);
    mockVdGetFrom(staleTable(source, knob));
    // A different HPF frequency, so "read off the device" and "answered from the
    // announcement" cannot produce the same number.
    const moved = oneKnobPlan();
    moved.nodeParams.ch1 = { ...moved.nodeParams.ch1, hpf: true, hpfFreq: 40 };
    const hpf = cmdFor(moved, "HPF_FREQ");

    const at = writeSettle.mark();
    writeSettle.note({ paramId: knob.paramId, x: knob.x, y: knob.y, value: 1 });
    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target, undefined, undefined, {
      written: new Map([
        [keyOf(knob), at],
        [keyOf(hpf), at],
      ]),
      mustSettle: new Set(),
      mustAnnounce: new Set(),
    });

    expect(wasRead(knob)).toBe(false);
    expect(target.nodeParams.ch1.eqOneKnob?.on).toBe(true);
    expect(wasRead(hpf)).toBe(true);
    expect(target.nodeParams.ch1.hpfFreq).toBe(118);
  });

  it("ignores an announcement that predates the address's own write", async () => {
    // The unit spoke about this address BEFORE the flush reached it — the operator
    // moving the control on the board while the loop worked through the commands ahead
    // of it. That notify is not the answer to our write, so the address is read.
    const source = oneKnobPlan();
    const cmd = oneKnobCommand(source);
    mockVdGetFrom(staleTable(source, cmd));

    writeSettle.note({ paramId: cmd.paramId, x: cmd.x, y: cmd.y, value: 1 });
    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target, undefined, undefined, {
      written: new Map([[keyOf(cmd), writeSettle.mark()]]),
      mustSettle: new Set(),
      mustAnnounce: new Set(),
    });

    expect(wasRead(cmd)).toBe(true);
    expect(target.nodeParams.ch1.eqOneKnob?.on).toBe(false);
  });

  it("is inert with an empty map — the address comes off the device", async () => {
    const source = oneKnobPlan();
    const cmd = oneKnobCommand(source);
    mockVdGetFrom(staleTable(source, cmd));

    const target = emptyPlan("URX44V");
    const inert: PendingWrites = { written: new Map(), mustSettle: new Set(), mustAnnounce: new Set() };
    await applyDeviceState(model, target, undefined, undefined, inert);

    expect(target.nodeParams.ch1.eqOneKnob?.on).toBe(false);
    expect(wasRead(cmd)).toBe(true);
  });

  // A layout head is read off the unit even where it was announced. The read checks the head
  // against the unit a second time behind the values it lays out, and an answer taken from
  // the announcement makes that check a constant: a selector switched on the panel while the
  // engine was being read would file the other effect's raws under the announced family.
  it.each([
    [
      "a refetch",
      (plan: Plan, pending: PendingWrites) =>
        applyDeviceState(model, plan, undefined, new Set(["bus.stereo"]), pending),
    ],
    ["the silent park", (plan: Plan, pending: PendingWrites) => applySilentState(model, plan, undefined, pending)],
  ])("reads an announced layout head off the unit, through %s", async (_name, read) => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.stereo"] = {
      ...plan.nodeParams["bus.stereo"],
      insertFx: 1792,
      insertFxOn: true,
      insertFxParams: { "mbc:14": 97 },
    };
    const ifx = insertFxControl(model, "bus.stereo")!;
    const selector = { paramId: ifx.param, x: 0, y: ifx.instances[0] };
    const table = deviceTableFor(plan);
    // The panel: the compander chosen once the engine read has begun, refilling the engine
    // the multi-band compressor shares with it.
    let switched = false;
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      if (paramId === 693 && !switched) {
        switched = true;
        moveHead(table, `${selector.paramId}:0:${selector.y}`, 1793);
      }
      const hit = table.get(`${paramId}:${x}:${y}`);
      return Promise.resolve(hit ?? unwrittenRaw(paramId, x, y));
    });

    const r = await read(plan, announced(selector, 1792));

    expect(switched, "the premise: the panel moved during the read").toBe(true);
    expect(r.errors).toEqual([]);
    expect(plan.nodeParams["bus.stereo"]?.insertFx, "the selector the unit holds").toBe(1793);
    expect(plan.nodeParams["bus.stereo"]?.insertFxParams?.["mbc:14"], "the multi-band compressor's own value").toBe(97);
  });

  // The wait is taken here rather than by the caller: readIntoPlan clones the plan at
  // the call, so a wait taken outside is a window in which an operator edit lands in
  // neither that clone nor the witness that protects an edit made during the read —
  // and the merge would revert it. Inside, both cover it.
  describe("the settle it waits out first", () => {
    function waitingFor(cmd: { paramId: number; x: number; y: number }): PendingWrites {
      return {
        written: new Map([[keyOf(cmd), writeSettle.mark()]]),
        mustSettle: new Set([keyOf(cmd)]),
        mustAnnounce: new Set(),
      };
    }

    it("does not read until the write's own notify arrives", async () => {
      const plan = oneKnobPlan();
      const cmd = oneKnobCommand(plan);
      mockVdGetFrom(deviceTableFor(plan));
      const pending = waitingFor(cmd);

      const read = applyDeviceState(model, emptyPlan("URX44V"), undefined, undefined, pending);
      await vi.advanceTimersByTimeAsync(40);
      expect(vi.mocked(vdGet)).not.toHaveBeenCalled();
      writeSettle.note({ paramId: cmd.paramId, x: cmd.x, y: cmd.y, value: 1 });
      await read;
      expect(vi.mocked(vdGet)).toHaveBeenCalled();
    });

    it("reads anyway once the bounded window expires, since a no-op write never notifies", async () => {
      const plan = oneKnobPlan();
      const cmd = oneKnobCommand(plan);
      mockVdGetFrom(deviceTableFor(plan));
      const pending = waitingFor(cmd);

      const read = applyDeviceState(model, emptyPlan("URX44V"), undefined, undefined, pending);
      await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS - 1);
      expect(vi.mocked(vdGet)).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await read;
      expect(vi.mocked(vdGet)).toHaveBeenCalled();
    });

    it("reads an address the window expired on rather than answering it from the write", async () => {
      const source = oneKnobPlan();
      const cmd = oneKnobCommand(source);
      mockVdGetFrom(staleTable(source, cmd));

      const target = emptyPlan("URX44V");
      const read = applyDeviceState(model, target, undefined, undefined, waitingFor(cmd));
      await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS);
      await read;

      expect(wasRead(cmd)).toBe(true);
      expect(target.nodeParams.ch1.eqOneKnob?.on).toBe(false);
    });

    it("takes no wait for an address outside the read's scope", async () => {
      // The collateral write. It is judged — announced, so it is answered — but the
      // read is not held open for it: doing so would cost the drag that produced it a
      // whole window per flush. Measurable here because the timers are fake: a wait
      // would never end.
      const source = oneKnobPlan();
      const cmd = oneKnobCommand(source);
      mockVdGetFrom(staleTable(source, cmd));

      const target = emptyPlan("URX44V");
      await applyDeviceState(model, target, undefined, undefined, announced(cmd, 1));

      expect(target.nodeParams.ch1.eqOneKnob?.on).toBe(true);
    });

    it("is abortable while it waits, like the reads around it", async () => {
      const cmd = oneKnobCommand(oneKnobPlan());
      const controller = new AbortController();
      const read = applyDeviceState(model, emptyPlan("URX44V"), controller.signal, undefined, waitingFor(cmd));
      controller.abort();
      await expect(read).rejects.toThrow();
      expect(vi.mocked(vdGet)).not.toHaveBeenCalled();
    });
  });
});

describe("applyDeviceState provenance (unreadNodes)", () => {
  // Param ids that gate a body group's try block (its first read). Rejecting one
  // throws the whole group for that node, so the node lands in unreadNodes.
  const DUCKER_ON = 258;
  const CH_FADER_MONO = 139; // first read of the mono channel-strip body group

  it("leaves unreadNodes empty when every body read succeeds", async () => {
    mockVdGetFrom(deviceTableFor(richPlan()));
    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);

    expect(result.errors).toEqual([]);
    // A full success means nothing is flagged as not read.
    expect(result.unreadNodes.size).toBe(0);
  });

  it("flags an input node only when it holds an input stage, and out.sdrec when its Track Count fails", async () => {
    // Force every body group to throw (reject all reads): only attempted body nodes may
    // appear. A MIC/LINE node holds its jacks' input stage and a digital source its D.Gain,
    // so their reads are attempted; an input with neither is never read. out.sdrec holds the
    // Track Count alone, which the read could not take, so it is a node the read could not take.
    // bus.osc is kind "input" but is the oscillator generator, which carries body params of
    // its own, so it is left out of both halves.
    vi.mocked(vdGet).mockImplementation(() => Promise.reject(new Error("read timeout")));
    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);

    const holds = (id: string): boolean => MIC_LINE_JACK_BASE[id] !== undefined || D_GAIN_SOURCES[id] !== undefined;
    let held = 0;
    for (const node of model.nodes) {
      if (node.id === "bus.osc") continue;
      if (node.kind === "input" && holds(node.id)) {
        expect(result.unreadNodes.has(node.id), node.id).toBe(true);
        held++;
      } else if (node.kind === "input") {
        expect(result.unreadNodes.has(node.id), node.id).toBe(false);
      }
    }
    expect(result.unreadNodes.has("out.sdrec"), "out.sdrec").toBe(true);
    expect(held, "the premise: the model has input-stage holders").toBeGreaterThan(0);
  });

  it("adds a node to unreadNodes when its body group throws, but not the others", async () => {
    // Fail the ducker group for every ducker by rejecting DUCKER_ON (its first
    // read): the try aborts, so each ducker node lands in unreadNodes.
    vi.mocked(vdGet).mockImplementation((paramId: number, _x: number, _y: number) => {
      if (paramId === DUCKER_ON) return Promise.reject(new Error("read timeout"));
      const table = deviceTableFor(richPlan());
      const hit = table.get(`${paramId}:${_x}:${_y}`);
      if (hit !== undefined) return Promise.resolve(hit);
      return Promise.resolve(unwrittenRaw(paramId, _x, _y));
    });

    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);

    // (a) Every ducker node is flagged — the throwing group recorded each.
    for (const d of ["out.ducker1", "out.ducker2", "out.ducker3", "out.ducker4"]) {
      expect(result.unreadNodes.has(d)).toBe(true);
    }
    // (b) An error entry is recorded per failed ducker group.
    expect(result.errors.length).toBeGreaterThanOrEqual(4);
    expect(result.errors.some((e) => e.includes("read timeout"))).toBe(true);
    // (c) Nodes whose body groups succeeded are not flagged.
    for (const id of ["ch1", "bus.stereo", "bus.mon1", "bus.osc"]) {
      expect(result.unreadNodes.has(id)).toBe(false);
    }
  });

  it("keeps a body-failed channel flagged even when its send wire reads succeed", async () => {
    // Fail only CH1's channel-strip body group (reject its first read at the mono
    // input index y0); let every other read — including CH1's MIX/FX sends —
    // succeed. The successful send must not mask CH1's failed body read.
    vi.mocked(vdGet).mockImplementation((paramId: number, _x: number, y: number) => {
      if (paramId === CH_FADER_MONO && y === 0) return Promise.reject(new Error("read timeout"));
      const table = deviceTableFor(richPlan());
      const hit = table.get(`${paramId}:${_x}:${y}`);
      if (hit !== undefined) return Promise.resolve(hit);
      return Promise.resolve(unwrittenRaw(paramId, _x, y));
    });

    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);

    // CH1's body read failed, so it is flagged despite its sends reading fine.
    expect(result.unreadNodes.has("ch1")).toBe(true);
    expect(result.errors.some((e) => e.includes("read timeout"))).toBe(true);
    // The CH1 → MIX1 / FX1 send wires the device reports ON are still present.
    expect(target.connections.some((c) => c.from === "ch1:out" && c.to === "bus.mix1:in")).toBe(true);
    expect(target.connections.some((c) => c.from === "ch1:out" && c.to === "bus.fx1:in")).toBe(true);
    // Other channels' bodies read fine, so they are not flagged.
    expect(result.unreadNodes.has("ch2")).toBe(false);
  });

  it("keeps a body-failed FX channel flagged even when its effect read succeeds", async () => {
    // Fail only FX1's main-path read (its master fader 337 at y0); let every other
    // read — including the FX-channel effect array — succeed. The successful effect
    // read must not mask the FX channel's failed main-path read.
    const FX1_MAIN_FADER = 337; // FX_CHANNEL_FADER, the FX1 → STEREO main-path fader
    vi.mocked(vdGet).mockImplementation((paramId: number, _x: number, y: number) => {
      if (paramId === FX1_MAIN_FADER && y === 0) return Promise.reject(new Error("read timeout"));
      const table = deviceTableFor(richPlan());
      const hit = table.get(`${paramId}:${_x}:${y}`);
      if (hit !== undefined) return Promise.resolve(hit);
      return Promise.resolve(unwrittenRaw(paramId, _x, y));
    });

    const target = emptyPlan("URX44V");
    const result = await applyDeviceState(model, target);

    // FX1's main-path read failed, so it is flagged even though its effect read is fine.
    expect(result.unreadNodes.has("bus.fx1")).toBe(true);
    expect(result.errors.some((e) => e.includes("read timeout"))).toBe(true);
    // FX2, whose reads all succeed, is not flagged.
    expect(result.unreadNodes.has("bus.fx2")).toBe(false);
  });

  it("reads CH SETTING names back into nodeNames; empty clears to the default label", async () => {
    mockVdGetFrom(new Map());
    // ch1 named "Vox", bus.stereo named "Main"; everything else empty.
    vi.mocked(vdGetStr).mockImplementation((paramId: number, _x: number, y: number) => {
      if (paramId === 18 && y === 0) return Promise.resolve("Vox");
      if (paramId === 494 && y === 0) return Promise.resolve("Main");
      return Promise.resolve("");
    });
    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target);

    expect(target.nodeNames.ch1).toBe("Vox");
    expect(target.nodeNames["bus.stereo"]).toBe("Main");
    // An empty device name leaves no override (falls back to the model label).
    expect(target.nodeNames.ch2).toBeUndefined();
    expect(target.nodeNames["bus.mix1"]).toBeUndefined();
  });

  // The name path has the same post-write staleness window as the numeric ones,
  // and the numeric repair cannot reach it — a name is written on the string path,
  // which enters no write ledger, so `writeOverlay` has nothing to answer from. Live
  // sync's sideEffect refetch is the one read issued inside that window, so it must
  // not read names at all: a rename flushed in the same window would come back as
  // the name it replaced and be written into the plan AND the name snapshot
  // together, leaving no diff to retry.
  it("skips the name read for the sideEffect refetch, and only for it", async () => {
    mockVdGetFrom(new Map());
    vi.mocked(vdGetStr).mockImplementation((paramId: number, _x: number, y: number) =>
      Promise.resolve(paramId === 18 && y === 0 ? "FromDev" : ""),
    );
    const pending = { written: new Map(), mustSettle: new Set<number>(), mustAnnounce: new Set<number>() };
    const readNames = (): boolean => vi.mocked(vdGetStr).mock.calls.some(([p]) => p === 18);

    // The refetch hands over what it just wrote AND asks for the skip. Names untouched.
    const refetched = emptyPlan("URX44V");
    refetched.nodeNames.ch1 = "OperatorJustTypedThis";
    await applyDeviceState(model, refetched, undefined, new Set(["ch1"]), pending, true);
    expect(refetched.nodeNames.ch1).toBe("OperatorJustTypedThis");
    expect(readNames()).toBe(false);

    // Every other caller reads names, which is how a rename made on the unit reaches
    // the app at all.
    vi.mocked(vdGetStr).mockClear();
    const reconciled = emptyPlan("URX44V");
    reconciled.nodeNames.ch1 = "OperatorJustTypedThis";
    await applyDeviceState(model, reconciled, undefined, new Set(["ch1"]));
    expect(reconciled.nodeNames.ch1).toBe("FromDev");
    expect(readNames()).toBe(true);

    // …INCLUDING a caller that carries pending writes, which device follow's reconciles
    // now do. This arm is the one that was missing: the skip used to be inferred from
    // `pending`, and the case above stood in for every non-refetch caller by passing
    // none — which the reconcile stopped doing without anything here noticing. A rename
    // made on the unit then reached nothing, in silence, because the skip also removes
    // the read that would have disagreed. Only the race harness's group count saw it.
    vi.mocked(vdGetStr).mockClear();
    const settled = emptyPlan("URX44V");
    settled.nodeNames.ch1 = "OperatorJustTypedThis";
    await applyDeviceState(model, settled, undefined, new Set(["ch1"]), pending);
    expect(settled.nodeNames.ch1).toBe("FromDev");
    expect(readNames()).toBe(true);
  });

  // The device's own stereo pair labels are right-aligned in a 2-character field
  // (" 5/ 6"), so a leading-space strip would shorten the name and write the
  // shortened form back on the next sync. Only trailing padding may be dropped.
  it("keeps a leading space in a device name but drops trailing padding", async () => {
    mockVdGetFrom(new Map());
    vi.mocked(vdGetStr).mockImplementation((paramId: number, _x: number, y: number) => {
      if (paramId === 206 && y === 0) return Promise.resolve(" 5/ 6");
      if (paramId === 18 && y === 0) return Promise.resolve("Vox   ");
      if (paramId === 18 && y === 1) return Promise.resolve("   ");
      return Promise.resolve("");
    });
    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target);

    expect(target.nodeNames.ch_5_6).toBe(" 5/ 6");
    expect(target.nodeNames.ch1).toBe("Vox");
    // An all-blank name still reads as empty, so it clears to the model label.
    expect(target.nodeNames.ch2).toBeUndefined();
  });

  it("reads CH SETTING color back into nodeColors (palette index → swatch hex)", async () => {
    const source = emptyPlan("URX44V");
    ensureFixedConnections(model, source);
    source.nodeColors.ch1 = COLOR_PALETTE[1].hex; // Orange
    source.nodeColors["bus.stereo"] = COLOR_PALETTE[6].hex; // Red
    mockVdGetFrom(deviceTableFor(source));

    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target);

    expect(target.nodeColors.ch1).toBe(COLOR_PALETTE[1].hex);
    expect(target.nodeColors["bus.stereo"]).toBe(COLOR_PALETTE[6].hex);
    // An unset colorable node reads the device default index 0 = Blue.
    expect(target.nodeColors.ch2).toBe(COLOR_PALETTE[0].hex);
  });

  // The unit's Off reads back as the plan's Off, which the next write sends as Off — not as an
  // absent colour, which would send nothing and leave whatever the unit then holds.
  it("reads the Off index back as Off", async () => {
    const source = emptyPlan("URX44V");
    ensureFixedConnections(model, source);
    source.nodeColors.ch1 = COLOR_OFF;
    mockVdGetFrom(deviceTableFor(source));
    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target);
    expect(target.nodeColors.ch1).toBe(COLOR_OFF);
  });

  // The plan holds a name under its bound; what the unit held is kept beside it, by address and
  // exactly, for Live sync's record — blank names and a preset included, and both addresses of a
  // bus's name, the second of which the plan never reads.
  it("keeps every name it read as the unit held it, by address, beside the plan's bounded copy", async () => {
    mockVdGetFrom(new Map());
    const held: Record<string, string> = { "18:0": "12345678901", "18:1": "   ", "18:2": "Vox\t", "584:1": "MixR" };
    vi.mocked(vdGetStr).mockImplementation((paramId: number, _x: number, y: number) =>
      Promise.resolve(held[`${paramId}:${y}`] ?? ""),
    );
    vi.mocked(deviceReadHeldName).mockImplementationOnce(async (_setting, paramId, y) =>
      paramId === 18 && y === 0 ? { preset: "3" } : (held[`${paramId}:${y}`] ?? ""),
    );

    const plan = emptyPlan("URX44V");
    const r = await applyDeviceState(model, plan);

    expect(r.heldNames?.get("18:0")).toEqual({ preset: "3" });
    expect(r.heldNames?.get("18:1")).toBe("   ");
    expect(r.heldNames?.get("18:2")).toBe("Vox\t");
    expect(r.heldNames?.get("584:0")).toBe("");
    expect(r.heldNames?.get("584:1")).toBe("MixR");
    expect(plan.nodeNames.ch1).toBeUndefined();
    expect(plan.nodeNames.ch2).toBeUndefined();
    expect(plan.nodeNames.ch3).toBe("Vox");
    expect(plan.nodeNames["bus.mix1"]).toBeUndefined();
    // Each address with the name ordering's tick just before it was asked, in the order asked.
    const ticks = [...(r.heldNameTicks ?? new Map()).entries()];
    expect(ticks.map(([k]) => k)).toEqual([...r.heldNames!.keys()]);
    expect(ticks.every(([, t], i) => i === 0 || t > ticks[i - 1]![1])).toBe(true);
  });

  // A name arrives bounded, like one typed into the app. The unit's own screen takes
  // 8 characters, but the wire does not enforce that — a longer name is stored and
  // read back whole — so a device holding one would
  // otherwise put it in the plan, draw a node label across its neighbours, and change
  // length only after a save and reload. Bounding it here also lets the next converge
  // settle the device on the same string instead of diffing forever against a name
  // the emit would cut.
  it("cuts a device name longer than the unit's own screen can produce", async () => {
    mockVdGetFrom(new Map());
    vi.mocked(vdGetStr).mockImplementation((paramId: number, _x: number, y: number) =>
      Promise.resolve(paramId === 18 && y === 0 ? "12345678901234567890" : ""),
    );

    const plan = emptyPlan("URX44V");
    await applyDeviceState(model, plan);
    expect(plan.nodeNames.ch1).toBe("12345678");
  });

  // …and the cut must not put back the padding the read just dropped. Trimming before
  // cutting finds nothing to trim on a name whose last character is not a space, and
  // the cut then lands on one — a trailing space in the plan, arriving by the very
  // path that exists to keep one out. It does not settle either: the device stores a
  // trailing space unchanged while this read trims one off, so the emitted name and
  // the device value differ on every sync.
  it("does not put a trailing space in the plan by cutting onto one", async () => {
    mockVdGetFrom(new Map());
    vi.mocked(vdGetStr).mockImplementation((paramId: number, _x: number, y: number) =>
      Promise.resolve(paramId === 18 && y === 0 ? "1234567  9" : ""),
    );

    const plan = emptyPlan("URX44V");
    await applyDeviceState(model, plan);
    expect(plan.nodeNames.ch1).toBe("1234567");
  });
});

describe("formatReadbackReport", () => {
  it("lists read failures and unconfirmed nodes", () => {
    const md = formatReadbackReport("URX44V", {
      applied: 40,
      errors: ["CH1 GATE: timed out", "CH2 COMP: no response"],
      unreadNodes: new Set(["ch1", "ch2"]),
    });
    expect(md).toContain("Groups read: 40; read failures: 2; nodes unconfirmed: 2");
    expect(md).toContain("- CH1 GATE: timed out");
    expect(md).toContain("- ch1");
  });

  it("omits the failure sections when nothing failed", () => {
    const md = formatReadbackReport("URX44V", { applied: 40, errors: [], unreadNodes: new Set() });
    expect(md).not.toContain("## Read failures");
    expect(md).not.toContain("## Nodes left at plan default");
    // A plain ReadbackResult carries no `unplaced` at all — the field has to be optional
    // (the .urxf import path passes one), and its absence renders nothing.
    expect(md).not.toContain("## Device values not applied");
  });

  // `unplaced` reached exactly one runtime consumer, a console.warn, and a packaged
  // build has no inspector to read it in — so a merge that declined to write part of a
  // device read said so to nobody.
  it("lists the device values the merge did not apply", () => {
    const md = formatReadbackReport("URX44V", {
      applied: 40,
      errors: [],
      unreadNodes: new Set(),
      unplaced: ["nodeParams ch1.on", "connParams ch1:out\u0000bus.stereo:in.level"],
    });
    expect(md).toContain("## Device values not applied");
    expect(md).toContain("- nodeParams ch1.on");
    // A wire key joins its two refs with NUL. Rendered raw it puts a control character
    // into a saved document and runs the two refs together on screen.
    expect(md).toContain("ch1:out -> bus.stereo:in.level");
    // The raw separator must not survive into a saved document.
    expect(md).not.toContain("\u0000");
    expect(readableContestKey("a\u0000b")).toBe("a -> b");
  });

  // Both halves of `unplaced` reach this section — a target that is gone, and a key the
  // operator moved while the read was in flight, which the merge leaves standing on
  // purpose. The heading has to hold for the second one too, or the report calls
  // ordinary correct behaviour damage.
  it("does not describe every unapplied value as a missing target", () => {
    const md = formatReadbackReport("URX44V", {
      applied: 40,
      errors: [],
      unreadNodes: new Set(),
      unplaced: ["nodeParams ch1.on"],
    });
    expect(md).not.toMatch(/no longer in the plan/i);
    expect(md).toMatch(/edited here while the read was in flight/i);
  });

  // The other half of a source the operator replaced while the read ran: the section
  // above lists their own edit as one that stands, and the unit's answer is nowhere in
  // the report unless this one names it.
  it("lists the device values the plan kept its own answer to", () => {
    const md = formatReadbackReport("URX44V", {
      applied: 40,
      errors: [],
      unreadNodes: new Set(),
      unplaced: ["connections bus.stereo:out\u0000bus.stream:in"],
      held: ["connections bus.mix1:out\u0000bus.stream:in"],
    });
    expect(md).toContain("## Device values the plan kept its own answer to");
    expect(md).toContain("- connections bus.mix1:out -> bus.stream:in");
    expect(md).not.toContain("\u0000");
  });

  it("omits the kept section for a read that held nothing", () => {
    const md = formatReadbackReport("URX44V", { applied: 40, errors: [], unreadNodes: new Set(), held: [] });
    expect(md).not.toContain("## Device values the plan kept");
  });
});

// The two holds are kept apart because they are held for opposite reasons: one keeps the
// operator's own gesture against the unit, the other undoes the unit's own change.
describe("heldByHold", () => {
  it("counts a wire key as the source the operator chose", () => {
    expect(heldByHold(["connections bus.mix1:out\u0000bus.stream:in"])).toEqual({ source: 1, unrunnable: 0 });
  });

  it("counts every other key as an effect the unit's rate cannot run", () => {
    expect(heldByHold(["nodeParams ch1.insertFx", "nodeParams ch1.insertFxOn"])).toEqual({
      source: 0,
      unrunnable: 2,
    });
  });

  it("splits a read that held both", () => {
    expect(heldByHold(["nodeParams ch1.insertFx", "connections bus.mix1:out\u0000bus.stream:in"])).toEqual({
      source: 1,
      unrunnable: 1,
    });
  });

  it("counts nothing for a read that held nothing", () => {
    expect(heldByHold([])).toEqual({ source: 0, unrunnable: 0 });
  });
});

// The park over the addresses the unit announces nothing for. Its whole value rests on
// being NARROW — a pass that read whole nodes would make the plan device-wins on
// everything those nodes carry, which is the full reconcile's job and not this one's — so
// what it reads is asserted as a SET rather than as a count.
describe("applySilentState", () => {
  const FX_TYPE = new Set([679, 683]);
  const FX_ARRAY = new Set([681, 685]);
  const dGainIds = (): Set<number> =>
    new Set(model.nodes.flatMap((n) => (D_GAIN_SOURCES[n.id] ? [D_GAIN_SOURCES[n.id].id] : [])));
  /**
   * Every param id the park may touch.
   *
   * The engine arrays are the silent half; the insert-FX SELECTOR and its bypass are in
   * here as well, and deliberately: the engine's raws mean nothing without knowing which
   * family they belong to, and taking that from the plan would read the wrong engine
   * whenever the plan's own copy is what went stale. Two reads per holder buys the
   * question being asked of the unit.
   */
  const allowedIds = (): Set<number> => {
    const ids = new Set<number>([...FX_TYPE, ...FX_ARRAY, ...dGainIds(), 689, 693, 697, 701]);
    for (const node of model.nodes) {
      const ifx = insertFxControl(model, node.id);
      if (ifx) ids.add(ifx.param).add(ifx.onParam);
    }
    return ids;
  };

  const parkedAddrs = async (
    plan: Plan,
    scope?: { exclude?: ReadonlySet<string>; only?: ReadonlySet<string> },
  ): Promise<string[]> => {
    const seen: string[] = [];
    const table = deviceTableFor(plan);
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      seen.push(`${paramId}:${x}:${y}`);
      return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
    });
    await applySilentState(model, plan, undefined, undefined, undefined, scope);
    return seen;
  };

  // The D.Gain park reads a source once however many channels read it, a source a mono channel
  // reads as well as one a stereo channel reads, and no source nothing reads.
  it("parks the D.Gain of each source a channel reads, once, and of no other", async () => {
    const plan = defaultPlan("URX44V");
    setExclusiveConnection(plan, "in.aux:out", "ch_7_8:in", "source");
    setExclusiveConnection(plan, "in.usbsub:out", "ch1:in", "source");
    const seen = await parkedAddrs(plan, { only: new Set(model.nodes.map((n) => silentKey("dGain", n.id))) });
    const at = (node: string): number => seen.filter((a) => a === `${D_GAIN_SOURCES[node].id}:0:0`).length;
    expect(at("in.aux"), "AUX, which CH 5/6 and CH 7/8 read").toBe(1);
    expect(at("in.usbsub"), "USB SUB, which CH 1 reads").toBe(1);
    expect(at("in.usbmain_a"), "USB MAIN A, which nothing reads now").toBe(0);
    expect(at("in.usbmain_b"), "the positive control: USB MAIN B, still read by CH 9/10").toBe(1);
  });

  it("reads the three silent families and nothing else", async () => {
    const plan = defaultPlan("URX44V");
    const seen = await parkedAddrs(plan);
    const ids = new Set(seen.map((a) => Number(a.split(":")[0])));
    const allowed = allowedIds();
    expect(
      [...ids].filter((id) => !allowed.has(id)),
      "nothing outside the silent families",
    ).toEqual([]);
    // The positive control: an emptiness assertion is also satisfied by a park that read
    // nothing at all, and by one that never found a D.Gain.
    expect([...ids].filter((id) => FX_ARRAY.has(id)).length, "both FX channels' arrays").toBe(2);
    expect([...ids].filter((id) => dGainIds().has(id)).length, "the D.Gain of every source a channel reads").toBe(4);
    // How many times each address is asked for, which is latency in the operator's own
    // gesture: the park stands between it and the write it precedes. A family a HEAD lays out
    // is read TWICE — the pair that has to agree before anything is applied, which is the
    // only thing that can see a head taken away and brought back — and each head once more
    // than that, ahead of the pass and behind each of the two readings — and an FX type once
    // more for each array value of each reading, since the control package reads it before the
    // value to check it names the effect — and REV-X's Room Size twice more in
    // each reading: from the unit under the park's overlay, for the Reverb Time read in it, and by
    // the control package itself, which reads Reverb Time in the Room Size it reads first. D.Gain
    // has no head and no pair: one read.
    const heads = new Set([
      "679:0:0",
      "683:0:0",
      ...model.nodes.flatMap((n) => {
        const ifx = insertFxControl(model, n.id);
        return ifx ? [`${ifx.param}:0:${ifx.instances[0]}`] : [];
      }),
    ]);
    const counts = new Map<string, number>();
    for (const a of seen) counts.set(a, (counts.get(a) ?? 0) + 1);
    const checks = (addr: string): number => {
      const fx = addr === "679:0:0" ? 0 : addr === "683:0:0" ? 1 : null;
      if (fx === null) return 0;
      const type = resolveFxEffectType(fx, plan.nodeParams[fx === 0 ? "bus.fx1" : "bus.fx2"]?.fxEffect?.type);
      // Each array value, and REV-X's Room Size read again from the unit.
      return 2 * (fxParams(type).length + ([0, 1, 2].includes(type) ? 1 : 0));
    };
    const roomSizeOf = (fx: 0 | 1): string | null => {
      const type = resolveFxEffectType(fx, plan.nodeParams[fx === 0 ? "bus.fx1" : "bus.fx2"]?.fxEffect?.type);
      return [0, 1, 2].includes(type) ? `${fx === 0 ? 681 : 685}:0:12` : null;
    };
    const rooms = new Set([roomSizeOf(0), roomSizeOf(1)].filter((a): a is string => a !== null));
    const wrong = [...counts].filter(([addr, n]) => {
      const want = heads.has(addr)
        ? 3 + checks(addr)
        : dGainIds().has(Number(addr.split(":")[0]))
          ? 1
          : rooms.has(addr)
            ? 6
            : 2;
      return n !== want;
    });
    expect(wrong, "each address read the number of times its family needs").toEqual([]);
  });

  // What "narrow" is worth saying at all: these are addresses the OWNER NODES carry and a
  // node-scoped read would take. Reading them here would make the plan device-wins on them
  // at every converge — which is the full reconcile's job, on its own trigger.
  it("leaves the rest of the owner nodes' bodies alone", async () => {
    const plan = defaultPlan("URX44V");
    const seen = new Set(await parkedAddrs(plan));
    const read = (id: number): boolean => [...seen].some((a) => a.startsWith(`${id}:`));
    // A jack's A.Gain is announced by the unit, so the park leaves it to device follow.
    expect(read(PARAMS.HA_GAIN.id), "A.Gain").toBe(false);
    expect(read(PARAMS.HPF_ON.id), "the channel HPF").toBe(false);
    expect(read(PARAMS.PHANTOM.id), "phantom power").toBe(false);
    expect(read(PARAMS.SSMCS_ON.id), "the SSMCS bank").toBe(false);
  });

  // The guard this read needs and no other read here does. Every other read answers a
  // device-side event; this one answers a write the app is about to make, so it arrives
  // while an operator edit is sitting in the plan waiting for the next flush — and reading
  // then puts the unit's PRE-edit value over it. The merge cannot help: it protects an edit
  // made DURING a read, and this one was made before it.
  //
  // What it costs when it is missing is not the value alone: the park's own patch is then
  // absorbed into the history baseline as something the device authored, so the undo of
  // that edit lands on the edited value instead of on the one before it.
  it("leaves an edit the plan has not sent yet alone", async () => {
    const plan = defaultPlan("URX44V");
    const hpf = fxParams(0).find((d) => d.key === "revxHpf")!;
    // What the unit is holding is what this session last sent; the plan has moved on and
    // the flush carrying it has not run.
    const onTheUnit = hpf.def;
    const table = deviceTableFor(plan);
    plan.nodeParams["bus.fx1"]!.fxEffect!.params![hpf.key] = 44;

    mockVdGetFrom(table);
    await applySilentState(model, plan, undefined, undefined, (id, _x, y, raw) =>
      id === 681 && y === hpf.slot ? raw === onTheUnit : true,
    );
    expect(plan.nodeParams["bus.fx1"]?.fxEffect?.params?.[hpf.key], "the operator's edit").toBe(44);
  });

  // The same guard on a source's D.Gain, which the park reads through the control package: where
  // the unit still holds what this session last sent, the plan's unsent edit stands; where it
  // does not, the unit's value is taken.
  it("leaves a D.Gain edit the plan has not sent yet alone, and takes one the unit moved", async () => {
    const address = D_GAIN_SOURCES["in.aux"]!;
    const at = `${address.id}:0:${address.instances[0]}`;
    for (const [unitMoved, want] of [
      [false, 5],
      [true, 2],
    ] as const) {
      const plan = defaultPlan("URX44V");
      setExclusiveConnection(plan, "in.aux:out", "ch_5_6:in", "source");
      plan.nodeParams["in.aux"] = { ...plan.nodeParams["in.aux"], dGain: 0 };
      const table = deviceTableFor(plan);
      expect(table.get(at), "the premise: the write carries AUX's D.Gain").toBe(0);
      if (unitMoved) table.set(at, 200);
      plan.nodeParams["in.aux"] = { ...plan.nodeParams["in.aux"], dGain: 5 };

      mockVdGetFrom(table);
      await applySilentState(model, plan, undefined, undefined, (id, _x, y, raw) =>
        id === address.id && y === address.instances[0] ? raw === 0 : true,
      );
      expect(plan.nodeParams["in.aux"]?.dGain, unitMoved ? "the unit's value" : "the operator's edit").toBe(want);
    }
  });

  // The other half of that guard, and the one that says WHICH parameter each raw is. A
  // family's raws are laid out by its head — an FX channel's EFFECT TYPE, a node's
  // insert-FX selector — and the emit answered with above is laid out by the PLAN's copy of
  // that head. So a selection the operator has made and no flush has carried yet had the
  // outgoing array read as the incoming effect's: every value filed under a key the
  // outgoing one never had, and the write behind the park sending the incoming type's
  // factory values in their place.
  it("reads an FX array against the type the unit holds, not the plan's unsent one", async () => {
    const plan = defaultPlan("URX44V");
    const hpf = fxParams(0).find((d) => d.key === "revxHpf")!;
    const onTheUnit = plan.nodeParams["bus.fx1"]!.fxEffect!.type!;
    const delay = fxEffectTypes(0).find((o) => o.family === "delay")!;
    expect(
      fxEffectTypes(0).find((o) => o.value === onTheUnit)!.family,
      "the premise: the selection crosses families, so the slots mean different parameters",
    ).not.toBe(delay.family);
    const table = deviceTableFor(plan);
    // The plan's own value for this parameter, and then the selection whose flush is still
    // to come — which is the state every EFFECT TYPE park in front of a second selection is
    // in.
    plan.nodeParams["bus.fx1"]!.fxEffect!.params![hpf.key] = 44;
    plan.nodeParams["bus.fx1"]!.fxEffect!.type = delay.value;

    mockVdGetFrom(table);
    // The unit is holding what this session last sent it everywhere, so what lands below is
    // the emit's — which is the arrangement that has to be laid out the unit's way.
    await applySilentState(model, plan, undefined, undefined, () => true);

    const fx = plan.nodeParams["bus.fx1"]?.fxEffect;
    expect(fx?.type, "the unit's own type").toBe(onTheUnit);
    expect(fx?.params?.[hpf.key], "and each slot read as the parameter the unit has there").toBe(44);
  });

  // The park in front of an EFFECT TYPE write, after a selection that took the incoming type's
  // defaults into the plan (the Inspector's selector does). Where the unit holds what this
  // session last sent, the values it files are the plan's own, so the defaults the write and
  // the converge behind it send are still the incoming type's.
  it("keeps the incoming type's defaults a selection put in, where the unit holds what was sent", async () => {
    const plan = defaultPlan("URX44V");
    const fx = plan.nodeParams["bus.fx1"]!.fxEffect!;
    fx.type = 0;
    fx.params = Object.fromEntries(fxParams(0).map((d) => [d.key, d.def + 1]));
    const table = deviceTableFor(plan);
    const room = fxParams(1);
    fx.type = 1;
    for (const d of room) fx.params[d.key] = d.def;

    mockVdGetFrom(table);
    await applySilentState(model, plan, undefined, undefined, () => true, {
      only: new Set([silentKey("fx", "bus.fx1")]),
      keepHeads: true,
    });

    const after = plan.nodeParams["bus.fx1"]?.fxEffect;
    expect(after?.type, "the selection the write is about to carry").toBe(1);
    for (const d of room) expect(after?.params?.[d.key], d.key).toBe(d.def);
  });

  // Where the unit's panel moved the outgoing type's values, the read takes them — except for
  // the keys `keepFx` names, which a selection put at the incoming type's defaults: the unit
  // refills those with the type write, and the outgoing value has no slot left there.
  it("leaves the keys keepFx names standing over values the unit's panel moved", async () => {
    const plan = defaultPlan("URX44V");
    const fx = plan.nodeParams["bus.fx1"]!.fxEffect!;
    fx.type = 0;
    fx.params = Object.fromEntries(fxParams(0).map((d) => [d.key, d.def + 1]));
    const table = deviceTableFor(plan);
    const room = fxParams(1);
    fx.type = 1;
    for (const d of room) fx.params[d.key] = d.def;

    mockVdGetFrom(table);
    const keep = new Set(room.slice(1).map((d) => d.key));
    await applySilentState(model, plan, undefined, undefined, () => false, {
      only: new Set([silentKey("fx", "bus.fx1")]),
      keepHeads: true,
      keepFx: new Map([["bus.fx1", keep]]),
    });

    const after = plan.nodeParams["bus.fx1"]?.fxEffect?.params;
    for (const d of room.slice(1)) expect(after?.[d.key], d.key).toBe(d.def);
    // The positive control: a key keepFx does not name takes the unit's value.
    const outgoing = fxParams(0).find((d) => d.key === room[0].key)!;
    expect(after?.[room[0].key], room[0].key).toBe(outgoing.def + 1);
  });

  // The same head on the other family, where it decides which ENGINE the raws come from —
  // and where both halves of that show: read against the plan's unsent selector, a node's
  // values are taken off one engine and filed under another's namespace, and the guard
  // above has no value of the unit's family to answer with, so an edit the flush has not
  // carried is replaced by the value it was made against.
  it("reads an insert-FX engine against the selector the unit holds", async () => {
    const plan = defaultPlan("URX44V");
    const was = plan.nodeParams["bus.stereo"];
    // MBC on the unit, holding what this session last sent it.
    plan.nodeParams["bus.stereo"] = { ...was, insertFx: 1792, insertFxOn: true, insertFxParams: { "mbc:14": 97 } };
    const table = deviceTableFor(plan);
    // The operator moves that slot and then picks the compander; neither has gone out.
    plan.nodeParams["bus.stereo"] = {
      ...plan.nodeParams["bus.stereo"],
      insertFx: 1793,
      insertFxParams: { "mbc:14": 90 },
    };

    mockVdGetFrom(table);
    await applySilentState(model, plan, undefined, undefined, () => true);

    expect(plan.nodeParams["bus.stereo"]?.insertFx, "the unit's own selector").toBe(1792);
    // Filed under the bare slot, which is the namespace a read writes: by construction the
    // family the selector named. Read against the plan's selector, this slot comes off the
    // other engine, which is holding nothing.
    expect(
      plan.nodeParams["bus.stereo"]?.insertFxParams?.["14"],
      "the operator's own edit, under the family the unit is on",
    ).toBe(90);
  });

  // The params map carries one key per FAMILY, so a channel that has held several effects
  // keeps each one's values and the emit sends whichever the type names — which is what
  // makes a type change reversible in the PLAN even though it is not on the unit. A read
  // answers for one family, so what it brings back is MERGED into what the node holds:
  // replacing the map took the dormant families with it, and selecting one of them back then
  // sent the incoming type's factory values rather than what the operator had set. Both
  // readers apply it, since either one alone leaves the other free to drop them.
  it.each([
    ["the silent-address park", (plan: Plan) => applySilentState(model, plan)],
    ["a full device read", (plan: Plan) => applyDeviceState(model, plan)],
  ])("keeps a dormant family's values through %s", async (_name, read) => {
    const plan = defaultPlan("URX44V");
    const delay = fxEffectTypes(0).find((o) => o.family === "delay")!;
    const delayHpf = fxParams(delay.value).find((d) => d.key === "delayHpf")!;
    const revxHpf = fxParams(0).find((d) => d.key === "revxHpf")!;
    const DORMANT = delayHpf.def + 31;
    const fx = plan.nodeParams["bus.fx1"]!.fxEffect!;
    // The channel has been on the delay, was set there, and is on Rev-X now. The unit holds
    // one array, so the delay's own value is the plan's alone.
    plan.nodeParams["bus.fx1"] = {
      ...plan.nodeParams["bus.fx1"],
      fxEffect: { ...fx, params: { ...fx.params, [delayHpf.key]: DORMANT } },
    };
    const table = deviceTableFor(plan);
    table.set(`681:0:${revxHpf.slot}`, 30); // the hand on the unit; no notify exists for it

    mockVdGetFrom(table);
    const r = await read(plan);

    expect(r.errors).toEqual([]);
    const params = plan.nodeParams["bus.fx1"]?.fxEffect?.params;
    // The positive control: the family the type names took the unit's value, so the read
    // reached this node rather than leaving it untouched.
    expect(params?.[revxHpf.key], "the active family, read off the unit").toBe(30);
    expect(params?.[delayHpf.key], "and the dormant family's own value").toBe(DORMANT);
  });

  // The guard compares an ADDRESS and a raw, and the snapshot it compares against was taken
  // under whatever layout the unit was on then. So a head the panel moved leaves the two
  // sides describing different parameters at the same address, and a slot whose layouts
  // happen to agree on a number reads as "still what this session sent" — the unit's own
  // value replaced by a plan value belonging to a parameter it is not.
  it("takes the unit's own values where its head is not the one this session sent", async () => {
    const plan = defaultPlan("URX44V");
    const delay = fxEffectTypes(0).find((o) => o.family === "delay")!;
    const lpf = fxParams(delay.value).find((d) => d.key === "delayLpf")!;
    const table = deviceTableFor(plan);
    // The hand on the unit: it is on the delay now, and the app was never told.
    moveHead(table, "679:0:0", delay.value);
    table.set(`681:0:${lpf.slot}`, 40);
    plan.nodeParams["bus.fx1"]!.fxEffect!.params![lpf.key] = 3;

    mockVdGetFrom(table);
    // The snapshot still holds the type this session last sent, and holds this slot's raw —
    // which under the OUTGOING layout was a different parameter.
    await applySilentState(model, plan, undefined, undefined, (id) => id !== 679);

    const fx = plan.nodeParams["bus.fx1"]?.fxEffect;
    expect(fx?.type, "the unit's own type").toBe(delay.value);
    expect(fx?.params?.[lpf.key], "and its own value, not the plan's").toBe(40);
  });

  // The head and the values behind it are read one address at a time, so the unit can move
  // the head in between: the values then belong to the incoming layout and the keys they
  // are filed under to the outgoing one, which is a parameter set the unit never had.
  it("takes a family again when the unit moves its head under the read", async () => {
    const plan = defaultPlan("URX44V");
    const delay = fxEffectTypes(0).find((o) => o.family === "delay")!;
    const was = plan.nodeParams["bus.fx1"]!.fxEffect!.type!;
    expect(was, "the premise: the read starts on another family").not.toBe(delay.value);
    const table = deviceTableFor(plan);
    let flips = 1;
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      if (paramId === 681 && flips > 0) {
        flips--;
        moveHead(table, "679:0:0", delay.value); // the panel, mid-read
      }
      return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
    });
    const r = await applySilentState(model, plan);

    expect(r.errors, "the retry settled it").toEqual([]);
    expect([...r.unreadNodes]).toEqual([]);
    // One layout throughout: the type the unit ended on, and the keys that type owns.
    expect(plan.nodeParams["bus.fx1"]?.fxEffect?.type).toBe(delay.value);
    expect(Object.keys(plan.nodeParams["bus.fx1"]?.fxEffect?.params ?? {})).toEqual(
      expect.arrayContaining(fxParams(delay.value).map((d) => d.key)),
    );
  });

  // The head can also move between the last value of an attempt and the head's second reading, where every value was
  // read under the head the attempt began with and the package took each of them. The attempt is no candidate all the
  // same — the unit now lays the array out by another type — and the next one is taken under the type it moved to; a
  // head that moves there after every attempt fails the node once the attempts run out.
  describe("a head that moves after an attempt's last value", () => {
    /** The unit, moving FX 1's type at the head's reading after an attempt's last array value — the `times` first
     *  times — between the plan's type and the delay, with each type's own values behind it. */
    const moveAfterAttempts = (plan: Plan, times: number) => {
      const delay = fxEffectTypes(0).find((o) => o.family === "delay")!.value;
      const types = [plan.nodeParams["bus.fx1"]!.fxEffect!.type!, delay];
      const table = deviceTableFor(plan);
      let held = 0;
      let values = 0;
      let moved = 0;
      vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
        if (paramId === 681) values++;
        if (paramId === 679 && values >= fxParams(types[held]!).length) {
          values = 0;
          if (moved < times) {
            moved++;
            held = 1 - held;
            moveHead(table, "679:0:0", types[held]!);
          }
        }
        return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
      });
      return { delay, moves: () => moved };
    };

    it("takes the family again under the type it moved to", async () => {
      const plan = defaultPlan("URX44V");
      const { delay, moves } = moveAfterAttempts(plan, 1);
      const r = await applySilentState(model, plan);

      expect(moves(), "the premise: the type moved once").toBe(1);
      expect(r.errors).toEqual([]);
      expect(plan.nodeParams["bus.fx1"]?.fxEffect?.type, "the type the unit moved to").toBe(delay);
    });

    it("fails the node when it moves after every attempt", async () => {
      const plan = defaultPlan("URX44V");
      const before = structuredClone(plan.nodeParams["bus.fx1"]);
      const { moves } = moveAfterAttempts(plan, Number.POSITIVE_INFINITY);
      const r = await applySilentState(model, plan);

      expect(moves(), "the premise: it moved after each attempt").toBeGreaterThan(1);
      expect([...r.unreadNodes]).toEqual(["bus.fx1"]);
      expect(r.errors.join(" ")).toMatch(/did not hold still/);
      expect(plan.nodeParams["bus.fx1"], "not one value of it moved").toEqual(before);
    });
  });

  // The head can also come BACK. The emit the guard answers from is laid out by the head the
  // park read first, so a head taken off what this session sent and returned while the
  // family is being read agrees with the snapshot again while that emit still describes the
  // other layout: each slot where the unit's refill equals the snapshot would read as the
  // other layout's value.
  it("reads the unit's values when its head returns to the sent one under the read", async () => {
    const delay = fxEffectTypes(0).find((o) => o.family === "delay")!;
    const sentPlan = defaultPlan("URX44V");
    expect(sentPlan.nodeParams["bus.fx1"]!.fxEffect!.type, "the premise: two families").not.toBe(delay.value);
    sentPlan.nodeParams["bus.fx1"]!.fxEffect!.type = delay.value;
    const snapshot = deviceTableFor(sentPlan);
    const sent = (id: number, x: number, y: number, raw: number): boolean => snapshot.get(`${id}:${x}:${y}`) === raw;

    // What the park lands on while the unit holds what this session sent throughout.
    const control = structuredClone(sentPlan);
    mockVdGetFrom(new Map(snapshot));
    expect((await applySilentState(model, control, undefined, undefined, sent)).errors).toEqual([]);

    // The panel: on the other family when the park reads the head, back on the delay — with
    // the delay's values refilled — once the array read has begun.
    const table = deviceTableFor(defaultPlan("URX44V"));
    let returned = false;
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      if (paramId === 681 && !returned) {
        returned = true;
        for (const [k, v] of snapshot) if (k.startsWith("679:") || k.startsWith("681:")) table.set(k, v);
      }
      return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
    });
    const plan = structuredClone(sentPlan);
    const r = await applySilentState(model, plan, undefined, undefined, sent);

    expect(returned, "the premise: the head moved during the read").toBe(true);
    expect(r.errors).toEqual([]);
    expect(plan.nodeParams["bus.fx1"]?.fxEffect, "the delay's values as the unit holds them").toEqual(
      control.nodeParams["bus.fx1"]?.fxEffect,
    );
  });

  // …and a head that will not settle is a family this read cannot answer for. Failing the
  // node is what the caller acts on — the write behind the park is the destructive half.
  it("fails the node when its head will not settle", async () => {
    const plan = defaultPlan("URX44V");
    const delay = fxEffectTypes(0).find((o) => o.family === "delay")!;
    const table = deviceTableFor(plan);
    const types = [delay.value, plan.nodeParams["bus.fx1"]!.fxEffect!.type!];
    let i = 0;
    // A hand that is still moving: the head answers something else every time it is asked,
    // so neither attempt's values belong to the type the one behind them ended on.
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      if (paramId === 679) return Promise.resolve(types[i++ % types.length]);
      return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
    });
    const r = await applySilentState(model, plan);

    expect([...r.unreadNodes], "the node the caller may not treat as read").toEqual(["bus.fx1"]);
    // Named by the head, or — where the head sampled still at both ends of an attempt — by the control
    // package's check, which found it naming the other effect under a value.
    expect(r.errors.join(" "), "and the failure names the head").toMatch(/EFFECT TYPE|effect-mismatch/);
    // The positive control: every other node still landed.
    expect(r.applied).toBeGreaterThan(0);
  });

  // An array value the control package refuses under a type that held still is the node's own failure: the read
  // takes no other attempt, and the refusal is what it reports.
  it("fails the node at once when its array is refused under a type that held still", async () => {
    const plan = defaultPlan("URX44V");
    const table = deviceTableFor(plan);
    table.set("681:0:12", 99); // REV-X Room Size, past its last value
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) =>
      Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y)),
    );
    const r = await applySilentState(model, plan);

    expect([...r.unreadNodes]).toEqual(["bus.fx1"]);
    expect(r.errors.join(" "), "the refusal, at its address").toContain("681:0:12");
    expect(r.errors.join(" ")).not.toMatch(/did not hold still/);
    expect(
      vi.mocked(vdGet).mock.calls.filter((c) => c[0] === 681 && c[2] === 12),
      "one attempt",
    ).toHaveLength(1);
  });

  // A family read is one TRANSACTION. An attempt the unit moved a head under is discarded,
  // and a discarded attempt that has already written leaves the layout it was read in behind
  // — filed under keys that layout owns, which is the dormant family's own namespace.
  it("leaves nothing behind from an attempt the head moved under", async () => {
    const plan = defaultPlan("URX44V");
    const delay = fxEffectTypes(0).find((o) => o.family === "delay")!;
    const hpf = fxParams(0).find((d) => d.key === "revxHpf")!;
    const KEPT = 33;
    plan.nodeParams["bus.fx1"]!.fxEffect!.params![hpf.key] = KEPT;
    const table = deviceTableFor(plan);
    // The array answers the delay's own value at that slot, which is what the discarded
    // attempt would file under the Rev-X key.
    table.set(`681:0:${hpf.slot}`, 110);
    let flips = 1;
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      if (paramId === 681 && flips > 0) {
        flips--;
        moveHead(table, "679:0:0", delay.value); // the panel, inside the first attempt
      }
      return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
    });
    const r = await applySilentState(model, plan);

    expect(r.errors, "the retry settled it").toEqual([]);
    const fx = plan.nodeParams["bus.fx1"]?.fxEffect;
    expect(fx?.type, "the unit's own type, from the attempt that held").toBe(delay.value);
    expect(fx?.params?.[hpf.key], "and the dormant family untouched by the discarded one").toBe(KEPT);
  });

  // …and when neither attempt holds, the family is left exactly as it was: the caller ends
  // the session on `unreadNodes`, and what is on screen must not already carry the values
  // that failure is about.
  it("leaves the family unchanged when no attempt holds", async () => {
    const plan = defaultPlan("URX44V");
    const delay = fxEffectTypes(0).find((o) => o.family === "delay")!;
    const before = structuredClone(plan.nodeParams["bus.fx1"]);
    const table = deviceTableFor(plan);
    const types = [delay.value, plan.nodeParams["bus.fx1"]!.fxEffect!.type!];
    let i = 0;
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      if (paramId === 679) return Promise.resolve(types[i++ % types.length]);
      return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
    });
    const r = await applySilentState(model, plan);

    expect([...r.unreadNodes]).toEqual(["bus.fx1"]);
    expect(plan.nodeParams["bus.fx1"], "not one value of it moved").toEqual(before);
  });

  // Slots 1 and 2 of the effect array are asked for NOWHERE. No control of the unit's own
  // reaches either, so the app neither writes nor reads them, and a read that carried one back
  // would put plan state behind a value no surface shows and no command sends. Asked of the
  // addresses the park actually requests, as an EQUALITY with the held type's descriptor slots,
  // for every type either channel offers: a run that requested nothing from these arrays fails
  // it, and so does one extra slot.
  it("asks the effect array for the held type's descriptor slots and nothing else", async () => {
    for (const [fxIndex, arrId, node] of [
      [0, 681, "bus.fx1"],
      [1, 685, "bus.fx2"],
    ] as const) {
      for (const opt of fxEffectTypes(fxIndex)) {
        const plan = defaultPlan("URX44V");
        plan.nodeParams[node] = { ...plan.nodeParams[node], fxEffect: { type: opt.value } };
        vi.mocked(vdGet).mockClear();
        mockVdGetFrom(deviceTableFor(plan));
        await applySilentState(model, plan);
        expect(plan.nodeParams[node]!.fxEffect!.type, `${node} ${opt.label}: the park held the type`).toBe(opt.value);
        const asked = [
          ...new Set(
            vi
              .mocked(vdGet)
              .mock.calls.filter(([id]) => id === arrId)
              .map(([, , y]) => y),
          ),
        ].sort((a, b) => a - b);
        const laidOut = fxParams(opt.value)
          .map((d) => d.slot)
          .sort((a, b) => a - b);
        expect(laidOut.length, `${node} ${opt.label}: the type lays out no slot`).toBeGreaterThan(0);
        expect(asked, `${node} ${opt.label}`).toEqual(laidOut);
      }
    }
  });

  // The layout rule reaches the addresses a HEAD lays out, and no further. The insert-FX
  // bypass is its own param, not an engine slot, so the selector moving on the panel leaves
  // it meaning what it always did — and the guard that keeps an unsent edit is the whole of
  // what stops the app writing its own back over the operator's.
  it("keeps an unsent insert-FX bypass when the unit's selector moved", async () => {
    const plan = defaultPlan("URX44V");
    const was = plan.nodeParams["bus.stereo"];
    plan.nodeParams["bus.stereo"] = { ...was, insertFx: 1792, insertFxOn: true };
    const table = deviceTableFor(plan);
    const ifx = insertFxControl(model, "bus.stereo")!;
    moveHead(table, `${ifx.param}:0:${ifx.instances[0]}`, 1793); // the panel chose another effect
    plan.nodeParams["bus.stereo"] = { ...plan.nodeParams["bus.stereo"], insertFxOn: false };

    mockVdGetFrom(table);
    await applySilentState(model, plan, undefined, undefined, (id) => id !== ifx.param);

    expect(plan.nodeParams["bus.stereo"]?.insertFx, "the unit's own selector").toBe(1793);
    expect(plan.nodeParams["bus.stereo"]?.insertFxOn, "and the operator's own bypass edit").toBe(false);
  });

  // A head that is back where it started says nothing about what happened in between. The
  // values are read one address at a time, so a selector taken to another effect and back
  // inside that run leaves the two readings of it equal while the raws between them came off
  // the OTHER layout — and they are then filed under the keys of the one the unit ended on.
  // Both readers, and both callers, since the four share one helper.
  it.each([
    ["the silent park", (plan: Plan) => applySilentState(model, plan)],
    ["a full device read", (plan: Plan) => applyDeviceState(model, plan)],
  ])("refuses an FX array whose type went away and came back during %s", async (_name, read) => {
    const plan = defaultPlan("URX44V");
    const time = fxParams(0).find((d) => d.key === "reverbTime")!;
    const table = deviceTableFor(plan);
    const STEADY = table.get(`681:0:${time.slot}`)!;
    // Another stop, which the read takes as a value of this layout: the control package refuses a raw the
    // layout has no value for outright, and the excursion is about a value it does have.
    const DURING = STEADY > 30 ? STEADY - 17 : STEADY + 17;
    // One pass' worth of array reads answers the OTHER layout's value at Reverb Time while both readings
    // of the head answer the type the unit started and ended on.
    const perPass = fxParams(0).length;
    let arrayReads = 0;
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      if (paramId === 681 && ++arrayReads <= perPass && y === time.slot) return Promise.resolve(DURING);
      return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
    });
    const r = await read(plan);

    expect(r.errors).toEqual([]);
    expect(
      plan.nodeParams["bus.fx1"]?.fxEffect?.params?.[time.key],
      "the value the unit held either side of the excursion",
    ).toBe(STEADY);
  });

  // …and the pair is compared on the VALUES, not on the head alone. With the excursion in the
  // SECOND reading rather than the first, a rule that pairs two readings by their head takes
  // the dirty one — it is the later of the two, and the later one is what gets applied.
  it.each([
    ["the silent park", (plan: Plan) => applySilentState(model, plan)],
    ["a full device read", (plan: Plan) => applyDeviceState(model, plan)],
  ])("pairs two readings by what they saw, not by the head alone, during %s", async (_name, read) => {
    const plan = defaultPlan("URX44V");
    const time = fxParams(0).find((d) => d.key === "reverbTime")!;
    const table = deviceTableFor(plan);
    const STEADY = table.get(`681:0:${time.slot}`)!;
    // Another stop of this layout, as above.
    const DURING = STEADY > 30 ? STEADY - 21 : STEADY + 21;
    // The first reading is clean; the excursion lands inside the second, at Reverb Time.
    // Every descriptor slot, and nothing else.
    const perPass = fxParams(0).length;
    let arrayReads = 0;
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      if (paramId === 681) {
        arrayReads++;
        if (arrayReads > perPass && arrayReads <= perPass * 2 && y === time.slot) return Promise.resolve(DURING);
      }
      return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
    });
    const r = await read(plan);

    expect(r.errors).toEqual([]);
    expect(plan.nodeParams["bus.fx1"]?.fxEffect?.params?.[time.key], "the value two agreeing readings saw").toBe(
      STEADY,
    );
  });

  it.each([
    ["the silent park", (plan: Plan) => applySilentState(model, plan)],
    ["a full device read", (plan: Plan) => applyDeviceState(model, plan)],
  ])("refuses an insert-FX engine whose selector went away and came back during %s", async (_name, read) => {
    const plan = defaultPlan("URX44V");
    const was = plan.nodeParams["bus.stereo"];
    plan.nodeParams["bus.stereo"] = { ...was, insertFx: 1792, insertFxOn: true, insertFxParams: { "mbc:14": 97 } };
    const table = deviceTableFor(plan);
    const ifx = insertFxControl(model, "bus.stereo")!;
    const engine = 693;
    const STEADY = table.get(`${engine}:0:14`)!;
    // Another threshold, which the read takes as a value of this layout (as for the FX array above).
    const DURING = STEADY + 13;
    const perPass = insertFxReadableSlots("mbc").length;
    let engineReads = 0;
    vi.mocked(vdGet).mockImplementation((paramId: number, x: number, y: number) => {
      if (paramId === engine && ++engineReads <= perPass && y === 14) return Promise.resolve(DURING);
      return Promise.resolve(table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y));
    });
    const r = await read(plan);

    expect(r.errors).toEqual([]);
    expect(plan.nodeParams["bus.stereo"]?.insertFx, "the selector either side of the excursion").toBe(1792);
    expect(plan.nodeParams["bus.stereo"]?.insertFxParams?.["14"], "and the value that family really held").toBe(STEADY);
    void ifx;
  });

  it("takes a value the unit moved with nothing announced", async () => {
    const plan = defaultPlan("URX44V");
    const hpf = fxParams(0).find((d) => d.key === "revxHpf")!;
    const before = plan.nodeParams["bus.fx1"]?.fxEffect?.params?.[hpf.key];
    expect(before, "the premise: the plan holds the factory value").toBe(hpf.def);

    const table = deviceTableFor(plan);
    table.set(`681:0:${hpf.slot}`, 30); // the hand on the unit; no notify exists for it
    mockVdGetFrom(table);
    const r = await applySilentState(model, plan);

    expect(r.errors).toEqual([]);
    expect(plan.nodeParams["bus.fx1"]?.fxEffect?.params?.[hpf.key]).toBe(30);
  });

  // The converge's own head nodes. The head write made the unit reset that node's
  // dependents and the converge is what puts them back, so what a read there would find is
  // the reset value — adopted, it becomes the plan's, and the restore never goes out.
  // Every OTHER node in the scope is untouched by that head and still read.
  it("leaves a family named in exclude unread", async () => {
    const plan = defaultPlan("URX44V");
    const exclude = new Set([silentKey("fx", "bus.fx1"), silentKey("dGain", "in.aux"), silentKey("insertFx", "ch1")]);
    const seen = new Set(await parkedAddrs(plan, { exclude }));
    const read = (id: number): boolean => [...seen].some((a) => a.startsWith(`${id}:`));
    const ifx = insertFxControl(model, "ch1")!;
    const otherIfx = insertFxControl(model, "ch2")!;
    // One per family, since the three are separate passes and each has its own guard.
    expect(read(679), "FX1's effect type").toBe(false);
    expect(read(681), "FX1's engine array").toBe(false);
    expect(read(D_GAIN_SOURCES["in.aux"].id), "AUX's D.Gain").toBe(false);
    expect(seen.has(`${ifx.param}:0:${ifx.instances[0]}`), "CH 1's insert-FX selector").toBe(false);
    // The positive control, one per family: an emptiness assertion is also satisfied by a
    // park that read nothing at all, or by one `exclude` emptied.
    expect(read(685), "FX2's engine array, which no head named").toBe(true);
    expect(read(D_GAIN_SOURCES["in.usbmain_a"].id), "USB MAIN A's D.Gain").toBe(true);
    expect(seen.has(`${otherIfx.param}:0:${otherIfx.instances[0]}`), "CH 2's selector").toBe(true);
  });

  // The reason the key carries a family and not just a node. A converge head and a family it
  // does not reset share a node — a channel has a COMP/EQ type and an insert effect, an FX
  // channel could hold either — so a node-wide exclusion took a family the head never
  // touched out of the park, and the converge then sent the plan's copy of it.
  it("keeps the other families of an excluded node parked", async () => {
    const plan = defaultPlan("URX44V");
    const ifx = insertFxControl(model, "ch1")!;
    const seen = new Set(await parkedAddrs(plan, { exclude: new Set([silentKey("insertFx", "ch1")]) }));
    expect(seen.has(`${ifx.param}:0:${ifx.instances[0]}`), "CH 1's insert FX, which the head reset").toBe(false);
    // Nothing else of CH 1's is the head's, and CH 1 carries no other silent family — so the
    // reading that separates the two exclusions is the FX channel's, whose own type head is
    // not this one.
    expect(
      [...seen].some((a) => a.startsWith("681:")),
      "FX1's array, which this head never touched",
    ).toBe(true);
  });

  // `only` is the other half of the same scope: the EFFECT TYPE park names one channel's
  // effect family, since that is the one thing the type write is about to replace.
  it("reads only the family `only` names", async () => {
    const plan = defaultPlan("URX44V");
    const seen = new Set(await parkedAddrs(plan, { only: new Set([silentKey("fx", "bus.fx1")]) }));
    const read = (id: number): boolean => [...seen].some((a) => a.startsWith(`${id}:`));
    expect(read(681), "FX1's engine array").toBe(true);
    expect(read(685), "FX2's, which it did not name").toBe(false);
    expect(read(D_GAIN_SOURCES["in.aux"].id), "and no D.Gain").toBe(false);
  });

  // What the caller acts on when a read fails: the park's own completeness check reads
  // `unreadNodes`, and a session ends rather than letting the write behind it replace
  // values nobody confirmed. The three families are three separate passes with three
  // separate catches, so one family's recording says nothing about the other two — and a
  // park that recorded nothing would look exactly like one that found nothing to change.
  //
  // The insert-FX selector is why the refusal is per INSTANCE: one param id carries every
  // mono channel, so refusing the id alone fails four nodes and says nothing about which
  // pass recorded them.
  it.each([
    ["the FX effect arrays", 681, null, "bus.fx1"],
    [
      "the insert-FX engine arrays",
      insertFxControl(model, "ch1")!.param,
      insertFxControl(model, "ch1")!.instances[0]!,
      "ch1",
    ],
    ["D.Gain", D_GAIN_SOURCES["in.aux"].id, null, "in.aux"],
  ])("names the node whose read of %s failed", async (_family, paramId, instance, nodeId) => {
    const plan = defaultPlan("URX44V");
    const table = deviceTableFor(plan);
    vi.mocked(vdGet).mockImplementation((id: number, x: number, y: number) => {
      if (id === paramId && (instance === null || y === instance)) throw new Error("device-lost");
      return Promise.resolve(table.get(`${id}:${x}:${y}`) ?? unwrittenRaw(id, x, y));
    });

    const r = await applySilentState(model, plan);
    expect([...r.unreadNodes], "the node the caller may not treat as read").toEqual([nodeId]);
    expect(r.errors.join(" "), "and the failure says which node it was").toContain(
      model.nodes.find((n) => n.id === nodeId)!.label,
    );
    // Once. A node whose layout head is what could not be read is left alone rather than
    // asked again by the family pass behind it, which has no head to read it against.
    expect(r.errors, "named once").toHaveLength(1);
    // The positive control: the other two families still landed, so what the assertions
    // above describe is one failed pass rather than a park that read nothing at all.
    expect(r.applied, "every other node this park attempted").toBeGreaterThan(0);
  });
});

// A settings file answers raw values of its own, which the read decodes with the control
// package's codec as it decodes the unit's: one the codec refuses fails that node's read.
describe("applySourceState and the input stage", () => {
  it("fails the read of a node whose input gain the package's codec refuses", async () => {
    const plan = defaultPlan("URX44V");
    const table = deviceTableFor(plan);
    table.set(`${PARAMS.HA_GAIN.id}:0:0`, 7100);
    const source = {
      get: async (paramId: number, x: number, y: number) =>
        table.get(`${paramId}:${x}:${y}`) ?? unwrittenRaw(paramId, x, y),
      getStr: async () => "",
    };

    const result = await applySourceState(model, plan, source);

    expect(result.unreadNodes.has("in.micline_1_2")).toBe(true);
    expect(result.errors.join("\n")).toContain(`broker-bad-response: ${PARAMS.HA_GAIN.id}:0:0`);
  });
});

// The basic channel controls are read through the control package, whose codec is strict: a raw it
// reads as an invalid response fails that channel's read, where the router clamped, defaulted or
// cleared it.
describe("applyDeviceState and the basic channel controls", () => {
  const read = async (edit: (table: Map<string, number>) => void) => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const table = deviceTableFor(plan);
    edit(table);
    mockVdGetFrom(table);
    const target = emptyPlan("URX44V");
    return { target, result: await applyDeviceState(model, target) };
  };

  it.each([
    ["a stereo channel's Rec Point at a stage it has no such", PARAMS.REC_POINT_STEREO.id, 0, 0, "ch_5_6"],
    ["a channel's ON at a value no switch holds", PARAMS.CH_ON.id, 1, 2, "ch2"],
    ["a fader above +10 dB", PARAMS.CH_FADER.id, 0, 1001, "ch1"],
    ["a pan past ±63", PARAMS.CH_PAN.id, 2, 64, "ch3"],
    ["a polarity at a value no switch holds", PARAMS.PHASE.id, 3, 2, "ch4"],
  ])("fails the channel's read on %s", async (_, paramId, y, raw, node) => {
    const { result } = await read((t) => t.set(`${paramId}:0:${y}`, raw));
    expect(result.errors).toEqual([expect.stringContaining(`broker-bad-response: ${paramId}:0:${y}`)]);
    expect([...result.unreadNodes]).toEqual([node]);
  });

  it("reads a fader at -inf as the -inf notch", async () => {
    const { target, result } = await read((t) => t.set(`${PARAMS.CH_FADER.id}:0:0`, VD_LEVEL_OFF));
    expect(result.errors).toEqual([]);
    const main = target.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in");
    expect(main?.params?.level).toBe(LEVEL_OFF_DB);
  });

  // A bus's colour as well, read through the control package as the router's own write of it stays a
  // raw write (a MIX's, at both instances).
  it("fails a channel's or a bus's colour read on an index outside the palette", async () => {
    const { result } = await read((t) => {
      t.set(`${PARAMS.CH_COLOR.id}:0:1`, 11);
      t.set(`${PARAMS.MIX_COLOR.id}:0:0`, 11);
    });
    expect(result.errors).toEqual([
      expect.stringContaining(`broker-bad-response: ${PARAMS.CH_COLOR.id}:0:1`),
      expect.stringContaining(`broker-bad-response: ${PARAMS.MIX_COLOR.id}:0:0`),
    ]);
    // A colour is an annotation: its failure does not mark the channel's body unread.
    expect([...result.unreadNodes]).toEqual([]);
  });
});

// The sends and the bus controls are read through the control package as well, strictly: a raw it
// reads as an invalid response fails the read. A send's or TO ST's failure leaves its source unread
// (the MIX for TO ST), and a MONITOR's ON or level leaves the whole MONITOR unread.
describe("applyDeviceState and the sends and bus controls", () => {
  const read = async (edit: (table: Map<string, number>) => void) => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const table = deviceTableFor(plan);
    edit(table);
    mockVdGetFrom(table);
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    return { target, result: await applyDeviceState(model, target) };
  };
  const send = sendControl(model, "ch1", "bus.mix1")!;
  const fxSend = sendControl(model, "bus.fx1", "bus.mix2")!;
  const fxBusSend = sendControl(model, "ch_5_6", "bus.fx2")!;

  it.each([
    ["a send's level above +10 dB", send.level[0]!, send.y, 1001, "ch1"],
    ["a send's ON at a value no switch holds", send.on[0]!, send.y, 2, "ch1"],
    ["a send's pan past ±63", send.pan[0]!, send.y, 64, "ch1"],
    ["a send's tap at a value no switch holds", send.tap, send.y, 2, "ch1"],
    ["an FX channel's send level above +10 dB", fxSend.level[0]!, fxSend.y, 1001, "bus.fx1"],
    ["a send into an FX bus above +10 dB", fxBusSend.level[0]!, fxBusSend.y, 1001, "ch_5_6"],
    ["a MIX's TO ST at a value no switch holds", PARAMS.TO_ST.id, MIX_FADER_INSTANCES["bus.mix2"]![0]!, 2, "bus.mix2"],
    ["a STEREO master fader above +10 dB", PARAMS.STEREO_MASTER_FADER.id, 0, 1001, "bus.stereo"],
    ["a MIX master fader above +10 dB", PARAMS.OUT_FADER.id, 0, 1001, "bus.mix1"],
    ["a MIX balance past ±63", PARAMS.OUT_MASTER_BAL.id, 2, 64, "bus.mix2"],
    ["a MIX master ON at a value no switch holds", PARAMS.OUT_MASTER_ON.id, 0, 2, "bus.mix1"],
    ["a MIX's BUS Type off its menu", PARAMS.BUS_TYPE.id, 0, 2, "bus.mix1"],
    ["a MIX's Pan Link at a value no switch holds", PARAMS.PAN_LINK.id, 2, 2, "bus.mix2"],
    ["an FX return fader above +10 dB", PARAMS.FX_CHANNEL_FADER.id, 0, 1001, "bus.fx1"],
    ["a MONITOR's ON at a value no switch holds", PARAMS.MONITOR_ON.id, 0, 2, "bus.mon1"],
    ["a MONITOR's level above +10 dB", PARAMS.MONITOR_LEVEL.id, 1, 1001, "bus.mon2"],
  ] as const)("fails the read on %s", async (_, paramId, y, raw, node) => {
    const { result } = await read((t) => t.set(`${paramId}:0:${y}`, raw));
    expect(result.errors).toEqual([expect.stringContaining(`broker-bad-response: ${paramId}:0:${y}`)]);
    expect([...result.unreadNodes]).toEqual([node]);
  });

  // The rest of a MONITOR is not taken behind its refused ON: the read leaves the node as it was.
  it("takes nothing of a MONITOR whose ON the package refuses", async () => {
    const { target } = await read((t) => {
      t.set(`${PARAMS.MONITOR_ON.id}:0:0`, 2);
      t.set(`${PARAMS.MONITOR_MONO.id}:0:0`, 1);
    });
    expect(target.nodeParams["bus.mon1"]?.mono).not.toBe(true);
  });
});

// A frequency the unit holds between whole Hz — written there over the link — is read as it is held, at the
// oscillator and at a PEQ band of a channel and of an output bus, so a write that leaves it unedited sends it back.
describe("applyDeviceState and a frequency held between whole Hz", () => {
  it.each([
    ["the oscillator", "bus.osc", "OSC_FREQ"],
    ["a channel's PEQ band", "ch1", "EQ_BAND_FREQ"],
    ["an output bus's PEQ band", "bus.mix2", "EQ_BAND_FREQ"],
  ] as const)("keeps %s at the 0.1 Hz the unit holds", async (_, node, name) => {
    const plan = defaultPlan("URX44V");
    const table = deviceTableFor(plan);
    const at = planToCommands(model, plan).find((c) => c.node === node && c.name === name)!;
    expect(at, "the premise: the plan sends that frequency").toBeDefined();
    table.set(`${at.paramId}:${at.x}:${at.y}`, 10004);
    mockVdGetFrom(table);
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    const result = await applyDeviceState(model, target);
    expect(result.errors).toEqual([]);
    const sent = planToCommands(model, target).find((c) => c.paramId === at.paramId && c.x === at.x && c.y === at.y)!;
    expect(sent.vdValue).toBe(10004);
  });
});

// The outputs are read through the control package too, strictly: an output bus's EQ Type, EQ ON, PEQ
// bands and 1-knob leave the bus unread on a raw the package reads as an invalid response, a delay
// value STREAMING, and a MONITOR's MONO, CUE interrupt or PHONES level the whole MONITOR.
describe("applyDeviceState and the outputs", () => {
  const read = async (edit: (table: Map<string, number>) => void) => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const table = deviceTableFor(plan);
    edit(table);
    mockVdGetFrom(table);
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    return { target, result: await applyDeviceState(model, target) };
  };
  const stereoLow = outputEq("bus.stereo")!.bands[0]!;
  const mixLow = outputEq("bus.mix2")!.bands[0]!;
  const mixKnob = eqOneKnob(model, "bus.mix1", 0)!;
  const stereoKnob = eqOneKnob(model, "bus.stereo", 0)!;

  it("reads a unit nothing wrote with every output node taken", async () => {
    const { result, target } = await read(() => {});
    expect(result.errors).toEqual([]);
    expect([...result.unreadNodes]).toEqual([]);
    expect(target.nodeParams["bus.stream"]?.delay?.time).toBe(1);
    expect(target.nodeParams["bus.mix1"]?.eqBands?.[0]?.q).toBe(0.71);
  });

  it.each([
    ["STEREO's EQ ON at a value no switch holds", PARAMS.STEREO_EQ_ON.id, 0, 2, "bus.stereo"],
    ["a MIX's EQ Type off its menu", PARAMS.OUT_EQ_TYPE.id, 0, 1, "bus.mix1"],
    ["a PEQ band's Q of 0", stereoLow.q, 0, 0, "bus.stereo"],
    ["a MIX's PEQ band frequency below 20 Hz", mixLow.freq, 2, 199, "bus.mix2"],
    ["a MIX's LOW band type off its menu", mixLow.type!, 2, 3, "bus.mix2"],
    ["a MIX's 1-knob level past 100 %", mixKnob.level, 0, 101, "bus.mix1"],
    ["STEREO's 1-knob type off its menu", stereoKnob.type, 0, 3, "bus.stereo"],
    ["the STREAMING delay time of 0", PARAMS.STREAM_DELAY_TIME.id, 0, 0, "bus.stream"],
    ["the STREAMING delay frame rate off its menu", PARAMS.STREAM_DELAY_FRAME_RATE.id, 0, 8, "bus.stream"],
    ["a MONITOR's MONO at a value no switch holds", PARAMS.MONITOR_MONO.id, 0, 2, "bus.mon1"],
    ["a MONITOR's CUE interrupt at a value no switch holds", PARAMS.MONITOR_CUE_INTERRUPT.id, 1, 2, "bus.mon2"],
    ["a PHONES level above 10", PARAMS.PHONES_LEVEL.id, 1, 101, "bus.mon2"],
    ["a MIX's GEQ Link off its menu", PARAMS.OUT_GEQ_LINK.id, 0, 3, "bus.mix1"],
    ["STEREO's [GEQ] button at a value no switch holds", PARAMS.STEREO_GEQ_ON.id, 1, 2, "bus.stereo"],
    ["a MIX's GEQ Limit off its menu", PARAMS.OUT_GEQ_LIMIT.id, 3, 4, "bus.mix2"],
    ["a MIX's GEQ band gain above +15 dB", PARAMS.OUT_GEQ_BAND.id + 30, 1, 1501, "bus.mix1"],
  ] as const)("fails the read on %s", async (_, paramId, y, raw, node) => {
    const { result } = await read((t) => t.set(`${paramId}:0:${y}`, raw));
    expect(result.errors).toEqual([expect.stringContaining(`broker-bad-response: ${paramId}:0:${y}`)]);
    expect([...result.unreadNodes]).toEqual([node]);
  });

  // The rest of a MONITOR is not taken behind its refused PHONES level, its ON and level included.
  it("takes nothing of a MONITOR whose PHONES level the package refuses", async () => {
    const { target } = await read((t) => {
      t.set(`${PARAMS.PHONES_LEVEL.id}:0:0`, 101);
      t.set(`${PARAMS.MONITOR_MONO.id}:0:0`, 1);
      t.set(`${PARAMS.MONITOR_LEVEL.id}:0:0`, -600);
    });
    expect(target.nodeParams["bus.mon1"]?.mono).not.toBe(true);
    expect(target.nodeParams["bus.mon1"]?.level).not.toBe(-6);
  });

  // STEREO's bands sit on x of one parameter; the read takes each as its band, the ones the write never sends included.
  it("fails the read on a STEREO GEQ band below -24 dB, and takes one the unit holds off the 0.5 dB step", async () => {
    const refused = await read((t) => t.set(`${PARAMS.STEREO_GEQ_BAND.id}:30:1`, -2401));
    expect(refused.result.errors).toEqual([
      expect.stringContaining(`broker-bad-response: ${PARAMS.STEREO_GEQ_BAND.id}:30:1`),
    ]);
    expect([...refused.result.unreadNodes]).toEqual(["bus.stereo"]);
    const { result, target } = await read((t) => t.set(`${PARAMS.STEREO_GEQ_BAND.id}:30:1`, 25));
    expect(result.errors).toEqual([]);
    expect(target.nodeParams["bus.stereo"]?.geq?.sides?.[1]?.bands?.[30]?.gain).toBe(0.25);
  });

  // A MIX's second instance is the unit's own: a read takes the first alone, whatever the second holds.
  it("reads a MIX's EQ at its first instance only", async () => {
    const { result, target } = await read((t) => {
      t.set(`${PARAMS.OUT_EQ_ON.id}:0:1`, 2);
      t.set(`${mixKnob.level}:0:1`, 101);
      t.set(`${PARAMS.OUT_EQ_ON.id}:0:0`, 0);
    });
    expect(result.errors).toEqual([]);
    expect(target.nodeParams["bus.mix1"]?.eqOn).toBe(false);
  });
});

// The oscillator is read through the control package too, strictly: a generator value it reads as
// an invalid response leaves the oscillator unread; an assign switch it refuses is reported and leaves
// the plan's wire, as a failed assign read always has.
describe("applyDeviceState and the oscillator", () => {
  const read = async (edit: (table: Map<string, number>) => void) => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const table = deviceTableFor(plan);
    edit(table);
    mockVdGetFrom(table);
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    return { target, result: await applyDeviceState(model, target) };
  };

  it("reads a unit nothing wrote with the oscillator taken", async () => {
    const { result, target } = await read(() => {});
    expect(result.errors).toEqual([]);
    expect([...result.unreadNodes]).toEqual([]);
    expect(target.nodeParams["bus.osc"]?.osc).toMatchObject({ freq: 1000, width: 0.1, interval: 1 });
  });

  it.each([
    ["its ON at a value no switch holds", PARAMS.OSC_ON.id, 2],
    ["its level below -96 dB", PARAMS.OSC_LEVEL.id, -9700],
    ["its mode off its menu", PARAMS.OSC_MODE.id, 3],
    ["its frequency below 20 Hz", PARAMS.OSC_FREQ.id, 199],
    ["its burst width of 0", PARAMS.OSC_BURST_WIDTH.id, 0],
    ["its burst interval past 30 s", PARAMS.OSC_BURST_INTERVAL.id, 31],
  ] as const)("fails the read on %s", async (_, paramId, raw) => {
    const { result } = await read((t) => t.set(`${paramId}:0:0`, raw));
    expect(result.errors).toEqual([expect.stringContaining(`broker-bad-response: ${paramId}:0:0`)]);
    expect([...result.unreadNodes]).toEqual(["bus.osc"]);
  });

  it("reports an assign switch the package refuses and keeps the plan's wire", async () => {
    const { result } = await read((t) => t.set(`${PARAMS.OSC_ASSIGN_MIX.id}:0:3`, 2));
    expect(result.errors).toEqual([expect.stringContaining(`broker-bad-response: ${PARAMS.OSC_ASSIGN_MIX.id}:0:3`)]);
    expect([...result.unreadNodes]).toEqual([]);
  });
});

// The microSD recorder's Track Count is read through the control package, strictly: a raw outside the
// unit's counts leaves the SD Rec header, which holds nothing else, unread.
describe("applyDeviceState and the recorder's Track Count", () => {
  const read = async (raw: number | undefined) => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const table = deviceTableFor(plan);
    if (raw !== undefined) table.set(`${PARAMS.SD_REC_TRACK_COUNT.id}:0:0`, raw);
    mockVdGetFrom(table);
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    target.nodeParams["out.sdrec"] = { sdRecTrackCount: 6 };
    return { target, result: await applyDeviceState(model, target) };
  };

  it("reads a raw the unit holds in tracks", async () => {
    const { result, target } = await read(4);
    expect(result.errors).toEqual([]);
    expect(target.nodeParams["out.sdrec"]?.sdRecTrackCount).toBe(8);
    expect([...result.unreadNodes]).toEqual([]);
  });

  // Outside a scene: the Scene only scope does not read it, so a count the unit holds outside its counts fails nothing.
  it("reads no Track Count under the Scene only scope, holding the plan's count", async () => {
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    const table = deviceTableFor(plan);
    table.set(`${PARAMS.SD_REC_TRACK_COUNT.id}:0:0`, 0);
    mockVdGetFrom(table);
    const target = emptyPlan("URX44V");
    ensureFixedConnections(model, target);
    target.nodeParams["out.sdrec"] = { sdRecTrackCount: 6 };
    const result = await applyDeviceState(model, target, undefined, undefined, undefined, false, true);
    expect(result.errors).toEqual([]);
    expect([...result.unreadNodes]).toEqual([]);
    expect(target.nodeParams["out.sdrec"]?.sdRecTrackCount).toBe(6);
    expect(vi.mocked(vdGet).mock.calls.some(([id]) => id === PARAMS.SD_REC_TRACK_COUNT.id)).toBe(false);
  });

  it.each([0, 9])("leaves the SD Rec header unread on raw %i, holding the plan's count", async (raw) => {
    const { result, target } = await read(raw);
    expect(result.errors).toEqual([
      expect.stringContaining(`broker-bad-response: ${PARAMS.SD_REC_TRACK_COUNT.id}:0:0`),
    ]);
    expect([...result.unreadNodes]).toEqual(["out.sdrec"]);
    expect(target.nodeParams["out.sdrec"]?.sdRecTrackCount).toBe(6);
  });
});

// The base curve is the unit's: the plan takes it from a read while the knob is on, in a key of
// its own, and a read that finds the knob off leaves the node holding none.
describe("applyDeviceState: the EQ 1-knob's base curve", () => {
  const base = { low: -6, lowMid: -4, highMid: 4, high: 6 };
  const ids = ["ch3", "ch_5_6", "bus.stereo", "bus.mix1"];

  it("reads the base into its own key while the knob is on, on a channel and on a bus", async () => {
    const source = emptyPlan("URX44V");
    ensureFixedConnections(model, source);
    for (const id of ids)
      source.nodeParams[id] = {
        ...source.nodeParams[id],
        eqOneKnob: { on: true, type: 0, level: 50 },
        eqOneKnobBase: base,
      };
    mockVdGetFrom(deviceTableFor(source));
    const target = emptyPlan("URX44V");
    await applyDeviceState(model, target);
    for (const id of ids) {
      expect(target.nodeParams[id].eqOneKnobBase, id).toEqual(base);
      expect(target.nodeParams[id].eqOneKnob, id).toEqual({ on: true, type: 0, level: 50 });
    }
  });

  it("takes a held base away where the knob reads off", async () => {
    const source = emptyPlan("URX44V");
    ensureFixedConnections(model, source);
    mockVdGetFrom(deviceTableFor(source));
    const target = emptyPlan("URX44V");
    for (const id of ids) target.nodeParams[id] = { ...target.nodeParams[id], eqOneKnobBase: { low: 2 } };
    await applyDeviceState(model, target);
    for (const id of ids) {
      expect(target.nodeParams[id].eqOneKnob?.on, id).toBe(false);
      expect(Object.keys(target.nodeParams[id]), id).not.toContain("eqOneKnobBase");
    }
  });
});

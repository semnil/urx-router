import { beforeEach, describe, expect, it, vi } from "vitest";
import { getModel } from "../../models";
import { emptyPlan, ensureFixedConnections, setExclusiveConnection, type Plan } from "../plan";
import { defaultPlan } from "../../models/initial-state";

// runSelfTest drives the device through platform connect/get/set/disconnect, so
// mock those with a faithful in-memory device: vdSet stores, vdGet reads back.
// Every write and package read lands on the mocked platform (device-io.test-util.ts).
vi.mock("./device-write", async (importOriginal) =>
  (await import("./device-io.test-util")).writeThroughVdSet(await importOriginal()),
);
vi.mock("./device-read", async (importOriginal) =>
  (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
);
// The control package's Console Lock guard reads the lock and registers for its notify on the mocked platform.
vi.mock("../package-transport", async (importOriginal) =>
  (await import("./device-io.test-util")).transportOverPlatform(await importOriginal()),
);
vi.mock("../platform", async (importOriginal) => ({
  // How a stop the loss of the connection's notifications made is told apart, as the bridge says it.
  NOTIFICATIONS_LOST: (await importOriginal<typeof import("../platform")>()).NOTIFICATIONS_LOST,
  notificationsLostAbort: (await importOriginal<typeof import("../platform")>()).notificationsLostAbort,
  stoppedByNotificationsLost: (await importOriginal<typeof import("../platform")>()).stoppedByNotificationsLost,
  // And a write the page or the shell refused before sending it, as the bridge says it.
  refusedBeforeSending: (await importOriginal<typeof import("../platform")>()).refusedBeforeSending,
  // The run's lock watch also listens for that loss: a case that loses the notifications calls
  // the listener it was given.
  onNotificationsLost: vi.fn(() => () => {}),
  vdConnect: vi.fn(),
  vdDisconnect: vi.fn(),
  vdGet: vi.fn(),
  vdSet: vi.fn(),
  vdGetStr: vi.fn(),
  vdSetStr: vi.fn(),
  // The run registers for the unit's Console Lock and reads it before it writes
  // (console-lock.ts watchRun): a registration that delivers nothing unless a case drives it.
  vdParamsSubscribe: vi.fn(async () => () => {}),
  holdDeviceWrites: vi.fn(),
  WRITES_HELD: "writes-held",
}));

import {
  onNotificationsLost,
  vdConnect,
  vdDisconnect,
  vdGet,
  vdGetStr,
  vdParamsSubscribe,
  vdSet,
  vdSetStr,
} from "../platform";
import type { ParamUpdate } from "../platform";
import { deviceRead, deviceReadHeldName, deviceReadText, type HeldNameValue } from "./device-read";
import { deviceWrite } from "./device-write";
import {
  auditUnverified,
  duckerControl,
  channelControl,
  eqOneKnob,
  inputEq,
  insertFxControl,
  nameControl,
  planToCommands,
  selectableInputIds,
  UNVERIFIED_MAPPINGS,
  unverifiedAddresses,
} from "./translate";
import { planProblems } from "../plan-validate";
import { factoryRawAt } from "./processing-factory.test-util";
import {
  D_GAIN_SOURCES,
  denormalizeInsertFx,
  INSERT_FX_NONE,
  INSERT_FX_OPTIONS,
  OUTPUT_INSERT_FX_OPTIONS,
  PAN_BAL_BAL,
  PAN_BAL_PAN,
  PARAMS,
  PORT_REF_PARAM_IDS as PORT_REF_PARAMS,
  COMP_EQ_SSMCS,
  recPointOptionsFor,
  REC_POINT_DEFAULT,
} from "./params";
import { D_GAIN_MIN_DB, hpfFreqLinkWritable, PORT_REF_NONE, VD_LEVEL_OFF } from "./vd";
import { writeSettle } from "./settle";
import { ENGINE_COMPANDER_INPUT, ENGINE_GUITAR, seedInsertFxParams } from "./insert-fx-effect";
import { unwrittenText } from "./device-io.test-util";
import {
  cancelledBeforeWriting,
  floorSilent,
  formatSelfTestReport,
  IDLE_ENGINE_ON,
  idleEngineOnCommands,
  linkedPassesFor,
  passesFor,
  PASSES,
  perturbedPlan,
  restoreSelfTest,
  type PendingRestore,
  runSelfTest,
  stereoLinkedPass,
  summarizeVerdicts,
  unlinkedPassesFor,
  type SelfTestReport,
} from "./selftest";

const model = getModel("URX44V");

function populatedPlan(): Plan {
  const plan = emptyPlan("URX44V");
  ensureFixedConnections(model, plan);
  setExclusiveConnection(plan, "in.micline_1_2:out", "ch1:in", "source");
  plan.nodeParams["in.micline_1_2"] = { gainL: -8 };
  plan.nodeParams["ch1"] = { on: true, hpf: false, hpfFreq: 80 };
  plan.nodeParams["bus.stereo"] = { on: true };
  plan.connections.push({
    from: "ch1:out",
    to: "bus.mix1:in",
    kind: "send",
    params: { level: -6, pan: 0, tap: "post" },
  });
  return plan;
}

// A plan whose MONO IN pairs carry a stated link state, with the two members either
// agreeing about what a linked pair holds one of or deliberately disagreeing — one node
// value (CH ON) and one send value (the MIX1 send's ON). BOTH shapes are units that exist:
// an UNLINKED pair is free to disagree, and that is the capture the linked block has to be
// able to write, since the pair cannot hold two values at once. A LINKED one cannot, so
// `differ` there would describe no unit at all.
//
// The agreeing shape is written out rather than mirrored from the primary, so the fixture
// does not agree with the app's own mirror by construction.
function pairPlan({ linked, differ }: { linked: boolean; differ: boolean }): Plan {
  const plan = populatedPlan();
  for (const [primary, secondary] of model.channelPairs) {
    plan.nodeParams[primary] = {
      ...plan.nodeParams[primary],
      stereoLink: linked,
      panBal: linked ? PAN_BAL_BAL : PAN_BAL_PAN,
      on: true,
    };
    plan.nodeParams[secondary] = { ...plan.nodeParams[secondary], on: !differ };
    for (const [id, on] of [
      [primary, true],
      [secondary, !differ],
    ] as const) {
      const to = "bus.mix1:in";
      const from = `${id}:out`;
      const existing = plan.connections.find((c) => c.kind === "send" && c.from === from && c.to === to);
      if (existing) existing.params = { ...existing.params, on };
      else plan.connections.push({ from, to, kind: "send", params: { level: -6, pan: 0, tap: "post", on } });
    }
  }
  return plan;
}

// Faithful mock device: a value table seeded from a plan; vdSet writes, vdGet
// reads (an unset port-ref address reads the NONE sentinel, like the broker).
/** What the mock answers at an address nothing has written: a routing selector on NONE, an insert-FX
 *  selector holding no effect, an HPF frequency at the 80 Hz a unit ships with — 0 is below the
 *  knob's range, and the run does not start on a frequency the link cannot write — and 0
 *  everywhere else. */
const INSERT_FX_SELECTORS: ReadonlySet<number> = new Set([
  PARAMS.INSERT_FX.id,
  PARAMS.OUTPUT_INSERT_FX_STEREO.id,
  PARAMS.OUTPUT_INSERT_FX_MIX.id,
]);
function unwrittenAnswer(id: number, x = 0, y = 0): number {
  if (PORT_REF_PARAMS.has(id)) return PORT_REF_NONE;
  if (id === PARAMS.HPF_FREQ.id) return 800;
  // A stereo channel's Rec Point is PRE EQ or PRE FADER on the unit; 0 is no stage there.
  if (id === PARAMS.REC_POINT_STEREO.id) return REC_POINT_DEFAULT;
  // The processing addresses whose raw 0 the control package refuses hold their factory value.
  const factory = factoryRawAt(id, x, y);
  if (factory !== undefined) return factory;
  return INSERT_FX_SELECTORS.has(id) ? denormalizeInsertFx(INSERT_FX_NONE) : 0;
}

function installMockDevice(seed: Plan): Map<string, number> {
  // The unit holds every slot of the effect a selector names: it fills the engine when the effect is selected, as
  // the app's selection seeds the plan, and the control package refuses a 0 at some slots.
  seed = structuredClone(seed);
  for (const np of Object.values(seed.nodeParams))
    if (np?.insertFx !== undefined) np.insertFxParams = seedInsertFxParams(np.insertFxParams, np.insertFx).params;
  const table = new Map<string, number>();
  for (const c of planToCommands(model, seed)) table.set(`${c.paramId}:${c.x}:${c.y}`, c.vdValue);
  vi.mocked(vdConnect).mockResolvedValue({ model: "URX44V", label: "URX44V", firmware: "", epoch: 1 });
  vi.mocked(vdDisconnect).mockResolvedValue(undefined);
  vi.mocked(vdGet).mockImplementation((id, x, y) => {
    const k = `${id}:${x}:${y}`;
    return Promise.resolve(table.has(k) ? table.get(k)! : unwrittenAnswer(id, x, y));
  });
  vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
    table.set(`${id}:${x}:${y}`, v);
    return Promise.resolve();
  });
  // Names are read via the string IPC but not part of the self-test round-trip;
  // a faithful device reports no custom name (empty).
  vi.mocked(vdGetStr).mockImplementation((id) => Promise.resolve(unwrittenText(id)));
  return table;
}

// The table above answers every address independently, which no URX does: a STEREO-linked
// MONO IN pair holds ONE set of channel values between its two members. This wraps it with
// the three halves of that — while a pair's Signal Type is STEREO a write to either member
// lands on both; linking copies the PRIMARY's values onto the secondary; and either
// transition of Signal Type clears both members' insert selector and its ON, whichever of
// them was holding it.
//
// MIRRORED is a SAMPLE, not the pair's contract: the insert-FX pair plus one node value and
// one send value, which is what a case needs to reach the paths the selector alone does not.
// What a pair actually shares is `pairSharesNodeKey` in src/core/routing.ts, and a second
// copy of it here would be a list to keep in step with the unit rather than a fixture.
//
// It deliberately does not model the pan slam or the unit's own PAN/BAL=BAL on linking:
// translate emits SIGNAL_TYPE and PAN_BAL ahead of every pan, so the plan's values land on
// top of both and a round trip cannot tell them apart from a device that did neither.
function installPairLinkingDevice(seed: Plan): Map<string, number> {
  const table = installMockDevice(seed);
  const partnerY = new Map<number, number>();
  for (const [a, b] of model.channelPairs) {
    const ay = channelControl(model, a)?.y;
    const by = channelControl(model, b)?.y;
    if (ay === undefined || by === undefined) continue;
    partnerY.set(ay, by).set(by, ay);
  }
  const MIRRORED: number[] = [
    PARAMS.INSERT_FX.id,
    PARAMS.INSERT_FX_ON.id,
    PARAMS.CH_ON.id,
    PARAMS.CH_FADER.id,
    PARAMS.SEND_ON.id,
    PARAMS.SEND_LEVEL.id,
  ];
  const set = (id: number, x: number, y: number, v: number) => table.set(`${id}:${x}:${y}`, v);
  // A stereo channel's Rec Point is PRE EQ or PRE FADER on the unit; 0 is no stage there.
  const get = (id: number, x: number, y: number) =>
    table.get(`${id}:${x}:${y}`) ?? (id === PARAMS.REC_POINT_STEREO.id ? REC_POINT_DEFAULT : 0);
  vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
    const partner = partnerY.get(y);
    const linked = partner !== undefined && get(PARAMS.SIGNAL_TYPE.id, 0, y) === 1;
    if (id === PARAMS.SIGNAL_TYPE.id && partner !== undefined && get(id, x, y) !== v) {
      for (const py of [y, partner]) {
        set(PARAMS.INSERT_FX.id, 0, py, denormalizeInsertFx(INSERT_FX_NONE));
        set(PARAMS.INSERT_FX_ON.id, 0, py, 0);
      }
      // Linking copies the primary's values onto the secondary — the pair ends up holding
      // one set, and which one it is the unit decides rather than the caller.
      if (v === 1) {
        const primary = Math.min(y, partner);
        const secondary = Math.max(y, partner);
        for (const p of MIRRORED) set(p, 0, secondary, get(p, 0, primary));
      }
    }
    set(id, x, y, v);
    if (linked && MIRRORED.includes(id)) set(id, x, partner, v);
    return Promise.resolve();
  });
  return table;
}

beforeEach(() => {
  for (const m of [vdConnect, vdDisconnect, vdGet, vdSet, vdGetStr]) vi.mocked(m).mockReset();
});

// A capture that did not read STREAMING's source has nothing to put back there, so nothing in
// the run writes it — no pass, and not the restore — and the unit keeps the source it held. The
// report says so among its issues. Only that selector: the rest of a partial capture is still
// swept and restored.
// A unit can hold BAL on an unlinked pair, and taking BAL centres the pair's pans; the write
// bounds PAN/BAL to PAN there. The restore puts back what it read, so the BAL has to go out
// ahead of the pans, as the restore's own write does, and not in the write-back behind them.
describe("runSelfTest on a unit holding BAL on an unlinked pair", () => {
  it("puts the BAL back ahead of the pans it centres", async () => {
    const seed = pairPlan({ linked: false, differ: false });
    const stereo = seed.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in")!;
    stereo.params = { ...stereo.params, pan: -30 };
    const table = installMockDevice(seed);
    const y = channelControl(model, "ch1")!.y;
    const partner = channelControl(model, "ch2")!.y;
    const panAt = planToCommands(model, seed).find((c) => c.name === "CH_PAN" && c.node === "ch1")!;
    const panKey = `${panAt.paramId}:${panAt.x}:${panAt.y}`;
    table.set(`${PARAMS.PAN_BAL.id}:0:${y}`, PAN_BAL_BAL);
    const start = table.get(panKey);
    expect(start, "the premise: CH 1 is panned off centre").not.toBe(0);
    // What the unit does on taking BAL while the pair is unlinked: CH_PAN of both members to centre.
    const write = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, yy, v) => {
      await write(id, x, yy, v);
      if (id === PARAMS.PAN_BAL.id && v === PAN_BAL_BAL && (table.get(`${PARAMS.SIGNAL_TYPE.id}:0:${y}`) ?? 0) === 0)
        for (const at of [y, partner]) table.set(`${PARAMS.CH_PAN.id}:0:${at}`, 0);
    });

    const report = await runSelfTest(model, 0);
    expect(report.phase).toBe("done");
    expect(table.get(`${PARAMS.PAN_BAL.id}:0:${y}`)).toBe(PAN_BAL_BAL);
    expect(table.get(panKey)).toBe(start);
    expect(report.restored).toBe(true);
  });
});

describe("runSelfTest with STREAMING's source not captured", () => {
  const MIX1 = [(0x80000000 | 288) >>> 0, (0x80000000 | 289) >>> 0];
  const LINE = "bus.stream: source not captured, so no pass and not the restore writes it; the unit keeps its own";

  it("leaves the unit's STREAMING source as it was, and says so", async () => {
    const seed = populatedPlan();
    setExclusiveConnection(seed, "bus.mix1:out", "bus.stream:in", "source");
    const table = installMockDevice(seed);
    expect([table.get("705:0:0"), table.get("706:0:0")], "the premise: the unit is on MIX 1").toEqual(MIX1);
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      id === PARAMS.STREAM_SRC_R.id ? Promise.reject(new Error("read timeout")) : answer(id, x, y),
    );

    const report = await runSelfTest(model, 0);
    expect(report.written, "the control: the run did write").toBeGreaterThan(0);
    expect(report.phase).toBe("done");
    expect(vi.mocked(vdSet).mock.calls.filter(([id]) => id === 705 || id === 706)).toEqual([]);
    expect([table.get("705:0:0"), table.get("706:0:0")]).toEqual(MIX1);
    expect(report.errors).toContain(LINE);
    expect(formatSelfTestReport(report)).toContain(`- ${LINE}`);
  });

  it("says nothing of the kind when the capture read it", async () => {
    installMockDevice(populatedPlan());
    const report = await runSelfTest(model, 0);
    expect(report.errors).not.toContain(LINE);
    expect(report.restored).toBe(true);
  });

  // The other side of that line: a capture that did not read STREAMING's DELAY did read its
  // source, so it stays in the plan the run sweeps and restores from and is left where it is,
  // while CH 1's source is written by the passes and put back — and the issues name the failed
  // read and nothing else. A channel whose other values went unread is a run that does not
  // start at all (its strip carries heads; the partial-capture cases below).
  it("keeps the source of a node whose other values went unread", async () => {
    const seed = populatedPlan();
    setExclusiveConnection(seed, "bus.mix1:out", "bus.stream:in", "source");
    setExclusiveConnection(seed, `${selectableInputIds(model)[0]}:out`, "ch1:in", "source");
    const table = installMockDevice(seed);
    const ch1Source = planToCommands(model, seed)
      .filter((c) => c.node === "ch1" && c.name === "INPUT_SOURCE")
      .map((c) => `${c.paramId}:${c.x}:${c.y}`);
    const sources = [...ch1Source, "705:0:0", "706:0:0"];
    const held = sources.map((k) => table.get(k));
    expect(held.slice(-2), "the premise: the unit is on MIX 1").toEqual(MIX1);
    expect(ch1Source.length, "the premise: CH 1 has a source slot").toBeGreaterThan(0);
    expect(held.slice(0, -2), "the premise: CH 1 holds a source").not.toContain(PORT_REF_NONE);
    // Refuses its first read only, which is the capture's.
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    const refused = new Set<string>();
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      const k = `${id}:${x}:${y}`;
      const refuse = id === PARAMS.STREAM_DELAY_TIME.id;
      if (!refuse || refused.has(k)) return answer(id, x, y);
      refused.add(k);
      return Promise.reject(new Error("read timeout"));
    });

    const report = await runSelfTest(model, 0);
    expect(report.phase).toBe("done");
    expect(report.errors).toEqual(["STREAMING DELAY: read timeout"]);
    const writesTo = (k: string): number =>
      vi.mocked(vdSet).mock.calls.filter(([id, x, y]) => `${id}:${x}:${y}` === k).length;
    expect(
      ch1Source.filter((k) => writesTo(k) === 0),
      "every CH 1 source slot is swept",
    ).toEqual([]);
    expect(sources.map((k) => table.get(k))).toEqual(held);
  });
});

// A read the capture could not make leaves the captured plan's default at that address — no
// source on a selector, unity on a fader, -inf on a send — and the restore converges the unit
// onto it. So those addresses are read again before the sweep and the unit's own value is
// written back after the restore; one that cannot be read then is a run that does not start.
// Clip Safe OFF landing together with an A.Gain write puts that A.Gain back. With no channel
// reading the jacks, the restore writes both back itself, after the converging write, and the
// OFF has to wait for the A.Gain's announcement there as everywhere else.
describe("runSelfTest writing back a jack no channel reads", () => {
  it("writes each Clip Safe OFF only once the same jack's A.Gain is announced", async () => {
    const seed = defaultPlan("URX44V");
    seed.connections = seed.connections.filter((c) => !c.from.startsWith("in.micline"));
    installMockDevice(seed);
    const store = vi.mocked(vdSet).getMockImplementation()!;
    // Each write is announced 5 ms after it is acked; a Clip Safe OFF records whether the
    // A.Gain it follows on its jack had been announced by then.
    const announced = new Set<number>();
    const offs: Array<{ y: number; gainAnnounced: boolean }> = [];
    vi.mocked(vdSet).mockImplementation(async (id, x, y, v) => {
      if (id === PARAMS.HA_GAIN.id) announced.delete(y);
      if (id === PARAMS.CLIP_SAFE.id && v === 0) offs.push({ y, gainAnnounced: announced.has(y) });
      await store(id, x, y, v);
      setTimeout(() => {
        if (id === PARAMS.HA_GAIN.id) announced.add(y);
        writeSettle.note({ paramId: id, x, y, value: v });
      }, 5);
    });

    const report = await runSelfTest(model, 50);

    expect(report.diag.unrestorable, "the premise: the restore writes the jacks back itself").toEqual(
      expect.arrayContaining(["HA_GAIN 1:0:0", "CLIP_SAFE 5:0:0"]),
    );
    expect(offs.length, "the premise: Clip Safe OFF was written").toBeGreaterThan(0);
    expect(offs.filter((o) => !o.gainAnnounced)).toEqual([]);
  }, 60_000);
});

// A jack's settings are the control package's, so every read and write a run makes of them goes
// through the device-I/O funnels and from there through the package: the capture, the side of
// each strip the unit is not using, the converge's checks, and the write-back.
describe("runSelfTest reaching a jack through the funnels", () => {
  it("reads and writes each jack's A.Gain through the funnels, carrying its package setting", async () => {
    const seed = defaultPlan("URX44V");
    seed.connections = seed.connections.filter((c) => !c.from.startsWith("in.micline"));
    installMockDevice(seed);
    vi.mocked(deviceWrite).mockClear();
    vi.mocked(deviceRead).mockClear();

    const report = await runSelfTest(model, 0);

    expect(report.diag.unrestorable, "the premise: the self-test writes the jack back itself").toEqual(
      expect.arrayContaining(["HA_GAIN 1:0:0"]),
    );
    const sent = vi.mocked(vdSet).mock.calls.filter(([id, , y]) => id === PARAMS.HA_GAIN.id && y === 0).length;
    const funneled = vi
      .mocked(deviceWrite)
      .mock.calls.filter(([c]) => c.paramId === PARAMS.HA_GAIN.id && c.y === 0 && c.setting?.id === "input.gain");
    expect(sent, "the premise: the jack's A.Gain was written").toBeGreaterThan(0);
    expect(funneled.length).toBe(sent);
    const asked = vi.mocked(vdGet).mock.calls.filter(([id, , y]) => id === PARAMS.HA_GAIN.id && y === 0).length;
    const read = vi
      .mocked(deviceRead)
      .mock.calls.filter(([setting, id, , y]) => id === PARAMS.HA_GAIN.id && y === 0 && setting.id === "input.gain");
    expect(asked, "the premise: the jack's A.Gain was read").toBeGreaterThan(0);
    expect(read.length).toBe(asked);
  }, 60_000);
});

describe("runSelfTest after a partial capture", () => {
  /** A unit answering `seed`, whose read of each address in `once` fails the first time. */
  function failingOnce(seed: Plan, once: readonly string[]): Map<string, number> {
    const table = installMockDevice(seed);
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    const failed = new Set<string>();
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      const k = `${id}:${x}:${y}`;
      if (!once.includes(k) || failed.has(k)) return answer(id, x, y);
      failed.add(k);
      return Promise.reject(new Error("read timeout"));
    });
    return table;
  }

  // A channel's fader is read with the rest of its strip, and the strip carries its heads — Signal
  // Type and PAN / BAL on CH 1 — so a capture that missed the fader missed those too. The run
  // declines rather than putting the strip back around them, and the channel keeps its fader, its
  // pan and its assign.
  it("does not start when the capture could not read a channel's fader, which the strip's heads go with", async () => {
    const y = channelControl(model, "ch1")!.y;
    const seed = populatedPlan();
    const main = seed.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in")!;
    main.params = { ...main.params, level: -Infinity, pan: 30, on: false };
    const at = (name: keyof typeof PARAMS): string => `${PARAMS[name].id}:0:${y}`;
    const table = failingOnce(seed, [at("CH_FADER")]);
    const held = (["CH_FADER", "CH_PAN", "STEREO_ASSIGN_ON"] as const).map((n) => table.get(at(n)));
    expect(held, "the premise: silenced, panned and off the STEREO bus").toEqual([VD_LEVEL_OFF, 30, 0]);

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("sideEffectUnheld");
    expect(report.errors[0]).toBe("CH 1: read timeout");
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect((["CH_FADER", "CH_PAN", "STEREO_ASSIGN_ON"] as const).map((n) => table.get(at(n)))).toEqual(held);
  });

  it("puts back an output patch the capture could not read, not NONE", async () => {
    const seed = populatedPlan();
    seed.connections.push({ from: "bus.stereo:out", to: "out.main:in", kind: "patch" });
    const table = failingOnce(seed, [`${PARAMS.OUT_PATCH_MAIN.id}:0:1`]);
    const patch = [0, 1].map((y) => table.get(`${PARAMS.OUT_PATCH_MAIN.id}:0:${y}`));
    expect(
      patch.every((v) => v !== undefined && v !== PORT_REF_NONE),
      "the premise: the main outputs are patched",
    ).toBe(true);

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("done");
    expect([0, 1].map((y) => table.get(`${PARAMS.OUT_PATCH_MAIN.id}:0:${y}`))).toEqual(patch);
    expect(report.restored).toBe(true);
  });

  // …and an address that cannot be read before the sweep either has no record of what it
  // held at all, so the run declines to start and writes nothing. An output patch, which
  // carries no head, so the refusal is this one rather than the one above.
  it("does not start when an address the capture could not read cannot be read before the sweep", async () => {
    const seed = populatedPlan();
    seed.connections.push({ from: "bus.stereo:out", to: "out.main:in", kind: "patch" });
    const table = installMockDevice(seed);
    const before = new Map(table);
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    vi.mocked(vdGet).mockImplementation((id, x, yy) =>
      id === PARAMS.OUT_PATCH_MAIN.id && yy === 1 ? Promise.reject(new Error("read timeout")) : answer(id, x, yy),
    );

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("unreadable");
    expect(report.written).toBe(0);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect([...table]).toEqual([...before]);
  });

  // A head the capture missed would be put back after the restore like any other address, and
  // what writing it refills or resets on the unit would be compared by nothing. So the run
  // declines before the sweep, whichever head it is — the two the unit lays others out by here.
  it.each([
    [
      "an insert-FX selector",
      "INSERT_FX",
      (plan: Plan): void => {
        plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: 1793, insertFxOn: true };
      },
    ],
    [
      "Signal Type",
      "SIGNAL_TYPE",
      (plan: Plan): void => {
        plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true };
      },
    ],
  ] as const)("does not start when the capture could not read %s", async (_what, name, seedWith) => {
    const seed = populatedPlan();
    seedWith(seed);
    const head = planToCommands(model, seed).find((c) => c.name === name && c.node === "ch1")!;
    expect(head, "the premise: the unit holds the head").toBeDefined();
    expect(PARAMS[name].sideEffect, "the premise: its write moves others").toBeDefined();
    const table = failingOnce(seed, [`${head.paramId}:${head.x}:${head.y}`]);
    const before = new Map(table);

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("sideEffectUnheld");
    expect(report.errors.some((e) => e.startsWith("refusing to sweep") && e.includes(`${name} `))).toBe(true);
    expect(report.written).toBe(0);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect([...table]).toEqual([...before]);
  });
});

describe("passesFor (model-driven sweep count)", () => {
  // Port refs the input-source sweep writes over `passes` passes (NONE sentinel
  // excluded) — the physical ports the run actually exercises.
  function sourcePortsCovered(m: ReturnType<typeof getModel>, passes: number): Set<number> {
    const seed = emptyPlan(m.id);
    ensureFixedConnections(m, seed);
    const covered = new Set<number>();
    for (let pass = 0; pass < passes; pass++) {
      for (const c of planToCommands(m, perturbedPlan(m, seed, pass))) {
        if (/^INPUT_SOURCE$|^STEREO_INPUT_SOURCE_[LR]$/.test(c.name) && c.vdValue !== PORT_REF_NONE) {
          covered.add(c.vdValue);
        }
      }
    }
    return covered;
  }
  for (const id of ["URX44V", "URX44", "URX22"] as const) {
    it(`${id}: reaches every selectable input port, at least the enum floor`, () => {
      const m = getModel(id);
      expect(passesFor(m)).toBeGreaterThanOrEqual(PASSES);
      // A full cycle (one pass per input port) is maximal coverage; passesFor must
      // reach the same port set with its computed count — no port left unexercised.
      const full = sourcePortsCovered(m, selectableInputIds(m).length);
      const actual = sourcePortsCovered(m, passesFor(m));
      expect([...actual].sort((a, b) => a - b)).toEqual([...full].sort((a, b) => a - b));
    });
  }

  // A unit captured holding an output's halves apart keeps them through the run: the plan holds
  // them as lanes, which no write sends, so no pass moves them, the restore has nothing to put
  // back, and the write-back of the addresses a pass emits and the restore does not finds none.
  it("moves no receiver the capture holds as lanes, in any pass or the restore", () => {
    const m = getModel("URX44V");
    const seed = defaultPlan("URX44V");
    seed.connections = seed.connections.filter((c) => c.to !== "out.usbmain_a:in" && c.to !== "out.sdrec.t1:in");
    seed.connections.push(
      { from: "ch1:out", to: "out.usbmain_a:in", kind: "patch", lanes: { L: "M" } },
      { from: "bus.mix1:out", to: "out.usbmain_a:in", kind: "patch", lanes: { R: "R" } },
      { from: "ch2:out", to: "out.sdrec.t1:in", kind: "record", lanes: { L: "M" } },
      { from: "ch1:out", to: "out.sdrec.t1:in", kind: "record", lanes: { R: "M" } },
    );
    const held = (c: { name: string; y: number }): boolean =>
      (c.name === "USB_OUT_SRC_A" || c.name === "SD_REC_SOURCE") && c.y <= 1;
    for (let pass = 0; pass < passesFor(m); pass++)
      expect(planToCommands(m, perturbedPlan(m, seed, pass)).filter(held), `pass ${pass}`).toEqual([]);
    expect(planToCommands(m, seed, "all", { includeDeviceDriven: true }).filter(held), "the restore").toEqual([]);
    // The control: the same receivers on one source in order are swept and restored.
    expect(planToCommands(m, defaultPlan("URX44V")).filter(held)).toHaveLength(4);
  });

  it("URX44V/44 need more than the enum floor (the gap this closes)", () => {
    // The old fixed count (PASSES) left the trailing input ports (usbsub / hdmi)
    // unreached on these models; passesFor raises it so they are covered.
    expect(passesFor(getModel("URX44V"))).toBeGreaterThan(PASSES);
    expect(passesFor(getModel("URX44"))).toBeGreaterThan(PASSES);
  });
});

// A stereo channel offers two Rec Point stages and a MONO IN in SSMCS mode four, and the unit's
// own list offers no other: the sweep writes each channel only the stages it offers, given the
// comp/EQ order the same pass gives it, and over the run every one of them.
describe("Rec Point sweep", () => {
  for (const id of ["URX44V", "URX22"] as const) {
    it(`${id}: writes each channel only the stages it offers, and every one of them`, () => {
      const m = getModel(id);
      const seed = defaultPlan(id);
      ensureFixedConnections(m, seed);
      const seen = new Map<string, Set<number>>();
      const outside: string[] = [];
      for (let pass = 0; pass < passesFor(m); pass++) {
        const plan = perturbedPlan(m, seed, pass);
        for (const node of m.nodes) {
          const cc = channelControl(m, node.id);
          const rp = plan.nodeParams[node.id]?.recPoint;
          if (!cc || rp === undefined) continue;
          const ssmcs = cc.hasMicStrip && plan.nodeParams[node.id]?.compEqType === COMP_EQ_SSMCS;
          const stages = recPointOptionsFor(!cc.hasMicStrip, ssmcs).map((o) => o.value);
          if (!stages.includes(rp)) outside.push(`p${pass} ${node.id} ${rp}${ssmcs ? " (SSMCS)" : ""}`);
          seen.set(node.id, (seen.get(node.id) ?? new Set()).add(rp));
        }
      }
      expect(outside).toEqual([]);
      for (const [node, values] of seen) {
        const cc = channelControl(m, node)!;
        expect([...values].sort(), node).toEqual(
          recPointOptionsFor(!cc.hasMicStrip, false)
            .map((o) => o.value)
            .sort(),
        );
      }
      expect(seen.size, "channels swept").toBeGreaterThan(0);
    });
  }
});

// The sweep writes the MONO IN pairs' Signal Type, so what it hands the device in each
// pass is a document about a pair state. These ask that each such document is one the
// unit can hold — the question the loader asks of a document from outside — and that the
// two blocks between them still write everything the one block used to.
describe("stereo-link sweep", () => {
  const models = ["URX44V", "URX44", "URX22"] as const;

  // The regression this exists for: a linked pair holds ONE insert effect between its two
  // members, so a pass naming an effect on one and No Effect on the other describes no
  // device state. Against hardware it leaves an address differing after every round, and it
  // is invisible from inside the sweep — the plan is built, written and only the unit
  // disagrees. planProblems is the same funnel the loader runs, so a perturbed plan is held
  // to what a hand-written document is held to.
  for (const id of models) {
    it(`${id}: every pass is a document the unit can hold`, () => {
      const m = getModel(id);
      const seed = emptyPlan(m.id);
      ensureFixedConnections(m, seed);
      for (let pass = 0; pass < passesFor(m); pass++) {
        expect({ pass, problems: planProblems(m, perturbedPlan(m, seed, pass)) }).toEqual({ pass, problems: [] });
      }
    });
  }

  // What the two blocks are for. Each assertion names a state the old single-block sweep
  // could not reach at all: it kept whatever Signal Type the unit was captured in, so one
  // of the two was never written and — where the capture was linked — no channel could be
  // given an effect of its own.
  it("URX44V: writes both link states, both PAN/BAL modes, and every insert-FX option", () => {
    const m = getModel("URX44V");
    const seed = emptyPlan(m.id);
    ensureFixedConnections(m, seed);
    const linkStates = new Set<boolean>();
    const panBalWhileLinked = new Set<number>();
    const selectors = new Map<number, Set<number>>(); // channel y -> selectors written
    const monoOnlyWhileLinked: number[] = [];
    for (let pass = 0; pass < passesFor(m); pass++) {
      const plan = perturbedPlan(m, seed, pass);
      const linked = plan.nodeParams["ch1"]?.stereoLink === true;
      linkStates.add(linked);
      if (linked) panBalWhileLinked.add(plan.nodeParams["ch1"]!.panBal!);
      for (const c of planToCommands(m, plan)) {
        if (c.paramId !== PARAMS.INSERT_FX.id) continue;
        (selectors.get(c.y) ?? selectors.set(c.y, new Set()).get(c.y)!).add(c.vdValue);
        const opt = INSERT_FX_OPTIONS.find((o) => o.value === c.vdValue);
        if (linked && opt?.monoOnly) monoOnlyWhileLinked.push(c.vdValue);
      }
    }
    expect([...linkStates].sort()).toEqual([false, true]);
    expect([...panBalWhileLinked].sort()).toEqual([0, 1]);
    // Every mono channel instance, and every option, written somewhere in the run.
    expect([...selectors.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    const written = new Set([...selectors.values()].flatMap((v) => [...v]));
    for (const o of INSERT_FX_OPTIONS) {
      expect({ option: o.label, written: written.has(denormalizeInsertFx(o.value)) }).toEqual({
        option: o.label,
        written: true,
      });
    }
    // The linked block writes only what a linked pair may hold: monoOnly is the field
    // insertFxMenu locks as "link", and the broker taking one anyway is not a reason for
    // the run to write a state no screen here offers.
    expect(monoOnlyWhileLinked).toEqual([]);
  });

  it("both blocks are non-empty on every model", () => {
    for (const id of models) {
      const m = getModel(id);
      expect({ id, unlinked: unlinkedPassesFor(m) > 0, linked: linkedPassesFor(m) > 0 }).toEqual({
        id,
        unlinked: true,
        linked: true,
      });
      expect(stereoLinkedPass(m, unlinkedPassesFor(m) - 1)).toBe(false);
      expect(stereoLinkedPass(m, unlinkedPassesFor(m))).toBe(true);
      expect(passesFor(m)).toBe(unlinkedPassesFor(m) + linkedPassesFor(m));
    }
  });

  // Everything else the pair holds one of, asked the same way. A capture can legally have
  // the two members disagreeing — that is what an UNLINKED pair is for — and the linked
  // block then has to stop asking for both, or it sends two values the unit collapses into
  // one and the converge alternates. Insert FX was the instance that reached hardware; the
  // rule is the pair's, not the selector's.
  it("URX44V: a linked pass writes one value per pair for the state a pair shares", () => {
    const m = getModel("URX44V");
    const seed = pairPlan({ linked: false, differ: true });
    // Premise: the seed really does disagree, or this asserts nothing.
    expect(seed.nodeParams["ch1"]?.on).not.toBe(seed.nodeParams["ch2"]?.on);
    for (let pass = unlinkedPassesFor(m); pass < passesFor(m); pass++) {
      const byAddr = new Map<string, number>();
      for (const c of planToCommands(m, perturbedPlan(m, seed, pass))) {
        if (c.paramId === PARAMS.CH_ON.id || c.paramId === PARAMS.SEND_ON.id) {
          byAddr.set(`${c.paramId}:${c.y}`, c.vdValue);
        }
      }
      for (const id of [PARAMS.CH_ON.id, PARAMS.SEND_ON.id]) {
        expect({
          pass,
          param: id,
          pair0: byAddr.get(`${id}:0`) === byAddr.get(`${id}:1`),
          pair1: byAddr.get(`${id}:2`) === byAddr.get(`${id}:3`),
        }).toEqual({ pass, param: id, pair0: true, pair1: true });
      }
    }
  });

  // The unlinked block is the other half: there the two members are free to differ, and a
  // run that mirrored everywhere would stop covering that.
  it("URX44V: an unlinked pass leaves the two members free to differ", () => {
    const m = getModel("URX44V");
    const seed = pairPlan({ linked: false, differ: true });
    const plan = perturbedPlan(m, seed, 0);
    expect(plan.nodeParams["ch1"]?.on).not.toBe(plan.nodeParams["ch2"]?.on);
  });

  // A pass whose pairs are linked must name ONE effect per pair, on both members — the
  // shape the device mirrors. Asked of the emitted commands rather than of the plan, since
  // the command is what reaches the unit.
  // One write per linked pair, at its primary: the unit moves the other member's selector with it,
  // so the second member is not written.
  it("URX44V: a linked pass writes one selector per pair, at its primary", () => {
    const m = getModel("URX44V");
    const seed = emptyPlan(m.id);
    ensureFixedConnections(m, seed);
    for (let pass = unlinkedPassesFor(m); pass < passesFor(m); pass++) {
      const ys = planToCommands(m, perturbedPlan(m, seed, pass))
        .filter((c) => c.paramId === PARAMS.INSERT_FX.id)
        .map((c) => c.y);
      expect({ pass, ys }).toEqual({ pass, ys: [0, 2] });
    }
  });
});

describe("HPF frequency sweep", () => {
  // The HPF frequency is held on a stop, so the sweep writes stops the link takes — the two ends
  // of its window, a stop with a fraction, and one between.
  it("sweeps an HPF frequency over stops the control link takes", () => {
    const m = getModel("URX44V");
    const seed = defaultPlan("URX44V");
    const swept = new Set<number>();
    for (let pass = 0; pass < passesFor(m); pass++) {
      const hz = perturbedPlan(m, seed, pass).nodeParams.ch1.hpfFreq!;
      swept.add(hz);
      expect(hpfFreqLinkWritable(hz), `pass ${pass}: ${hz}`).toBe(true);
    }
    expect([...swept].sort((a, b) => a - b)).toEqual([40, 42.5, 63, 118]);
  });
});

describe("runSelfTest", () => {
  // The independent-address device above cannot fail this way: it takes two different
  // selectors on one pair and keeps both. Run against one that mirrors a linked pair the
  // way the unit does, a sweep that gives one member an effect and the other No Effect
  // leaves that pair differing after every round, and the run ends unconverged — which is
  // what a URX44V with both pairs linked reported. The restore is asserted too, since the
  // sweep now writes Signal Type and the unit clears both members' insert FX on the way
  // back.
  it("passes and restores against a device that links its pairs", async () => {
    installPairLinkingDevice(populatedPlan());
    const report = await runSelfTest(model, 0);
    expect(report.residual).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.restored).toBe(true);
    expect(report.restoreResidual).toBe(0);
  });

  // The state the hardware run was captured in: both MONO IN pairs already STEREO-linked,
  // which is simply how the operator had left the unit. A sweep that keeps whatever Signal
  // Type it captured can then never write a per-channel insert FX — the pair holds one — so
  // this is the case the shipped run failed, and it fails here too without the unlinked
  // block. The run has to start from whatever the unit is in, not from a state it prefers.
  // Which block a pass ran in decides what its residual can mean — a linked pair holds one
  // insert effect, so a per-channel finding there is about a different device state than
  // the same finding in the unlinked block. The report is read pass by pass, so it says so
  // per pass rather than leaving the reader to count.
  it("the report names each pass's pair state", async () => {
    installMockDevice(populatedPlan());
    const report = await runSelfTest(model, 0);
    expect(report.unlinkedPasses).toBe(unlinkedPassesFor(model));
    const md = formatSelfTestReport({
      ...report,
      traces: [
        { pass: report.unlinkedPasses - 1, baseline: [], rounds: [] },
        { pass: report.unlinkedPasses, baseline: [], rounds: [] },
      ],
    });
    expect(md).toContain(`passes: ${passesFor(model)} (${unlinkedPassesFor(model)} with the MONO IN pairs unlinked`);
    expect(md).toContain(`pass ${report.unlinkedPasses - 1} (pairs unlinked)`);
    expect(md).toContain(`pass ${report.unlinkedPasses} (pairs STEREO-linked)`);
  });

  // The capture the linked block has to be able to write: pairs UNLINKED, with the two
  // members legally disagreeing about state a LINKED pair holds one of. Linking then
  // collapses each disagreement, so a plan still naming both values asks for a state the
  // unit cannot be in and the converge alternates to its round limit — the same defect the
  // insert-FX selector had, on every other key the pair shares.
  it("passes and restores from an unlinked capture whose pairs disagree", async () => {
    const seed = pairPlan({ linked: false, differ: true });
    installPairLinkingDevice(seed);
    const report = await runSelfTest(model, 0);
    expect(report.residual).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.restored).toBe(true);
    expect(report.restoreResidual).toBe(0);
  });

  it("passes and restores from a capture whose pairs are already linked", async () => {
    installPairLinkingDevice(pairPlan({ linked: true, differ: false }));
    const report = await runSelfTest(model, 0);
    expect(report.residual).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.restored).toBe(true);
    expect(report.restoreResidual).toBe(0);
  });

  it("passes and restores against a faithful device", async () => {
    installMockDevice(populatedPlan());
    const report = await runSelfTest(model, 0);
    expect(report.device).toBe("URX44V");
    expect(report.phase).toBe("done");
    expect(report.passes).toBe(passesFor(model));
    expect(report.residual).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.restored).toBe(true);
    expect(report.written).toBeGreaterThan(0);
    expect(vi.mocked(vdDisconnect)).toHaveBeenCalled();
  });

  // The verdict's residual covers only what the restore SENT, so it cannot answer the
  // question this asks: is the unit holding what it held? Only a full-address comparison
  // asks that — what an external sweep does against hardware, and this is its in-memory
  // form. It once pinned an open gap; the gap is closed and it is now a set.
  //
  // The gap: with EQ 1-knob ON in the capture, translate.ts authors no band values (the
  // unit drives them), so the restore emitted none of those addresses while the sweep,
  // which flips 1-knob every pass, wrote them on every pass that saw it OFF. A unit
  // found that way ended with its VISIBLE EQ changed under restored: true. The restore
  // now asks for those addresses explicitly (EmitOptions.includeDeviceDriven), which is
  // sound because the unit keeps such a write.
  it("leaves the device holding exactly what it held, including the bands the unit drives", async () => {
    // The factory-default plan, not the sparse fixture: this compares EVERY address, and
    // a sparse seed leaves the mock answering 0 for parameters no unit ever holds at 0
    // (a band Q, a gate time). The capture then reads a value outside the plan's own
    // domain and the restore re-encodes it to the nearest legal one — a difference that
    // is the fixture's, not the app's.
    const seed = defaultPlan("URX44V");
    const table = installMockDevice(seed);
    // 1-knob turned on ON THE DEVICE rather than in the seed plan: a unit found that way
    // still holds legal band values (the seed wrote them, because the plan authors bands
    // while 1-knob is off), which is the state the capture then reads.
    for (const nodeId of ["ch1", "ch2"]) {
      const ok = eqOneKnob(model, nodeId, 0);
      if (ok) for (const inst of ok.instances) table.set(`${ok.on}:0:${inst}`, 1);
    }
    // What vdGet answers for an address nothing has written — the mock's own default, so
    // "never written" and "written back to that value" compare equal instead of reading
    // as a change the run did not make.
    const valueAt = (t: Map<string, number>, k: string): number =>
      t.has(k) ? t.get(k)! : unwrittenAnswer(...(k.split(":").map(Number) as [number, number, number]));
    const before = new Map(table);

    const report = await runSelfTest(model, 0);

    expect(report.aborted).toBe(false);
    expect(report.restored).toBe(true);
    const moved = [...new Set([...before.keys(), ...table.keys()])]
      .filter((k) => valueAt(before, k) !== valueAt(table, k))
      .map((k) => `${k}: ${valueAt(before, k)} -> ${valueAt(table, k)}`);
    expect(moved).toEqual([]);
  });

  // A unit found with EQ 1-knob on: the state the three cases below are about, and the
  // one no run reached until it was staged deliberately. 1-knob goes on ON THE DEVICE
  // rather than in the seed plan, so the bands still hold legal values for the capture
  // to read (the plan authors them while 1-knob is off).
  function seedWithOneKnobOn(): Map<string, number> {
    const table = installMockDevice(defaultPlan("URX44V"));
    for (const nodeId of ["ch1", "ch2"]) {
      const ok = eqOneKnob(model, nodeId, 0);
      if (ok) for (const inst of ok.instances) table.set(`${ok.on}:0:${inst}`, 1);
    }
    return table;
  }

  // The pre-sweep read is the only record of what these addresses held — the captured
  // plan has no command for them. If it fails, the run could perturb one and never put
  // it back, so it does not start. Counting it afterwards was the first attempt and is
  // not enough: the unit is left changed and the verdict merely says so.
  it("refuses to sweep at all when an address it could not read first would be perturbed", async () => {
    const table = seedWithOneKnobOn();
    const before = new Map(table);
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    // SSMCS_EQ_ON (106) is in the union: the sweep writes it in the other COMP/EQ order
    // and the captured plan has no command for it.
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      id === 106 ? Promise.reject(new Error("read timeout")) : realGet(id, x, y),
    );

    const report = await runSelfTest(model, 0);

    expect(report.errors.some((e) => e.startsWith("refusing to sweep"))).toBe(true);
    // "refused", not "readback": nothing was written, so the caller must not render
    // this as a failed restore ("the device may not be restored") when the device was
    // never touched. `restored` is false here only because there was nothing to restore.
    expect(report.phase).toBe("refused");
    expect(report.ok).toBe(false);
    // The point of refusing: the unit is untouched, not merely reported on.
    expect(report.written).toBe(0);
    expect([...table]).toEqual([...before]);
  });

  // diffPlan leaves a command it could not read OUT of the diff on purpose — never
  // write on a value you did not confirm — which also leaves it out of the residual.
  // Read as a parameter that matched, both verdicts claim a fidelity nobody measured.
  //
  // ⚠️ WHAT THIS PINS, AND WHAT IT DOES NOT. It pins that both phases REPORT the reads
  // they could not make: remove either errors.push and it fails. It does NOT pin that
  // the counts reach the verdict — removing `readFailures` or `restoreResidual +=`
  // leaves it green, because a read failure also ends the converge loop, so the residual
  // is non-empty for other reasons and ok/restored are false either way.
  //
  // Isolating it needs a run where everything else converges and the only thing standing
  // between it and `restored: true` is the read that never happened. Two fixtures were
  // tried and neither produces that: failing the read from the start leaves the first
  // diff incomplete, and failing it once the restore has put the value back also fires
  // during the sweep, because the perturbation flips that value through its captured one
  // on every pass. What would settle it is a parameter the sweep does not touch whose
  // read fails only in the restore — none exists today, since the sweep writes the whole
  // scope.
  it("does not count a parameter it could not read as one that matched", async () => {
    const table = installMockDevice(populatedPlan());
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    const home = table.get("140:0:0"); // CH_ON as the capture found it
    let writing = false;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      writing = true;
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      writing && id === 140 && table.get(`${id}:${x}:${y}`) === home
        ? Promise.reject(new Error("read timeout"))
        : realGet(id, x, y),
    );

    const report = await runSelfTest(model, 0);

    expect(report.errors.some((e) => e.startsWith("restore read: "))).toBe(true);
    expect(report.restored).toBe(false);
  });
  // Every await in the run goes through phaseStep so a cancel is recorded as one. The
  // direct reads and writes added for the write-back are easy to leave outside it, and
  // then an abort escapes runSelfTest entirely and reaches the operator as an ERROR
  // dialog rather than "cancelled".
  it("reports a cancel during the pre-sweep read as a cancel, not as a thrown error", async () => {
    seedWithOneKnobOn();
    const controller = new AbortController();
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    // Abort on the first read the pre-sweep loop issues (106 is only ever read there —
    // the captured plan has no command for it, so no other phase asks).
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      if (id === 106) controller.abort();
      return realGet(id, x, y);
    });

    const report = await runSelfTest(model, 0, controller.signal);

    expect(report.aborted).toBe(true);
    expect(report.phase).toBe("readback");
  });

  // bandsAfterRestore exists for the 1-knob-ON case, and asking planToCommands with the
  // default emit omits exactly those bands — so the field would report "nothing wrong"
  // by inspecting nothing. A device that refuses the band write is what makes the
  // difference visible.
  it("inspects the bands under 1-knob after the restore, not an empty set", async () => {
    const table = seedWithOneKnobOn();
    // The address the app RESOLVES for ch1, not the catalogue anchor: PARAMS holds the
    // mono anchor id, and the per-node block is resolved from it.
    const eq = inputEq(model, "ch1", 0)!;
    const gain = eq.bands[0].gain;
    // A device that takes every write EXCEPT the one that would put this band back. A
    // plain "ignore all writes" mock cannot show anything: the restore writes the
    // captured value, so an address that never moved already agrees with it. What
    // bandsAfterRestore exists to catch is the unit refusing to come home.
    const home = table.get(`${gain}:0:0`);
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (id === gain && y === 0 && v === home) return Promise.resolve();
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });

    const report = await runSelfTest(model, 0);

    expect(report.diag.bandsAfterRestore.map((b) => b.addr)).toContain(`${gain}:0:0`);
  });

  // A unit holding an HPF frequency on a stop the control link refuses — one its own knob set.
  // The write carries no command for it, and the linked block has the unit copy a pair's primary
  // onto its secondary, so the run could move it and never put it back.
  it("does not start on a unit holding an HPF frequency the control link cannot write", async () => {
    const table = installMockDevice(defaultPlan("URX44V"));
    table.set(`${PARAMS.HPF_FREQ.id}:0:1`, 2500);
    const before = new Map(table);

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("hpfFreqUnwritable");
    expect(report.errors.join("\n")).toContain("ch2 (250 Hz)");
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(table).toEqual(before);
  });

  // A unit holding a channel processing value between the steps the control package writes it on —
  // a ducker Threshold an older release wrote at a hundredth of a dB. The restore would put back the
  // package's step and leave the unit changed, so the run declines before its first write.
  it("does not start on a unit holding a processing value between the package's steps", async () => {
    const ducker = model.nodes.find((n) => n.kind === "ducker")!;
    const addr = `${PARAMS.DUCKER_THRESHOLD.id}:0:${duckerControl(model, ducker.id)!.y}`;
    const table = installMockDevice(defaultPlan("URX44V"));
    table.set(addr, -4050);
    const before = new Map(table);
    vi.mocked(deviceWrite).mockClear();

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("processingUnwritable");
    expect(report.errors.join("\n")).toContain(`DUCKER_THRESHOLD ${addr} (-40.5)`);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(vi.mocked(deviceWrite)).not.toHaveBeenCalled();
    expect(table).toEqual(before);
  });

  // An effect value the unit holds between the steps the control package writes it on: a
  // Compander value, or a Ping Pong delay time. The restore would put the package's step back, so the run
  // declines before its first write; a Rev.R3 HPF raw the package reads as THRU does not stop it.
  it.each([
    [
      "a Compander threshold",
      (plan: Plan) => {
        plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: 1793 };
      },
      `${ENGINE_COMPANDER_INPUT}:0:6`,
      -1005,
      "-10.05",
    ],
    [
      "a Ping Pong delay time",
      (plan: Plan) => {
        plan.nodeParams["bus.fx2"] = { ...plan.nodeParams["bus.fx2"], fxEffect: { type: 1025 } };
      },
      "685:0:6",
      125,
      "12.5",
    ],
  ])("does not start on a unit holding %s between the package's steps", async (_, holds, addr, raw, value) => {
    const seed = defaultPlan("URX44V");
    holds(seed);
    const table = installMockDevice(seed);
    table.set(addr, raw);
    const before = new Map(table);
    vi.mocked(deviceWrite).mockClear();

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("effectUnwritable");
    expect(report.errors.join("\n")).toContain(`${addr} (${value})`);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(vi.mocked(deviceWrite)).not.toHaveBeenCalled();
    expect(table).toEqual(before);
  });

  // A Flex12GEQ band gain the unit holds off the 0.5 dB steps, or outside the Limit it holds on that side: the
  // control package writes a gain on those steps and inside the unit's Limit only, so the run declines before its
  // first write. A gain on a step inside the Limit does not stop it.
  describe("a Flex12GEQ gain the restore could not put back", () => {
    const onGeq = (limit: number) => (plan: Plan) => {
      plan.sampleRate = 48_000;
      plan.nodeParams["bus.mix1"] = {
        ...plan.nodeParams["bus.mix1"],
        eqType: 2,
        geq: {
          link: 0,
          sides: [0, 1].map(() => ({
            on: true,
            limit,
            bands: Array.from({ length: 31 }, () => ({ gain: 0 })),
          })),
        },
      };
    };
    const band1k = `${PARAMS.OUT_GEQ_BAND.id + 17}:0:0`;

    it.each([
      ["a gain between the 0.5 dB steps", 0, 25, "0.25"],
      ["a gain outside the side's Limit", 2, 1000, "10"],
    ] as const)("does not start on a unit holding %s", async (_, limit, raw, value) => {
      const seed = defaultPlan("URX44V");
      onGeq(limit)(seed);
      const table = installMockDevice(seed);
      table.set(band1k, raw);
      const before = new Map(table);
      vi.mocked(deviceWrite).mockClear();

      const report = await runSelfTest(model, 0);

      expect(report.phase).toBe("refused");
      expect(report.refusal).toBe("geqUnwritable");
      expect(report.errors.join("\n")).toContain(`${band1k} (${value} dB)`);
      expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
      expect(vi.mocked(deviceWrite)).not.toHaveBeenCalled();
      expect(table).toEqual(before);
    });

    // A Flex12GEQ value the unit moves after the capture: the panel used while the run starts. A bank's values move each
    // other on the unit (a narrower Limit pulls its side's gains in), so the run declines before its first write
    // whatever the move — onto a step inside the Limit too.
    const limit1 = `${PARAMS.OUT_GEQ_LIMIT?.id ?? 894}:0:0`;
    it.each([
      ["a gain between the 0.5 dB steps", 0, band1k, 25, 0],
      ["a gain outside the side's Limit", 2, band1k, 1000, 0],
      ["a gain onto a step inside the Limit", 2, band1k, 550, 0],
      ["the side's Limit narrowed under a gain it no longer holds", 0, limit1, 2, 1000],
    ] as const)("does not start when %s moves after the capture", async (_, limit, at, raw, gain) => {
      const seed = defaultPlan("URX44V");
      onGeq(limit)(seed);
      const table = installMockDevice(seed);
      if (gain) table.set(band1k, gain);
      const read = vi.mocked(vdGet).getMockImplementation()!;
      let reads = 0;
      vi.mocked(vdGet).mockImplementation((id, x, y) => {
        // The capture reads the address first; from the next read on, the unit holds the moved value.
        if (`${id}:${x}:${y}` === at && ++reads === 2) table.set(at, raw);
        return read(id, x, y);
      });
      vi.mocked(deviceWrite).mockClear();

      const report = await runSelfTest(model, 0);

      expect(reads, "the premise: read at the capture and again before the sweep").toBeGreaterThanOrEqual(2);
      expect(report.phase).toBe("refused");
      expect(report.refusal).toBe("geqMoved");
      expect(report.errors.join("\n")).toContain(at);
      expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
      expect(vi.mocked(deviceWrite)).not.toHaveBeenCalled();
    });

    // The check before the sweep may fail to read the address; the pre-sweep read then gets it, and a move found there
    // stops the run the same way.
    it.each([
      ["a gain moved between the steps", 2, band1k, 25, 0],
      ["the side's Limit narrowed under a gain", 0, limit1, 2, 1000],
    ] as const)(
      "does not start when the check misses %s and the pre-sweep read finds it",
      async (_, limit, at, raw, gain) => {
        const seed = defaultPlan("URX44V");
        onGeq(limit)(seed);
        const table = installMockDevice(seed);
        if (gain) table.set(band1k, gain);
        const read = vi.mocked(vdGet).getMockImplementation()!;
        let reads = 0;
        vi.mocked(vdGet).mockImplementation((id, x, y) => {
          if (`${id}:${x}:${y}` === at) {
            reads++;
            // The capture reads it; the check before the sweep times out on it; the pre-sweep read finds it moved.
            if (reads === 2) return Promise.reject(new Error("broker-timeout: vd_get"));
            if (reads === 3) table.set(at, raw);
          }
          return read(id, x, y);
        });
        vi.mocked(deviceWrite).mockClear();

        const report = await runSelfTest(model, 0);

        expect(reads, "the premise: the capture, the missed check and the pre-sweep read").toBeGreaterThanOrEqual(3);
        expect(report.phase).toBe("refused");
        expect(report.refusal).toBe("geqMoved");
        expect(report.errors.join("\n")).toContain(at);
        expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
        expect(vi.mocked(deviceWrite)).not.toHaveBeenCalled();
      },
    );

    it("starts on a unit holding every gain on a step inside its Limit", async () => {
      const seed = defaultPlan("URX44V");
      onGeq(2)(seed);
      const table = installMockDevice(seed);
      table.set(band1k, 550);

      const report = await runSelfTest(model, 0);

      expect(report.refusal).not.toBe("geqUnwritable");
      expect(report.phase).not.toBe("refused");
    });
  });

  it("starts on a unit holding a Rev.R3 HPF raw the package reads as THRU", async () => {
    const seed = defaultPlan("URX44V");
    seed.nodeParams["bus.fx2"] = { ...seed.nodeParams["bus.fx2"], fxEffect: { type: 768 } };
    const table = installMockDevice(seed);
    table.set("685:0:15", 3);

    const report = await runSelfTest(model, 0);

    expect(report.refusal).not.toBe("effectUnwritable");
    expect(report.phase).not.toBe("refused");
  });

  // A unit holding an input gain between whole dB — one another writer left there. The control
  // package writes a gain in whole dB, so the restore would round it and leave the unit changed:
  // the run declines before its first write, whether the captured plan writes the gain back (a
  // jack or a source a channel reads) or the write-back does (a source only a pass routes onto).
  const dGainAt = (node: string): string => `${D_GAIN_SOURCES[node]!.id}:0:${D_GAIN_SOURCES[node]!.instances[0]}`;
  it.each([
    ["a jack's A.Gain the restore writes", `${PARAMS.HA_GAIN.id}:0:0`, 1250, "HA_GAIN", "12.5"],
    ["a source's D.Gain the restore writes", dGainAt("in.aux"), 250, "D_GAIN", "2.5"],
    ["a source's D.Gain the write-back writes", dGainAt("in.usbsub"), -250, "D_GAIN", "-2.5"],
  ])("does not start on a unit holding %s between whole dB", async (_, addr, raw, name, db) => {
    const table = installMockDevice(defaultPlan("URX44V"));
    table.set(addr, raw);
    const before = new Map(table);
    vi.mocked(deviceWrite).mockClear();

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("inputGainUnwritable");
    expect(report.errors.join("\n")).toContain(`${name} ${addr} (${db} dB)`);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(vi.mocked(deviceWrite)).not.toHaveBeenCalled();
    expect(table).toEqual(before);
  });

  // A jack with HI-Z on whose A.Gain the unit holds above +40 dB — a value the control link takes
  // and the unit keeps without applying. A pass moves that gain, and writing the held value back
  // would not apply it, so the run declines before its first write. Another writer can move HI-Z
  // and the gain after the capture, so the pair the run judges is the one read before the sweep
  // where it read one: `captured` is what the capture's first read of each address answers.
  const jack3Gain = `${PARAMS.HA_GAIN.id}:0:2`;
  const jack3HiZ = `${PARAMS.HI_Z.id}:0:2`;
  const hiZSeed = (gain: number, hiZ: boolean): Plan => {
    const seed = defaultPlan("URX44V");
    const np = seed.nodeParams["in.micline_3_4"];
    seed.nodeParams["in.micline_3_4"] = { ...np, phantomL: false, hiZL: hiZ, gainL: gain };
    return seed;
  };
  const answerCaptureWith = (captured: Record<string, number>): (() => boolean) => {
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    const pending = new Map(Object.entries(captured));
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      const k = `${id}:${x}:${y}`;
      const v = pending.get(k);
      if (v === undefined) return answer(id, x, y);
      pending.delete(k);
      return Promise.resolve(v);
    });
    return () => pending.size === 0;
  };
  it.each([
    ["+60 dB", 60, {}],
    ["+70 dB", 70, {}],
    ["+60 dB, moved there after the capture read +40 dB", 60, { [jack3Gain]: 4000 }],
    ["+60 dB, after the capture read HI-Z off at +20 dB", 60, { [jack3HiZ]: 0, [jack3Gain]: 2000 }],
    ["+60 dB, after the capture read HI-Z off at the same gain", 60, { [jack3HiZ]: 0 }],
  ])("does not start on a unit holding A.Gain %s at a jack with HI-Z on", async (_, db, captured) => {
    const table = installMockDevice(hiZSeed(db, true));
    expect(table.get(jack3Gain), "the premise: the unit holds the gain").toBe(db * 100);
    const captureRead = answerCaptureWith(captured);
    const before = new Map(table);
    vi.mocked(deviceWrite).mockClear();

    const report = await runSelfTest(model, 0);

    expect(captureRead(), "the premise: the capture took its reads").toBe(true);
    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("hiZGainUnapplied");
    expect(report.errors.join("\n")).toContain(`HA_GAIN ${jack3Gain} (${db} dB, HI-Z on)`);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(vi.mocked(deviceWrite)).not.toHaveBeenCalled();
    expect(table).toEqual(before);
  });

  // The controls: +40 dB with HI-Z on is a gain the unit applies, and above +40 dB with HI-Z off
  // the jack's range runs to +70 dB, so the restore puts either back and the run goes ahead —
  // including when the capture read the other state before another writer moved the jack.
  it.each([
    ["+40 dB with HI-Z on", 40, true, {}],
    ["+60 dB with HI-Z off", 60, false, {}],
    ["+60 dB with HI-Z off, after the capture read HI-Z on at +20 dB", 60, false, { [jack3HiZ]: 1, [jack3Gain]: 2000 }],
    ["+40 dB with HI-Z on, after the capture read HI-Z off at +60 dB", 40, true, { [jack3HiZ]: 0, [jack3Gain]: 6000 }],
  ])("starts on a unit holding A.Gain %s", async (_, db, hiZ, captured) => {
    const table = installMockDevice(hiZSeed(db, hiZ));
    expect(table.get(jack3Gain), "the premise: the unit holds the gain").toBe(db * 100);
    const captureRead = answerCaptureWith(captured);

    const report = await runSelfTest(model, 0);

    expect(captureRead(), "the premise: the capture took its reads").toBe(true);
    expect(report.refusal).toBeUndefined();
    expect(report.phase).not.toBe("refused");
  });

  // A capture that could not read the jack leaves its node out of the captured plan, and the run
  // writes nothing to that node's jacks, so the gain the unit holds stays as it was.
  it("starts on a unit holding A.Gain +60 dB with HI-Z on at a jack the capture could not read, and leaves it", async () => {
    const table = installMockDevice(hiZSeed(60, true));
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    let failed = false;
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      if (failed || `${id}:${x}:${y}` !== jack3Gain) return answer(id, x, y);
      failed = true;
      return Promise.reject(new Error("read timeout"));
    });

    const report = await runSelfTest(model, 0);

    expect(failed, "the premise: the capture's read of it failed").toBe(true);
    expect(report.refusal).toBeUndefined();
    expect(vi.mocked(vdSet).mock.calls.filter(([id, x, y]) => `${id}:${x}:${y}` === jack3Gain)).toEqual([]);
    expect(table.get(jack3Gain)).toBe(6000);
  });

  // The control: a gain between whole dB on a source the capture could not read is written by no
  // pass and not by the restore, so nothing would round it, and the run goes ahead and leaves it.
  it("starts on a unit holding a gain between whole dB that the capture could not read, and leaves it", async () => {
    const addr = dGainAt("in.usbsub");
    const table = installMockDevice(defaultPlan("URX44V"));
    table.set(addr, -250);
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    let failed = false;
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      if (failed || `${id}:${x}:${y}` !== addr) return answer(id, x, y);
      failed = true;
      return Promise.reject(new Error("read timeout"));
    });

    const report = await runSelfTest(model, 0);

    expect(failed, "the premise: the capture's read of it failed").toBe(true);
    expect(report.refusal).toBeUndefined();
    expect(report.diag.unrestorable).not.toContain(`D_GAIN ${addr}`);
    expect(table.get(addr)).toBe(-250);
  });

  // A run whose every pass converged and whose restore did not: the verdict line says
  // "N param(s) differ", and without the entries themselves the report names nothing the
  // operator could put back by hand.
  it("itemizes what the converging restore left different, with its trace", async () => {
    const table = installMockDevice(defaultPlan("URX44V"));
    const id = PARAMS.HPF_FREQ.id;
    const addr = `${id}:0:0`;
    const home = table.get(addr);
    // Takes every write except the one that would put ch1's HPF frequency back.
    vi.mocked(vdSet).mockImplementation((pid, x, y, v) => {
      if (`${pid}:${x}:${y}` === addr && v === home) return Promise.resolve();
      table.set(`${pid}:${x}:${y}`, v);
      return Promise.resolve();
    });

    const report = await runSelfTest(model, 0);

    // Premise: the sweep converged, so the restore is the only thing that failed.
    expect(report.ok).toBe(true);
    expect(report.restored).toBe(false);
    const restoreEntries = report.residual.filter((m) => m.pass === -1);
    expect(restoreEntries).toHaveLength(report.restoreResidual);
    expect(restoreEntries).toContainEqual(
      expect.objectContaining({ paramId: id, x: 0, y: 0, expected: home, actual: table.get(addr) }),
    );
    expect(report.traces.some((t) => t.pass === -1 && t.rounds.length > 0)).toBe(true);
    const md = formatSelfTestReport(report);
    expect(md).toContain(`- restore HPF_FREQ @ ${addr} — wrote ${home}, read ${table.get(addr)}`);
    expect(md).toContain("## Converge trace — restore");
  });

  // A stopped restore can leave an entry whose last read answered nothing (`actual: null`). It
  // is listed as unreadable, under the restore's own label, rather than as a value.
  it("lists an unsettled restore entry the last read could not answer as unreadable", async () => {
    installMockDevice(populatedPlan());
    const report = await runSelfTest(model, 0);
    const md = formatSelfTestReport({
      ...report,
      residual: [
        {
          name: "HPF_FREQ",
          paramId: PARAMS.HPF_FREQ.id,
          x: 0,
          y: 0,
          expected: 40,
          actual: null,
          pass: -1,
          stoppedOn: "read",
        },
      ],
    });
    expect(md).toContain(
      `- restore HPF_FREQ @ ${PARAMS.HPF_FREQ.id}:0:0 — plan wanted 40, device answered unreadable at the last read (the pass stopped on a failed read)`,
    );
  });

  // A STEREO link copies the primary's Sweet Spot preset onto the secondary, and the preset is a
  // string the converging restore never writes — so a run that linked the pairs left CH2 on
  // CH1's preset under a verdict that said it was restored.
  it("puts back the Sweet Spot preset a sweep moved, and verifies it", async () => {
    const seed = populatedPlan();
    seed.nodeParams["ch2"] = { ...seed.nodeParams["ch2"], compEqType: 1, ssmcs: { sweetSpotData: 24 } };
    const table = installMockDevice(seed);
    const strings = new Map<string, string>([["91:1", "0024"]]);
    vi.mocked(vdGetStr).mockImplementation((id, _x, y) =>
      Promise.resolve(strings.get(`${id}:${y}`) ?? unwrittenText(id)),
    );
    vi.mocked(vdSetStr).mockImplementation((id, _x, y, v) => {
      strings.set(`${id}:${y}`, v);
      return Promise.resolve();
    });
    const inner = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, y, v) => {
      await inner(id, x, y, v);
      if (id === PARAMS.SIGNAL_TYPE.id && v === 1) strings.set("91:1", "0001");
    });

    const report = await runSelfTest(model, 0);

    // Premise: the sweep did move it.
    expect(vi.mocked(vdSet).mock.calls.some(([id, , , v]) => id === PARAMS.SIGNAL_TYPE.id && v === 1)).toBe(true);
    expect(table.size).toBeGreaterThan(0);
    expect(strings.get("91:1")).toBe("0024");
    expect(report.restored).toBe(true);
  });

  // The restore puts back the names the unit held, not the form this app sends: a channel's goes
  // without the control characters the package refuses, so a name holding one was replaced with
  // its stripped form — on a name nothing in the run had moved — under a verdict that said the
  // unit was restored.
  // `start` is what the unit holds when the run begins, `moved` what linking a pair leaves there; a
  // `{ preset }` is a channel the unit names with a preset, which only the package's read can tell.
  function heldNamesFixture(start: Record<string, HeldNameValue>, moved: Record<string, HeldNameValue> = {}) {
    installMockDevice(populatedPlan());
    const at = (id: string): string => {
      const nc = nameControl(model, id)!;
      return `${nc.param}:${nc.instances[0]}`;
    };
    const strings = new Map<string, HeldNameValue>(Object.entries(start).map(([id, name]) => [at(id), name]));
    const nameWrites: string[] = [];
    vi.mocked(vdGetStr).mockImplementation((id, _x, y) => {
      const name = strings.get(`${id}:${y}`);
      return Promise.resolve(name === undefined ? unwrittenText(id) : typeof name === "string" ? name : "");
    });
    vi.mocked(deviceReadHeldName).mockImplementation((_setting, id, y) => {
      const k = `${id}:${y}`;
      return Promise.resolve(strings.has(k) ? strings.get(k)! : "");
    });
    vi.mocked(vdSetStr).mockImplementation((id, _x, y, v) => {
      nameWrites.push(`${id}:${y}=${JSON.stringify(v)}`);
      strings.set(`${id}:${y}`, v);
      return Promise.resolve();
    });
    const inner = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, y, v) => {
      await inner(id, x, y, v);
      if (id === PARAMS.SIGNAL_TYPE.id && v === 1)
        for (const [node, name] of Object.entries(moved)) strings.set(at(node), name);
    });
    return { strings, nameWrites, at };
  }
  const CONTROL_CHAR_START = { ch1: "A\tB", ch3: "Vox" };
  const restoreLine = (at: string, held: string): string =>
    `restore ${at.replace(":", ":0:")}: still differs from ${held}, which this app cannot send`;

  it("leaves a held name nothing moved as the unit holds it", async () => {
    const { strings, nameWrites, at } = heldNamesFixture(CONTROL_CHAR_START);

    const report = await runSelfTest(model, 0);

    expect(nameWrites).toEqual([]);
    expect(strings.get(at("ch1"))).toBe("A\tB");
    expect(report.restored).toBe(true);
  });

  // Every read of a mixer channel's name in the run goes through the control package — the
  // second read of the side a strip does not use included, which read it as a raw string.
  it("reads every channel name through the control package, the unused side's included", async () => {
    const { at } = heldNamesFixture(CONTROL_CHAR_START);
    const before = [deviceReadText, deviceReadHeldName].map((f) => vi.mocked(f).mock.calls.length);

    await runSelfTest(model, 0);

    const [param, y] = at("ch1").split(":").map(Number);
    const here = ([, id, yy]: readonly unknown[]): boolean => id === param && yy === y;
    const [asText, asHeld] = [deviceReadText, deviceReadHeldName].map(
      (f, i) => vi.mocked(f).mock.calls.slice(before[i]).filter(here).length,
    );
    // The capture, the unused side's read and the restore's two comparisons read it as the unit
    // holds it.
    expect(asHeld).toBeGreaterThanOrEqual(4);
    // The fake's held read answers on its own; its text read is the one that goes through the raw
    // string read. Any other raw read of the address is one around the package.
    const raw = vi.mocked(vdGetStr).mock.calls.filter(([id, , yy]) => id === param && yy === y).length;
    expect(raw).toBe(asText);
  });

  it("puts back a moved name as it was held, and counts one it cannot send as not put back", async () => {
    const { strings, nameWrites, at } = heldNamesFixture(CONTROL_CHAR_START, { ch1: "moved", ch3: "moved" });

    const report = await runSelfTest(model, 0);

    // Premise: the sweep moved both.
    expect(vi.mocked(vdSet).mock.calls.some(([id, , , v]) => id === PARAMS.SIGNAL_TYPE.id && v === 1)).toBe(true);
    // The one this app can send as it was goes back; the one it cannot is not replaced with another.
    expect(strings.get(at("ch3"))).toBe("Vox");
    expect(nameWrites).toEqual([`${at("ch3")}="Vox"`]);
    expect(strings.get(at("ch1"))).toBe("moved");
    expect(report.restored).toBe(false);
    expect(report.errors).toContain(restoreLine(at("ch1"), '"A\\tB"'));
  });

  // Every name the capture read is compared, the blank ones included — the plan holds those as no
  // name, so a comparison built from the plan left them out — and exactly: a blank or a tab that
  // went is a difference, since the unit keeps a name as written. Only a name this app sends as it
  // was goes back; a preset is none.
  it("compares every name the capture read exactly, blank and preset ones included", async () => {
    const { strings, nameWrites, at } = heldNamesFixture(
      { ch1: "", ch2: "   ", ch3: "        X", ch4: "Vox\t", ch_5_6: { preset: "3" }, ch_7_8: { preset: "5" } },
      { ch1: "Moved", ch2: "Moved", ch3: "Moved", ch4: "Vox", ch_5_6: "Moved", ch_7_8: { preset: "6" } },
    );

    const report = await runSelfTest(model, 0);

    expect(nameWrites).toEqual([`${at("ch1")}=""`]);
    expect(strings.get(at("ch1"))).toBe("");
    expect(report.restored).toBe(false);
    for (const [id, held] of [
      ["ch2", '"   "'],
      ["ch3", '"        X"'],
      ["ch4", '"Vox\\t"'],
      ["ch_5_6", "the unit's preset name 3"],
      ["ch_7_8", "the unit's preset name 5"],
    ] as const)
      expect(report.errors, id).toContain(restoreLine(at(id), held));
  });

  // A bus's name has two addresses; the capture reads the first. The restore compares each with
  // what that address held before the sweep, so a right side the run never moved is left alone
  // rather than given the left side's name.
  it("leaves alone a bus's right-side name the run did not move", async () => {
    const { strings, nameWrites } = heldNamesFixture({});
    const r = (node: string): string => {
      const nc = nameControl(model, node)!;
      return `${nc.param}:${nc.instances[1]}`;
    };
    strings.set(r("bus.mix1"), "MixR");
    strings.set(r("bus.stream"), "StreamR");

    const report = await runSelfTest(model, 0);

    expect(nameWrites).toEqual([]);
    expect(strings.get(r("bus.mix1"))).toBe("MixR");
    expect(strings.get(r("bus.stream"))).toBe("StreamR");
    expect(report.restored).toBe(true);
  });

  it("refuses to sweep when a name it would put back cannot be read first", async () => {
    const { at } = heldNamesFixture(CONTROL_CHAR_START);
    const real = vi.mocked(vdGetStr).getMockImplementation()!;
    const nc = nameControl(model, "bus.mix1")!;
    let reads = 0;
    vi.mocked(vdGetStr).mockImplementation((id, x, y) =>
      // The capture's read of the right side passes; every read of it after that fails.
      id === nc.param && y === nc.instances[1] && ++reads >= 2 ? Promise.reject(new Error("timeout")) : real(id, x, y),
    );

    const report = await runSelfTest(model, 0);

    expect(at("ch1")).toBeDefined();
    expect(report.refusal).toBe("unreadable");
    expect(report.errors).toContain(`start name read name ${nc.param}:${nc.instances[1]}: timeout`);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  // A restore taken after the run — an interrupted one's — puts back the same names: what the
  // capture held travels with what the restore needs.
  it("puts back the held names in a restore taken after the run", async () => {
    const { strings, nameWrites, at } = heldNamesFixture(CONTROL_CHAR_START);
    const kept: PendingRestore = {
      model: model.id,
      original: { ...populatedPlan(), nodeNames: { ch1: "A\tB", ch3: "Vox" } },
      captured: new Map(),
      unrestorable: new Map(),
      writeBack: new Map(),
      preSweep: new Map(),
      heldNames: [
        { node: "ch1", y: 0, held: "A\tB" },
        { node: "ch3", y: 2, held: "Vox" },
      ],
    };
    strings.set(at("ch1"), "moved");
    strings.set(at("ch3"), "moved");

    const restore = await restoreSelfTest(model, kept, 0);

    expect(nameWrites).toEqual([`${at("ch3")}="Vox"`]);
    expect(strings.get(at("ch1"))).toBe("moved");
    expect(restore.restored).toBe(false);
    expect(restore.errors).toContain(restoreLine(at("ch1"), '"A\\tB"'));
  });

  // Two presets the sweep moved (CH1's and CH2's), with the restore's writes recorded in order.
  // `refuse` answers each preset write; the restore's numeric writes land in the table.
  function presetRestoreFixture(refuse: (y: number) => Error | null, onPreset?: (y: number) => void) {
    const seed = populatedPlan();
    for (const [id, preset] of [
      ["ch1", 5],
      ["ch2", 24],
    ] as const)
      seed.nodeParams[id] = { ...seed.nodeParams[id], compEqType: 1, ssmcs: { sweetSpotData: preset } };
    installMockDevice(seed);
    const strings = new Map<string, string>([
      ["91:0", "0005"],
      ["91:1", "0024"],
    ]);
    const writes: string[] = [];
    vi.mocked(vdGetStr).mockImplementation((id, _x, y) =>
      Promise.resolve(strings.get(`${id}:${y}`) ?? unwrittenText(id)),
    );
    vi.mocked(vdSetStr).mockImplementation((id, _x, y, v) => {
      writes.push(`str ${id}:${y}`);
      const err = id === 91 ? refuse(y) : null;
      if (err) return Promise.reject(err);
      strings.set(`${id}:${y}`, v);
      if (id === 91) onPreset?.(y);
      return Promise.resolve();
    });
    const inner = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, y, v) => {
      writes.push(`num ${id}:${x}:${y}`);
      await inner(id, x, y, v);
      if (id === PARAMS.SIGNAL_TYPE.id && v === 1) {
        strings.set("91:0", "0001");
        strings.set("91:1", "0001");
      }
    });
    return { writes };
  }

  // A refused preset stops the restore's writes there, as a refused write stops any operation on
  // the link: the strip of a node whose preset WAS accepted was rebuilt with nothing reading it
  // back, and what the restore had not yet put back stays as the sweep left it. Only reads follow.
  it("stops the restore at a refused preset and counts what it did not put back", async () => {
    const { writes } = presetRestoreFixture((y) => (y === 1 ? new Error("nak") : null));

    const report = await runSelfTest(model, 0);

    // Premise: there were addresses the restore writes back after the presets.
    expect(report.diag.unrestorable.length).toBeGreaterThan(0);
    const refusal = writes.lastIndexOf("str 91:1");
    expect(refusal).toBeGreaterThan(0);
    expect(writes.slice(refusal + 1)).toEqual([]);
    expect(report.restored).toBe(false);
    expect(report.errors).toContain("restore 91:0:1: nak");
    expect(report.errors.some((e) => e.startsWith("restore ch1: its Sweet Spot preset rebuilt the strip"))).toBe(true);
    // The refused preset, the node the accepted one left unconfirmed, and each address the
    // restore did not write back that the sweep had left different.
    const writtenBack = [...report.diag.unrestorable, ...report.diag.captureUnheld];
    const leftBehind = report.residual.filter(
      (m) => m.pass === -1 && writtenBack.some((u) => u.endsWith(` ${m.paramId}:${m.x}:${m.y}`)),
    );
    expect(leftBehind.length).toBeGreaterThan(0);
    expect(report.restoreResidual).toBe(2 + leftBehind.length);
  });

  // A cancel taken between two presets is a cancel: the second preset is not sent, nothing after
  // it is written, and the node whose preset went out is named as unconfirmed.
  it("stops the restore on a cancel between two presets and reports it as cancelled", async () => {
    const controller = new AbortController();
    const { writes } = presetRestoreFixture(
      () => null,
      (y) => {
        if (y === 0) controller.abort();
      },
    );

    const report = await runSelfTest(model, 0, controller.signal);

    // Premise: the cancel landed in the restore, which is the only phase that writes a preset.
    expect(report.phase).toBe("restore");
    expect(writes.filter((w) => w.startsWith("str 91:"))).toEqual(["str 91:0"]);
    const accepted = writes.lastIndexOf("str 91:0");
    expect(writes.slice(accepted + 1)).toEqual([]);
    expect(report.aborted).toBe(true);
    expect(report.restored).toBe(false);
    expect(report.errors.some((e) => e.startsWith("restore ch1: its Sweet Spot preset rebuilt the strip"))).toBe(true);
  });

  // Once the last preset has gone out, a cancel lands in the converge behind the presets: both
  // strips were rebuilt and that converge did not finish reading them back.
  it.each([
    ["while the last preset is sent", "last-preset"],
    ["on the converge's first read behind the presets", "reconverge"],
  ] as const)("names every strip a restored preset rebuilt when cancelled %s", async (_label, at) => {
    const controller = new AbortController();
    let presetsDone = false;
    const { writes } = presetRestoreFixture(
      () => null,
      (y) => {
        if (y !== 1) return;
        presetsDone = true;
        if (at === "last-preset") controller.abort();
      },
    );
    const read = vi.mocked(vdGet).getMockImplementation()!;
    vi.mocked(vdGet).mockImplementation(async (id, x, y) => {
      const got = await read(id, x, y);
      if (at === "reconverge" && presetsDone) controller.abort();
      return got;
    });

    const report = await runSelfTest(model, 0, controller.signal);

    // Premise: the cancel landed in the restore, after both presets, and nothing followed it.
    expect(report.phase).toBe("restore");
    expect(controller.signal.aborted).toBe(true);
    expect(writes.filter((w) => w.startsWith("str "))).toEqual(["str 91:0", "str 91:1"]);
    expect(writes.slice(writes.lastIndexOf("str 91:1") + 1)).toEqual([]);
    expect(report.aborted).toBe(true);
    expect(report.restored).toBe(false);
    for (const node of ["ch1", "ch2"])
      expect(report.errors.some((e) => e.startsWith(`restore ${node}: its Sweet Spot preset rebuilt the strip`))).toBe(
        true,
      );
  });

  it("reports residual mismatches when the device ignores a write", async () => {
    const table = installMockDevice(populatedPlan());
    // CH_ON (param 140) is accepted but never stored — a stuck parameter.
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (id !== 140) table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });
    const report = await runSelfTest(model, 0);
    expect(report.ok).toBe(false);
    expect(report.residual.some((m) => m.paramId === 140)).toBe(true);
  });

  // URX44V has no unverified mappings, so the per-guess verdicts guard nothing here:
  // every address a stopped pass left behind goes to the report's "Other device
  // divergence (confirmed params)" section and prints as "wrote X, read Y". Those params
  // were never written and never re-read, so one refused write read as the unit
  // disagreeing about hundreds of them — a fidelity finding the run never made.
  it("does not report the diff a stopped pass was midway through as device divergence", async () => {
    const table = installMockDevice(populatedPlan());
    const faderId = PARAMS.CH_FADER.id;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (id === faderId) return Promise.reject(new Error("device busy"));
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });

    const report = await runSelfTest(model, 0);

    // Premise: this model has no guess verdicts, and the run did leave a residual.
    expect(report.unverified).toEqual([]);
    expect(report.residual.length).toBeGreaterThan(0);
    expect(report.ok).toBe(false);
    // Every sweep-pass entry is marked as one the run never got to compare…
    expect(report.residual.filter((m) => m.pass >= 0 && !m.stoppedOn)).toEqual([]);
    // …and the report says so under its own heading instead of as a finding.
    const md = formatSelfTestReport(report);
    expect(md).toContain("## Not settled");
    expect(md).toContain("still differing when the run stopped");
    expect(md).not.toContain("## Other device divergence");
  });

  it("cancels mid-run via an abort signal: skips remaining passes and restore, still disconnects", async () => {
    installMockDevice(populatedPlan());
    const controller = new AbortController();
    // Abort once the device has been written to, so the run is cancelled in flight.
    vi.mocked(vdSet).mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve();
    });
    const report = await runSelfTest(model, 0, controller.signal);
    expect(report.aborted).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.restored).toBe(false);
    // A cancelled run does not sweep all passes.
    expect(report.phase).not.toBe("done");
    expect(vi.mocked(vdDisconnect)).toHaveBeenCalled();
  });

  it("does not start any pass when the signal is already aborted", async () => {
    installMockDevice(populatedPlan());
    const report = await runSelfTest(model, 0, AbortSignal.abort());
    expect(report.aborted).toBe(true);
    expect(report.written).toBe(0);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(vi.mocked(vdDisconnect)).toHaveBeenCalled();
    // …and it says the unit was not touched, rather than a restore that did not happen.
    expect(cancelledBeforeWriting(report)).toBe(true);
    expect(formatSelfTestReport(report)).toContain(
      "- Restored: not applicable — the run was canceled before it wrote anything",
    );
  });

  // A cancel inside the first pass is NOT one of those: commands have gone out, though
  // `written` is still 0 there, since the pass that sent them never reached its tally.
  it("does not call a cancel inside the sweep one that wrote nothing", async () => {
    installMockDevice(populatedPlan());
    const controller = new AbortController();
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      controller.abort();
      return realSet(id, x, y, v);
    });
    const report = await runSelfTest(model, 0, controller.signal);
    expect(report.aborted).toBe(true);
    expect(vi.mocked(vdSet)).toHaveBeenCalled();
    expect(cancelledBeforeWriting(report)).toBe(false);
  });

  // Nothing was read and nothing was written, so it is a run that did not start — the same
  // "refused" a pre-sweep refusal is, with its own reason so the status can name it, and not
  // a restore the run failed to make.
  it("aborts on model mismatch without writing, and disconnects", async () => {
    installMockDevice(populatedPlan());
    vi.mocked(vdConnect).mockResolvedValue({ model: "URX22", label: "URX22", firmware: "", epoch: 1 });
    const report = await runSelfTest(model, 0);
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("URX22");
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(vi.mocked(vdDisconnect)).toHaveBeenCalled();
    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("modelMismatch");
    expect(formatSelfTestReport(report)).toContain("- Restored: not applicable — the run refused to start");
  });

  it("sweeps insert FX one node per kind and writes the modeled ON/OFF after the selector", () => {
    // A captured "selected but bypassed" effect: the sweep may re-select effects
    // because the ON/OFF (bypass) switch is modeled (insertFxOn) and emitted
    // after the selector, overriding the device's auto-engage — the restore then
    // puts the bypass back.
    const original = populatedPlan();
    // A real capture reads insertFxOn on every insert-capable node; mirror that.
    for (const id of ["ch1", "ch2", "ch3", "ch4"]) {
      original.nodeParams[id] = { ...original.nodeParams[id], insertFxOn: id !== "ch1" };
    }
    original.nodeParams["ch1"] = {
      ...original.nodeParams["ch1"],
      insertFx: 1794,
      insertFxParams: { "6": -1000 },
    };
    original.nodeParams["bus.mix1"] = { insertFx: 1794, insertFxOn: true };
    for (let pass = 0; pass < PASSES; pass++) {
      const plan = perturbedPlan(model, original, pass);
      // Stale engine params never survive the sweep: they belong to the captured
      // effect, and writing them into a freshly selected engine would be nonsense.
      for (const np of Object.values(plan.nodeParams)) expect(np.insertFxParams).toBeUndefined();
      // At most one active effect per kind (device-wide 1-of-N slot exclusivity),
      // holding exactly this pass's option.
      const held = Object.values(plan.nodeParams)
        .map((np) => np.insertFx)
        .filter((v): v is number => v !== undefined && v !== INSERT_FX_NONE);
      const inputOpt = INSERT_FX_OPTIONS[pass % INSERT_FX_OPTIONS.length].value;
      const outputOpt = OUTPUT_INSERT_FX_OPTIONS[pass % OUTPUT_INSERT_FX_OPTIONS.length].value;
      const expected = [inputOpt, outputOpt].filter((v) => v !== INSERT_FX_NONE);
      expect(held.sort()).toEqual(expected.sort());
      // The ON/OFF switch is written only for effect-bearing nodes, after their
      // selector (the device auto-engages on selection; the plan's state must
      // land last). The receiving input rotates across the mono channels per pass.
      const activeIn = ["ch1", "ch2", "ch3", "ch4"][pass % 4];
      const cmds = planToCommands(model, plan);
      if (inputOpt === INSERT_FX_NONE) {
        expect(cmds.filter((c) => c.node === activeIn).map((c) => c.name)).not.toContain("INSERT_FX_ON");
      } else {
        const names = cmds.filter((c) => c.node === activeIn && c.name.startsWith("INSERT_FX")).map((c) => c.name);
        expect(names).toEqual(["INSERT_FX", "INSERT_FX_ON"]);
      }
      // ch1's captured bypass (false) is flipped by perturb, so whenever ch1 is
      // the active holder its switch write is 1.
      if (activeIn === "ch1" && inputOpt !== INSERT_FX_NONE) {
        expect(cmds.find((c) => c.node === "ch1" && c.name === "INSERT_FX_ON")!.vdValue).toBe(1);
      }
      if (inputOpt === INSERT_FX_NONE && outputOpt === INSERT_FX_NONE) {
        expect(cmds.filter((c) => c.name === "INSERT_FX_ON")).toEqual([]);
      }
    }
  });

  it("never sweeps a rate-locked insert FX option (Pitch Fix above 48 kHz)", () => {
    const original = populatedPlan();
    original.sampleRate = 96000;
    for (let pass = 0; pass < PASSES; pass++) {
      const plan = perturbedPlan(model, original, pass);
      for (const np of Object.values(plan.nodeParams)) expect(np.insertFx).not.toBe(512);
    }
  });

  it("perturbed plans are silent — faders floored, oscillator and phantom off", () => {
    // A hot gain and the master up. +48V and the oscillator are seeded OFF: the sweep flips every
    // on/off before the silence pass runs, so an ON seed is off before the floor sees it and the
    // case would pass with the floor taken out.
    const original = populatedPlan();
    for (const ch of ["ch3", "ch4"]) setExclusiveConnection(original, "in.micline_3_4:out", `${ch}:in`, "source");
    setExclusiveConnection(original, "in.micline_1_2:out", "ch2:in", "source");
    original.nodeParams["in.micline_1_2"] = { gainL: 40, phantomL: false, phantomR: false };
    original.nodeParams["in.micline_3_4"] = { phantomL: false, phantomR: false, hiZL: false, hiZR: false };
    original.nodeParams["bus.stereo"] = { on: true, level: 5 };
    original.nodeParams["bus.osc"] = { osc: { on: false, level: -6, mode: 0, freq: 1000 } };

    const plan = perturbedPlan(model, original, 0);
    expect(plan.nodeParams["bus.osc"]?.osc?.on).toBe(false);
    expect(Object.values(plan.nodeParams).some((np) => np.phantomL || np.phantomR)).toBe(false);

    const cmds = planToCommands(model, plan);
    // Oscillator generator off, no phantom, and every fader / send level floored.
    expect(cmds.find((c) => c.name === "OSC_ON")!.vdValue).toBe(0);
    expect(cmds.filter((c) => c.name === "PHANTOM").length, "the premise: every jack's +48V is sent").toBe(4);
    expect(cmds.filter((c) => c.name === "PHANTOM").every((c) => c.vdValue === 0)).toBe(true);
    const faders = cmds.filter((c) => /FADER|SEND_LEVEL/.test(c.name));
    expect(faders.length).toBeGreaterThan(0);
    expect(faders.every((c) => c.vdValue === VD_LEVEL_OFF)).toBe(true);
  });
});

// The silence pass on its own, over +48V on both MIC/LINE nodes' jacks.
it("floorSilent turns every jack's +48V off", () => {
  const plan = emptyPlan("URX44V");
  plan.nodeParams["in.micline_3_4"] = { phantomL: true, phantomR: false };
  plan.nodeParams["in.micline_1_2"] = { phantomL: false, phantomR: true };
  floorSilent(plan);
  expect(plan.nodeParams["in.micline_3_4"]).toEqual({ phantomL: false, phantomR: false });
  expect(plan.nodeParams["in.micline_1_2"]).toEqual({ phantomL: false, phantomR: false });
});

// The side of a mic strip the unit is not using — the SSMCS values of a channel in COMP → EQ,
// the gate / compressor / EQ values of one in SSMCS — has no command in the captured plan and
// none in any pass, and the unit writes there itself: switching the COMP/EQ type refills the
// side that comes into use, announcing that side's values at their defaults together with the
// type. So the run reads that side before the sweep and writes it back after the restore.
describe("runSelfTest and the side of a mic strip the unit is not using", () => {
  const y = channelControl(model, "ch1")!.y;
  const TYPE = PARAMS.COMP_EQ_TYPE.id;
  const THRESHOLD = `${PARAMS.SSMCS_COMP_THRESHOLD.id}:0:${y}`;
  const OUT_GAIN = `${PARAMS.SSMCS_OUT_GAIN.id}:0:${y}`;

  /** A unit that puts a strip's SSMCS values at their defaults when its type goes to SSMCS. */
  function installRefillingDevice(): Map<string, number> {
    const table = installMockDevice(populatedPlan());
    table.set(THRESHOLD, 23).set(OUT_GAIN, 360);
    const store = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation((id, x, yy, v) => {
      if (id === TYPE && v === COMP_EQ_SSMCS && (table.get(`${id}:${x}:${yy}`) ?? 0) !== v) {
        table.set(`${PARAMS.SSMCS_COMP_THRESHOLD.id}:0:${yy}`, 100);
        table.set(`${PARAMS.SSMCS_OUT_GAIN.id}:0:${yy}`, 180);
      }
      return store(id, x, yy, v);
    });
    return table;
  }
  const writesTo = (key: string): number[] =>
    vi
      .mocked(vdSet)
      .mock.calls.filter(([id, x, yy]) => `${id}:${x}:${yy}` === key)
      .map(([, , , v]) => v);

  it("puts back what a type switch refilled, and counts it as restored", async () => {
    const table = installRefillingDevice();
    const report = await runSelfTest(model, 0);

    expect(writesTo(`${TYPE}:0:${y}`), "the premise: a pass switched CH 1 to SSMCS").toContain(COMP_EQ_SSMCS);
    expect(table.get(`${TYPE}:0:${y}`), "the premise: the type itself is back").toBe(0);
    expect(report.phase).toBe("done");
    expect([table.get(THRESHOLD), table.get(OUT_GAIN)]).toEqual([23, 360]);
    expect(report.restored).toBe(true);
    expect(report.diag.unusedSide).toEqual(expect.arrayContaining([`SSMCS_COMP_THRESHOLD ${THRESHOLD}`]));
    // Only strips have another side: nothing of the buses or the routing is in the set.
    expect(report.diag.unusedSide.filter((line) => !line.startsWith("SSMCS_"))).toEqual([]);
  });

  // The SSMCS internal Threshold is kept and checked through the read every comparison takes: a
  // reading outside 0..200 is a failed read there too, never a value to put back, to send again or to
  // call restored, and the report names the setting and the value whatever the next read answers.
  const REFUSED = (key: string) => `${key}: SSMCS_COMP_THRESHOLD: read 201, not an integer from 0 to 200`;
  const answering = (key: string, answer: (n: number) => number | undefined) => {
    const read = vi.mocked(vdGet).getMockImplementation()!;
    let n = 0;
    vi.mocked(vdGet).mockImplementation((id, x, yy) => {
      if (`${id}:${x}:${yy}` !== key) return read(id, x, yy);
      const v = answer(++n);
      return v === undefined ? read(id, x, yy) : Promise.resolve(v);
    });
  };
  const sends = (key: string, value: number) => writesTo(key).filter((v) => v === value).length;

  it("names the setting and the value when the unused side's read is refused, and does not sweep", async () => {
    installRefillingDevice();
    answering(THRESHOLD, (n) => (n === 1 ? 201 : undefined));
    const report = await runSelfTest(model, 0);
    expect(report.refusal).toBe("unreadable");
    expect(report.errors).toContain(
      "unused-side read CH 1: SSMCS_COMP_THRESHOLD: read 201, not an integer from 0 to 200",
    );
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  // The capture's read of CH 1 fails first (its CH ON times out once), so CH 1 is a node the capture
  // could not read; the unused side's read then refuses an internal value. That is a failure of its
  // own, and the run stops before its first write whatever the capture's read did.
  it.each([
    ["SSMCS_COMP_THRESHOLD", PARAMS.SSMCS_COMP_THRESHOLD.id, 201],
    ["SSMCS_COMP_MAKEUP", PARAMS.SSMCS_COMP_MAKEUP.id, -1],
  ])(
    "stops before writing when the unused side refuses %s after the capture failed on CH 1",
    async (name, paramId, value) => {
      installRefillingDevice();
      answering(`${paramId}:0:${y}`, (n) => (n === 1 ? value : undefined));
      const read = vi.mocked(vdGet).getMockImplementation()!;
      let onReads = 0;
      vi.mocked(vdGet).mockImplementation((id, x, yy) =>
        id === PARAMS.CH_ON.id && yy === y && ++onReads === 1 ? Promise.reject(new Error("timeout")) : read(id, x, yy),
      );
      const report = await runSelfTest(model, 0);
      expect(onReads, "the premise: the capture read CH 1's ON and failed").toBeGreaterThan(0);
      expect(report.phase).toBe("refused");
      expect(report.errors).toContain(`unused-side read CH 1: ${name}: read ${value}, not an integer from 0 to 200`);
      expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    },
  );

  // CH 2 in SSMCS mode, its Threshold read by the capture itself: a refused answer there leaves the
  // strip unread, and the run stops before its first write.
  it("stops before writing when the capture's own read of the internal Threshold is refused", async () => {
    const table = installRefillingDevice();
    const y2 = channelControl(model, "ch2")!.y;
    const ch2 = `${PARAMS.SSMCS_COMP_THRESHOLD.id}:0:${y2}`;
    table.set(`${TYPE}:0:${y2}`, COMP_EQ_SSMCS).set(ch2, 23);
    answering(ch2, (n) => (n === 1 ? 201 : undefined));
    const report = await runSelfTest(model, 0);
    expect(report.errors).toContain("CH 2: SSMCS_COMP_THRESHOLD: read 201, not an integer from 0 to 200");
    expect(report.phase).toBe("refused");
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  it("keeps no out-of-range reading of the internal Threshold to write back", async () => {
    // The unused side's read takes it through the readback (23), the pre-sweep read answers 201.
    installRefillingDevice();
    answering(THRESHOLD, (n) => (n === 2 ? 201 : undefined));
    const report = await runSelfTest(model, 0);
    expect(report.errors).toContain(`pre-sweep read ${REFUSED(THRESHOLD)}`);
    expect(writesTo(THRESHOLD)).not.toContain(201);
    expect(report.restored).not.toBe(true);
  });

  it.each([
    ["every check after the write-back", (n: number) => n > 0],
    ["the first check only", (n: number) => n === 1],
  ])("sends the write-back once and calls it a failed check when %s reads out of range", async (_, refused) => {
    installRefillingDevice();
    let checks = 0;
    answering(THRESHOLD, () => (writesTo(THRESHOLD).includes(23) && refused(++checks) ? 201 : undefined));
    const report = await runSelfTest(model, 0);
    expect(sends(THRESHOLD, 23), "the write-back, and nothing again").toBe(1);
    expect(report.errors).toContain(`restore verify ${REFUSED(THRESHOLD)}`);
    expect(report.restored).toBe(false);
  });

  // CH 2 in SSMCS mode: its Threshold is in the captured plan, and the check of that plan against the
  // unit is the second read of it. A refused answer there stays in the report when the next read is
  // an ordinary one.
  it("keeps a refused reading from the check of the captured plan", async () => {
    const table = installRefillingDevice();
    const y2 = channelControl(model, "ch2")!.y;
    const ch2 = `${PARAMS.SSMCS_COMP_THRESHOLD.id}:0:${y2}`;
    table.set(`${TYPE}:0:${y2}`, COMP_EQ_SSMCS).set(ch2, 23);
    answering(ch2, (n) => (n === 2 ? 201 : undefined));
    const report = await runSelfTest(model, 0);
    expect(report.errors).toContain("capture check SSMCS_COMP_THRESHOLD: read 201, not an integer from 0 to 200");
    expect(writesTo(ch2)).not.toContain(201);
  });

  // A value written back can be reset by a later write of the same set, and nothing converges
  // behind this write-back: here the ratio's write puts the output gain at its default.
  it("writes again what a later write of the same set reset", async () => {
    const table = installRefillingDevice();
    const refill = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, yy, v) => {
      await refill(id, x, yy, v);
      if (id === PARAMS.SSMCS_COMP_RATIO.id) table.set(`${PARAMS.SSMCS_OUT_GAIN.id}:0:${yy}`, 180);
    });

    const report = await runSelfTest(model, 0);

    expect(table.get(OUT_GAIN)).toBe(360);
    expect(writesTo(OUT_GAIN), "the first pass, then the one address the ratio reset").toEqual([360, 360]);
    expect(report.restored).toBe(true);
  });

  // A unit that will not keep the value is tried a bounded number of times, and then counted.
  it("counts an address the unit will not keep, after a bounded number of tries", async () => {
    const table = installRefillingDevice();
    const refill = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, yy, v) => {
      await refill(id, x, yy, v);
      if (`${id}:${x}:${yy}` === OUT_GAIN) table.set(OUT_GAIN, 180);
    });

    const report = await runSelfTest(model, 0);

    expect(writesTo(OUT_GAIN)).toEqual([360, 360, 360]);
    expect(report.restored).toBe(false);
    expect(report.restoreResidual).toBe(1);
    expect(report.residual.filter((r) => r.name === "SSMCS_OUT_GAIN")).toEqual([
      expect.objectContaining({ y, expected: 360, actual: 180 }),
    ]);
  });

  // A refused write is reported where it happened, and the address is tried again on the next
  // pass like any other that still differs — and counted once the passes are spent.
  it("reports a write-back write the unit refuses, tries it again, and counts it", async () => {
    const table = installRefillingDevice();
    const refill = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, yy, v) => {
      if (`${id}:${x}:${yy}` === OUT_GAIN) throw new Error("refused");
      await refill(id, x, yy, v);
    });

    const report = await runSelfTest(model, 0);

    expect(table.get(OUT_GAIN), "the premise: the type switch refilled it").toBe(180);
    expect(writesTo(OUT_GAIN)).toEqual([360, 360, 360]);
    expect(report.errors.filter((e) => e === `restore ${OUT_GAIN}: refused`)).toHaveLength(3);
    expect(report.residual.filter((r) => r.name === "SSMCS_OUT_GAIN")).toEqual([
      expect.objectContaining({ y, expected: 360, actual: 180 }),
    ]);
    expect(report.restored).toBe(false);
  });

  // A read that fails while checking the write-back says nothing about the value: it is an
  // error, not a match and not a mismatch with a number in it, and the run is not restored.
  it("reports a read that fails while checking the write-back, and does not call the run restored", async () => {
    installRefillingDevice();
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    vi.mocked(vdGet).mockImplementation((id, x, yy) => {
      const writtenBack = vi.mocked(vdSet).mock.calls.some(([i, xx, yyy]) => `${i}:${xx}:${yyy}` === OUT_GAIN);
      if (writtenBack && `${id}:${x}:${yy}` === OUT_GAIN) return Promise.reject(new Error("read timeout"));
      return answer(id, x, yy);
    });

    const report = await runSelfTest(model, 0);

    expect(writesTo(OUT_GAIN).length, "the premise: the write-back wrote it").toBeGreaterThan(0);
    expect(report.errors).toContain(`restore verify ${OUT_GAIN}: read timeout`);
    expect(report.residual.filter((r) => r.name === "SSMCS_OUT_GAIN")).toEqual([]);
    expect(report.restoreResidual).toBeGreaterThan(0);
    expect(report.restored).toBe(false);
  });

  // The capture reads a channel in COMP → EQ without touching its SSMCS values, so a failure
  // there shows only in the read of the other side. A pass could change that side and nothing
  // would hold what it was: the run does not start.
  it("does not start when the other side cannot be read", async () => {
    installRefillingDevice();
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    vi.mocked(vdGet).mockImplementation((id, x, yy) =>
      id === PARAMS.SSMCS_OUT_GAIN.id ? Promise.reject(new Error("read timeout")) : answer(id, x, yy),
    );

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("unreadable");
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(report.errors.some((e) => e.startsWith("refusing to sweep: the side"))).toBe(true);
  });

  // A channel that has never run SSMCS answers its Sweet Spot Data with an empty string, which names no preset. The
  // side holds no preset to put back, so the run reads the rest of it and goes on.
  it("starts when the other side has never loaded a Sweet Spot preset", async () => {
    installRefillingDevice();
    const text = vi.mocked(vdGetStr).getMockImplementation()!;
    vi.mocked(vdGetStr).mockImplementation((id, x, yy) =>
      id === PARAMS.SWEET_SPOT_DATA.id ? Promise.resolve("") : text(id, x, yy),
    );

    const report = await runSelfTest(model, 0);

    expect(report.errors.filter((e) => e.startsWith("unused-side read"))).toEqual([]);
    expect(report.refusal).toBeUndefined();
    expect(report.phase).toBe("done");
  });

  // The read of the other side walks the whole unit again, so a cancel that does not reach
  // it holds the link (and every other device action) until that walk ends. The cancel lands
  // on the first SSMCS read of CH 1, which is a COMP → EQ channel: only this read asks there.
  // What the bound separates is stopping inside the group being read from reading the rest
  // of the unit — several hundred reads without the signal.
  it("stops reading the other side on a cancel, and writes nothing", async () => {
    installRefillingDevice();
    const controller = new AbortController();
    const answer = vi.mocked(vdGet).getMockImplementation()!;
    let afterCancel = 0;
    vi.mocked(vdGet).mockImplementation((id, x, yy) => {
      if (controller.signal.aborted) afterCancel++;
      else if (`${id}:${x}:${yy}` === THRESHOLD) controller.abort();
      return answer(id, x, yy);
    });

    const report = await runSelfTest(model, 0, controller.signal);

    expect(controller.signal.aborted, "the premise: the other side's read reached CH 1's SSMCS").toBe(true);
    expect(report.aborted).toBe(true);
    expect(report.phase).toBe("readback");
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(afterCancel).toBeLessThan(40);
    expect(vi.mocked(vdDisconnect)).toHaveBeenCalled();
  });
});

// A MIX's colour the unit answers outside the palette before anything is written — at the capture's read of
// the unit, or at the check of the captured plan against it — is a reading its setting refuses: the run
// declines without writing, whatever a later read of the address answers.
describe("runSelfTest and a MIX's colour outside the palette", () => {
  const MIX1_L = `${PARAMS.MIX_COLOR.id}:0:0`;
  const MIX1_R = `${PARAMS.MIX_COLOR.id}:0:1`;
  const coloured = (): Plan => {
    const plan = populatedPlan();
    plan.nodeColors["bus.mix1"] = "#e8913a";
    return plan;
  };
  /** The unit answers 11 at `key` on its `nth` read, and as it holds otherwise. */
  const outsideOnce = (key: string, nth: number): void => {
    const read = vi.mocked(vdGet).getMockImplementation()!;
    let reads = 0;
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      `${id}:${x}:${y}` === key && ++reads === nth ? Promise.resolve(11) : read(id, x, y),
    );
  };

  it.each([
    ["the capture's read", MIX1_L, 1, "bus.mix1"],
    ["the check of the captured plan", MIX1_R, 1, MIX1_R],
  ])("declines without writing when %s refuses it", async (_, key, nth, named) => {
    installMockDevice(coloured());
    outsideOnce(key, nth);
    const report = await runSelfTest(model, 0);
    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("unreadable");
    expect(report.errors.some((e) => e.startsWith(`refusing to sweep: the MIX colour at ${named}`))).toBe(true);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  // The control: the same unit, every answer inside the palette, runs and puts the colour back.
  it("runs when every colour answer is inside the palette", async () => {
    const table = installMockDevice(coloured());
    const report = await runSelfTest(model, 0);
    expect(report.phase).toBe("done");
    expect(report.errors.filter((e) => e.includes("MIX colour"))).toEqual([]);
    expect([table.get(MIX1_L), table.get(MIX1_R)]).toEqual([1, 1]);
  });
});

describe("runSelfTest and the ON slot of an insert-FX engine no channel holds", () => {
  const GUITAR_ON = `${ENGINE_GUITAR}:0:1`;
  const SELECTOR = PARAMS.INSERT_FX.id;
  const guitar = (v: number): boolean => v >= 256 && v <= 259;
  const writesTo = (key: string): number[] =>
    vi
      .mocked(vdSet)
      .mock.calls.filter(([id, x, yy]) => `${id}:${x}:${yy}` === key)
      .map(([, , , v]) => v);

  /** A unit whose Guitar Amp engine turns its ON slot on when an input selects a Guitar Amp
   *  type, and whose release leaves it there — the run in which nothing else puts it back. */
  function installStickyEngine(seed: Plan): Map<string, number> {
    const table = installMockDevice(seed);
    const store = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation((id, x, yy, v) => {
      if (id === SELECTOR && guitar(v)) table.set(GUITAR_ON, 1);
      return store(id, x, yy, v);
    });
    return table;
  }

  it("puts slot 1 back when a release left it on, and counts it as restored", async () => {
    const table = installStickyEngine(populatedPlan());
    expect(table.get(GUITAR_ON) ?? 0, "the premise: slot 1 starts off").toBe(0);

    const report = await runSelfTest(model, 0);

    expect(
      vi.mocked(vdSet).mock.calls.some(([id, , , v]) => id === SELECTOR && guitar(v)),
      "the premise: a pass selected a Guitar Amp type",
    ).toBe(true);
    expect(report.phase).toBe("done");
    expect(report.diag.idleEngineOn).toEqual([GUITAR_ON]);
    expect(table.get(GUITAR_ON)).toBe(0);
    expect(writesTo(GUITAR_ON)).toEqual([0]);
    expect(report.restored).toBe(true);
  });

  it("counts slot 1 when the unit will not keep it off", async () => {
    const table = installStickyEngine(populatedPlan());
    const sticky = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, yy, v) => {
      await sticky(id, x, yy, v);
      if (`${id}:${x}:${yy}` === GUITAR_ON) table.set(GUITAR_ON, 1);
    });

    const report = await runSelfTest(model, 0);

    expect(report.restored).toBe(false);
    expect(report.residual.filter((r) => r.paramId === ENGINE_GUITAR)).toEqual([
      expect.objectContaining({ x: 0, y: 1, expected: 0, actual: 1 }),
    ]);
  });

  // Held by a channel, slot 1 follows that channel's ON, which the restore writes; a write of
  // slot 1 under a holder is not one anything has confirmed.
  it("does not write slot 1 while a channel holds the engine", async () => {
    const seed = populatedPlan();
    seed.nodeParams.ch1 = { ...seed.nodeParams.ch1, insertFx: 256, insertFxOn: true };
    installStickyEngine(seed);

    const report = await runSelfTest(model, 0);

    expect(report.phase).toBe("done");
    expect(report.diag.idleEngineOn).toEqual([]);
    expect(writesTo(GUITAR_ON)).toEqual([]);
  });

  it("names slot 1 only on the models it is written on, and only with every insert-FX channel read", () => {
    const plan = populatedPlan();
    expect(idleEngineOnCommands(model, plan, new Set()).map((c) => `${c.paramId}:${c.x}:${c.y}`)).toEqual([GUITAR_ON]);
    // Written through the package's own setting for the engine's On while no input holds it.
    expect(idleEngineOnCommands(model, plan, new Set()).map((c) => c.setting)).toEqual([
      { model: model.id, id: "insert-fx.guitar-engine.on", target: {} },
    ]);
    for (const id of ["URX22", "URX44"] as const) {
      const other = getModel(id);
      expect(idleEngineOnCommands(other, emptyPlan(id), new Set()), id).toEqual([]);
    }
    const insertChannel = model.nodes.find((n) => insertFxControl(model, n.id))!.id;
    expect(idleEngineOnCommands(model, plan, new Set([insertChannel]))).toEqual([]);
    const plain = model.nodes.find((n) => !insertFxControl(model, n.id))!.id;
    expect(
      idleEngineOnCommands(model, plan, new Set([plain])),
      "an unread node with no insert FX holds nothing",
    ).toHaveLength(1);
    expect(IDLE_ENGINE_ON.URX22 ?? [], "nothing is written on a model it is not confirmed on").toEqual([]);
  });
});

describe("unverified-guess workflow (URX44)", () => {
  const m44 = getModel("URX44");

  function seed44(): Plan {
    const plan = emptyPlan("URX44");
    ensureFixedConnections(m44, plan);
    return plan;
  }

  function installMock44(seed: Plan): Map<string, number> {
    const table = new Map<string, number>();
    for (const c of planToCommands(m44, seed)) table.set(`${c.paramId}:${c.x}:${c.y}`, c.vdValue);
    vi.mocked(vdConnect).mockResolvedValue({ model: "URX44", label: "URX44", firmware: "", epoch: 1 });
    vi.mocked(vdDisconnect).mockResolvedValue(undefined);
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      const k = `${id}:${x}:${y}`;
      return Promise.resolve(table.has(k) ? table.get(k)! : unwrittenAnswer(id, x, y));
    });
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });
    // As in installMockDevice: without this the name read answers undefined and every
    // URX44 case runs with a channel-name error per channel in its report.
    vi.mocked(vdGetStr).mockImplementation((id) => Promise.resolve(unwrittenText(id)));
    return table;
  }

  it("has no static collisions: the URX44 D.Gain addresses are the URX44V's source table, inventing none", () => {
    expect(auditUnverified("URX44")).toEqual([]);
    const sources = m44.nodes.filter((n) => D_GAIN_SOURCES[n.id]);
    expect(sources.length, "the premise: URX44 has digital sources").toBeGreaterThan(0);
    const guessed = [...unverifiedAddresses(m44)].filter(([, key]) => key === "dgain-source").map(([a]) => a);
    expect(new Set(guessed)).toEqual(
      new Set(sources.flatMap((n) => D_GAIN_SOURCES[n.id].instances.map((y) => `${D_GAIN_SOURCES[n.id].id}:${y}`))),
    );
  });

  it("suppressing dgain-source drops every URX44 D.Gain write but leaves other params", () => {
    const original = seed44();
    for (const n of m44.nodes) if (D_GAIN_SOURCES[n.id]) original.nodeParams[n.id] = { dGain: 6 };
    original.nodeParams["in.micline_1_2"] = { clipSafeL: true, clipSafeR: true };
    const plan = perturbedPlan(m44, original, 0, new Set(["dgain-source"]));
    expect(Object.values(plan.nodeParams).some((np) => np.dGain !== undefined)).toBe(false);
    const cmds = planToCommands(m44, plan);
    expect(cmds.some((c) => c.name === "D_GAIN")).toBe(false);
    expect(
      cmds.some((c) => c.name === "CLIP_SAFE"),
      "the positive control: the jack's Clip Safe goes out",
    ).toBe(true);
  });

  it("floors a source's D.Gain to its device minimum", () => {
    const original = seed44();
    original.nodeParams["in.aux"] = { dGain: 12 };
    const plan = perturbedPlan(m44, original, 0);
    expect(plan.nodeParams["in.aux"]?.dGain).toBe(D_GAIN_MIN_DB);
  });

  it("sweeps input source across real ports (not just the captured selection)", () => {
    const plan = perturbedPlan(m44, seed44(), 0);
    expect(plan.connections.some((c) => c.kind === "source")).toBe(true);
    const cmds = planToCommands(m44, plan);
    expect(cmds.some((c) => c.name === "INPUT_SOURCE" && c.vdValue !== PORT_REF_NONE)).toBe(true);
  });

  // CONFIRMED is a promotion: it is how a guessed device mapping stops being a guess,
  // and `translate.ts` carries those guesses precisely so nothing writes a speculative
  // address as though it were verified. A read failure keeps the command out of the diff
  // (diffPlan) and so out of the residual — which reads as "no mismatch" and confirmed
  // the guess without a single round trip having been checked.
  it("does not confirm a guess whose addresses it could not read", async () => {
    const table = installMock44(seed44());
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    // One address of the stereo-block guess, which every pass writes — a guess on the input
    // stage is written only in the passes whose routing reads it. Failing only once writing
    // has started keeps it in the captured plan (a read that fails during the capture leaves
    // the parameter out of the plan entirely, so nothing would diff it and the case would be
    // absent).
    const stereo = [...unverifiedAddresses(m44)].find(([, key]) => key === "stereo-block");
    expect(stereo).toBeDefined();
    const [addrKey] = stereo!;
    const paramId = Number(addrKey.split(":")[0]);
    let writing = false;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      writing = true;
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      writing && id === paramId ? Promise.reject(new Error("read timeout")) : realGet(id, x, y),
    );

    const report = await runSelfTest(m44, 0);

    const unread = report.unverified.find((u) => u.key === "stereo-block")!;
    expect(unread.outcome).toBe("unread");
    expect(unread.mismatches).toEqual([]);
    // And nothing else is refuted either. A read failure stops sendConverging early, so
    // the residual it leaves on OTHER guesses is evidence that the run stopped rather
    // than evidence about the device — in this fixture one unreadable address left
    // `input-ports` holding some of them.
    // REFUTED is a claim about the DEVICE and needs its own evidence. Asserting the
    // outcome is what holds that: asserting only `mismatches` left the tally free to
    // count this as a refutation, which is what it did.
    // Named, not just counted: `input-ports` is the guess holding those, and the
    // failure it must not fall into is the other direction as well — a divergence with no
    // complete pass behind it is not a refutation, and it is not a confirmation either.
    // Its own addresses read FINE — the failure was stereo-block's — so the two land on different
    // verdicts, and "unread" is reserved for the one it is actually true of. Sharing it
    // had the report telling the owner a read of `input-ports` had failed when none had.
    expect(report.unverified.find((u) => u.key === "input-ports")!.outcome).toBe("incomplete");
    const verdicts = summarizeVerdicts(report.unverified);
    expect(verdicts.refuted).toBe(0);
    expect(verdicts.untestable).toBeGreaterThan(0);
    expect(formatSelfTestReport(report)).not.toContain("REFUTED");
    // Per address, not a blanket downgrade: "unread" names the one guess whose own read
    // failed and no other…
    expect(report.unverified.filter((u) => u.outcome === "unread").map((u) => u.key)).toEqual(["stereo-block"]);
    // …and none is credited with a round trip either: the stereo-block read fails in every pass, so
    // no pass in this run completed, and a completed pass is what a round trip rests on.
    expect(verdicts.confirmed + verdicts.roundTripped).toBe(0);
    // What a read-stopped residual actually contains, which is the opposite of what it
    // sounds like: `diffPlan` keeps reading past a failure, so the entries left are ones
    // that WERE read and did differ, and the address that could not be read is not among
    // them — it is a read error instead. Describing these as "never compared" inverted
    // both halves at once.
    const stopped = report.residual.filter((m) => m.pass >= 0);
    expect(stopped.length).toBeGreaterThan(0);
    expect(stopped.every((m) => m.stoppedOn === "read")).toBe(true);
    expect(stopped.some((m) => m.paramId === paramId)).toBe(false);
    expect(report.errors.some((e) => e.startsWith("p0 read:"))).toBe(true);
    expect(formatSelfTestReport(report)).toContain("was read and did differ");
  });

  // The other half of the same rule. Withholding REFUTED until the evidence is complete
  // is right; withdrawing one that WAS complete is not, and a run-wide "did any read
  // fail" cannot tell the two apart — it retracts a pass-0 refutation because pass 4
  // failed to read something else entirely. The evidence is per pass: a pass that read
  // every address and still watched one refuse to take the value has settled the guess.
  it("keeps a refutation a complete pass established when a later pass fails to read", async () => {
    const table = installMock44(seed44());
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    const addr = (c: { paramId: number; x: number; y: number }): string => `${c.paramId}:${c.x}:${c.y}`;
    // The guess that gets refuted, and the unrelated one that goes unreadable. Both ids
    // come from the mapping table, not from a literal: `stereo-block` addresses CH_FADER
    // at a block id of its own, which is the whole content of that guess.
    const inputSourceId = PARAMS.INPUT_SOURCE.id;
    const stereo = [...unverifiedAddresses(m44)].find(([, key]) => key === "stereo-block");
    expect(stereo).toBeDefined();
    const stereoId = Number(stereo![0].split(":")[0]);
    // Pass 1 is told apart from pass 0 by a command the sweep itself moves between them,
    // read out of `perturbedPlan` rather than hard-coded, so the marker cannot drift away
    // from the sweep it is marking.
    const pass0 = new Map(planToCommands(m44, perturbedPlan(m44, seed44(), 0)).map((c) => [addr(c), c.vdValue]));
    const marker = planToCommands(m44, perturbedPlan(m44, seed44(), 1)).find(
      (c) =>
        pass0.has(addr(c)) && pass0.get(addr(c)) !== c.vdValue && c.paramId !== inputSourceId && c.paramId !== stereoId,
    );
    expect(marker).toBeDefined();

    let pastPass0 = false;
    // INPUT_SOURCE is accepted and never stored, so `input-ports` diverges in every pass —
    // including pass 0, which reads cleanly.
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (id !== inputSourceId) table.set(`${id}:${x}:${y}`, v);
      if (id === marker!.paramId && x === marker!.x && y === marker!.y && v === marker!.vdValue) pastPass0 = true;
      return Promise.resolve();
    });
    // …and from pass 1 on, an address of a DIFFERENT guess stops being readable.
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      pastPass0 && id === stereoId ? Promise.reject(new Error("read timeout")) : realGet(id, x, y),
    );

    const report = await runSelfTest(m44, 0);

    // The fixture's own premise, asserted rather than assumed: pass 0 read everything and
    // a later pass did not. Without this the case could pass while testing nothing.
    expect(report.errors.some((e) => e.startsWith("p0 read:"))).toBe(false);
    expect(report.errors.some((e) => /^p[1-9]\d* read:/.test(e))).toBe(true);

    const refuted = report.unverified.find((u) => u.key === "input-ports")!;
    expect(refuted.outcome).toBe("refuted");
    expect(report.unverified.find((u) => u.key === "stereo-block")!.outcome).toBe("unread");
    expect(summarizeVerdicts(report.unverified).refuted).toBe(1);
    const md = formatSelfTestReport(report);
    expect(md).toContain("REFUTED");
    // A refutation is what a round trip CAN settle, so the refuted guess is not called
    // unsettled — while the unread one beside it still is.
    const settle = (key: string): string => UNVERIFIED_MAPPINGS.find((m) => m.key === key)!.howToSettle!;
    expect(md).not.toContain(settle("input-ports"));
    expect(md).toContain(settle("stereo-block"));

    // The outcome turns on what a completed pass saw; so must the DETAIL printed under
    // it. This guess also differs in every stopped pass — same address, no evidence —
    // and counting those inflates "REFUTED — N address(es)" and pads its wrote/read list
    // with differences nothing settled.
    expect(report.residual.some((m) => m.unverifiedKey === "input-ports" && m.stoppedOn)).toBe(true);
    expect(refuted.mismatches.length).toBeGreaterThan(0);
    expect(refuted.mismatches.every((m) => m.pass === 0 && !m.stoppedOn)).toBe(true);
    expect(md).toContain(`REFUTED — ${refuted.mismatches.length} address(es)`);
    // …and they are still in the report, under the heading that says what they are worth.
    expect(md).toContain("## Not settled");
    expect(md).toContain("guess input-ports");
    // The invariant that keeps the two apart: among the verdicts, a divergence list
    // appears under REFUTED and nowhere else.
    expect(report.unverified.every((u) => u.mismatches.length > 0 === (u.outcome === "refuted"))).toBe(true);
  });

  // The write side of the same rule, and the sharper half of it. sendConverging leaves
  // the round loop on a refused write WITHOUT re-reading, so what it hands back is the
  // diff it was ABOUT TO send — every address the pass meant to change. Publishing that
  // as divergence refutes a guess on the strength of a write that never happened, which
  // is the one thing REFUTED must never mean.
  it("does not refute anything from a pass whose write the device refused", async () => {
    const table = installMock44(seed44());
    const stereo = [...unverifiedAddresses(m44)].find(([, key]) => key === "stereo-block");
    expect(stereo).toBeDefined();
    const stereoId = Number(stereo![0].split(":")[0]);
    // One address the device refuses outright. It never stores, so it is in every round's
    // diff, so every pass stops on it — no pass ever completes.
    const deliveredBeforeRefusal = new Set<string>();
    let refused = false;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (id === stereoId) {
        refused = true;
        return Promise.reject(new Error("device busy"));
      }
      if (!refused) deliveredBeforeRefusal.add(`${id}:${y}`);
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });

    const report = await runSelfTest(m44, 0);

    // The fixture's premise: there IS a residual and the write DID fail. Without both,
    // "nothing was refuted" would be true for the uninteresting reason.
    expect(report.residual.length).toBeGreaterThan(0);
    expect(report.errors.some((e) => e.startsWith("p0 ") && e.endsWith("device busy"))).toBe(true);
    expect(report.ok).toBe(false);
    // Not one of those residual lines is published as a claim about the device.
    expect(summarizeVerdicts(report.unverified).refuted).toBe(0);
    expect(report.unverified.every((u) => u.outcome !== "refuted")).toBe(true);
    const md = formatSelfTestReport(report);
    expect(md).not.toContain("REFUTED");
    // …and no verdict names a cause it cannot know. `sendCommands` stops at the FIRST
    // refusal, so a guess whose command went out before it was asked and answered — and
    // is still in the residual anyway, because the residual is the pre-round diff. A
    // verdict reading "it was never asked to hold the value" is false about exactly those,
    // the guesses with an address that went out before the refused one.
    const delivered = report.unverified.filter((u) =>
      [...unverifiedAddresses(m44)].some(([addr, key]) => key === u.key && deliveredBeforeRefusal.has(addr)),
    );
    expect(delivered.length, "the premise: a guess's address went out before the refusal").toBeGreaterThan(0);
    for (const u of delivered) expect(u.outcome, u.key).toBe("incomplete");
    expect(report.unverified.some((u) => u.outcome === "unread")).toBe(false);
    expect(md).not.toContain("never asked to hold the value");
    expect(md).not.toContain("a read failed");
    // The cause is still in the report — as a fact about the pass, which is what it is.
    expect(md).toContain("the pass stopped on a refused write");
    // A run cannot have written more commands than it handed to the device. `written`
    // counted the ones the refusal skipped, so the same report said "N commands written"
    // and "M command(s) never sent".
    expect(report.written).toBeLessThanOrEqual(vi.mocked(vdSet).mock.calls.length);
    // The trace stops calling the whole round "sent" when part of it never went.
    expect(md).toContain("Issued, in order");
    // The residual carries how its pass ended, which is what keeps the ordinary params —
    // the ones no guess verdict covers — out of the findings section.
    expect(report.residual.every((m) => m.stoppedOn === "write")).toBe(true);
    expect(md).not.toContain("## Other device divergence");
    expect(md).toContain("## Not settled");
    // And the report says the write stopped: the refusal by name, and what it cut short
    // as a count rather than one undefined-message line per command.
    expect(report.errors.some((e) => /^p0 \d+ command\(s\) never sent/.test(e))).toBe(true);
    expect(report.errors.some((e) => e.includes("undefined"))).toBe(false);
    // Not asserted here: the restore. Every write to that address failed, so the unit
    // still holds the captured value and the restore correctly has nothing to send —
    // which is why the refused RESTORE needs a fixture of its own, below.
  });

  // `restored: false` with a residual count reads as a unit that would not keep the
  // values. A refused write is the opposite — the values never reached it — and the two
  // want different responses from whoever reads the report, so the run has to say which.
  it("says the restore's write was refused, not just that params differ", async () => {
    const table = installMock44(seed44());
    // Refused only for the value the RESTORE writes. The sweep floors every fader, so the
    // captured value is one the sweep never sends: rejecting it cannot fire during a pass,
    // which is what makes this a fixture about the restore rather than about the sweep.
    const faderId = PARAMS.CH_FADER.id;
    const captured = table.get(`${faderId}:0:0`);
    expect(captured).toBeDefined();
    expect(captured).not.toBe(VD_LEVEL_OFF);
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (id === faderId && v === captured) return Promise.reject(new Error("device busy"));
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });

    const report = await runSelfTest(m44, 0);

    // Premise: the sweep itself ran clean, so everything below is the restore's.
    expect(report.errors.some((e) => e.startsWith("p"))).toBe(false);
    expect(report.residual.every((m) => m.pass === -1)).toBe(true);
    expect(report.restored).toBe(false);
    expect(report.errors.some((e) => e.startsWith("restore ") && e.endsWith("device busy"))).toBe(true);
    // This line comes only from the converging write — restoreUnsent reports its own
    // failures by address, so it cannot be the one satisfying the assertion above.
    expect(report.errors.some((e) => /^restore \d+ command\(s\) never sent/.test(e))).toBe(true);
  });

  // Every guess registered today asks which instance an address reaches or what a value
  // means there, and writing y and reading y back passes whichever one it is. So a faithful
  // device round-trips every guess a pass writes and confirms none: a CONFIRMED here would be
  // the promotion to "verified on hardware" for a question the run never asked. The LCD
  // selection's address is one no pass writes, so the run leaves it unexercised.
  it("reports every unverified guess as round-tripped, not confirmed, on a faithful device", async () => {
    installMock44(seed44());
    const report = await runSelfTest(m44, 0);
    expect(report.device).toBe("URX44");
    expect(report.collisions).toEqual([]);
    expect(report.unverified.map((u) => u.key).sort()).toEqual(
      [
        "cue-flags",
        "dgain-source",
        "input-ports",
        "jack-axis",
        "lcd-selection",
        "recall-safe-rows",
        "stereo-block",
      ].sort(),
    );
    // None of the LCD selection, a [CUE] flag and a RECALL SAFE selection is in the plan, so no
    // pass writes any of them.
    const unwritten = new Set(["lcd-selection", "cue-flags", "recall-safe-rows"]);
    for (const u of report.unverified)
      expect(u.outcome, u.key).toBe(unwritten.has(u.key) ? "unexercised" : "roundTripped");
    expect(report.restored).toBe(true);
    // The exported report leads with the per-guess verdicts.
    const md = formatSelfTestReport(report);
    expect(md).toContain("# URX self-test report — URX44");
    expect(md).toContain("ROUND-TRIPPED");
    expect(md).not.toContain("CONFIRMED");
    expect(summarizeVerdicts(report.unverified)).toEqual({ confirmed: 0, roundTripped: 4, refuted: 0, untestable: 3 });
    // …and says, per guess, that the run did not settle it and what would.
    for (const m of UNVERIFIED_MAPPINGS.filter((x) => x.models.includes("URX44"))) {
      expect(m.howToSettle, `${m.key} says what settles it`).toBeTruthy();
      expect(md, m.key).toContain(
        `NOT SETTLED BY THIS RUN — a round trip cannot answer it; to settle it, ${m.howToSettle}`,
      );
    }
  });

  // …and CONFIRMED is still what a round trip earns where it does answer the question. The
  // positive control for the branch no entry takes today.
  it("confirms a guess a round trip settles", async () => {
    installMock44(seed44());
    const entry = UNVERIFIED_MAPPINGS.find((m) => m.key === "stereo-block")!;
    entry.roundTripSettles = true;
    try {
      const report = await runSelfTest(m44, 0);
      expect(report.unverified.find((u) => u.key === "stereo-block")!.outcome).toBe("confirmed");
      expect(report.unverified.find((u) => u.key === "jack-axis")!.outcome).toBe("roundTripped");
    } finally {
      entry.roundTripSettles = false;
    }
  });

  // A capture that could not read a jack leaves the plan nothing to write at that jack's
  // guess address, so no pass writes it and the guess is not credited, while the guesses the
  // passes did write still are. Counted from the registry instead, the guess would read as
  // round-tripped on the strength of a write that never went out.
  it("does not credit a guess whose address no pass wrote", async () => {
    installMock44(seed44());
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    const hiZ = [...unverifiedAddresses(m44)].find(
      ([addr, key]) => key === "jack-axis" && Number(addr.split(":")[0]) === PARAMS.HI_Z.id,
    )!;
    const [paramId, y] = hiZ[0].split(":").map(Number);
    let refused = false;
    vi.mocked(vdGet).mockImplementation((id, x, yy) => {
      if (id === paramId && yy === y && !refused) {
        refused = true;
        return Promise.reject(new Error("response_code 500"));
      }
      return realGet(id, x, yy);
    });

    const report = await runSelfTest(m44, 0);

    expect(refused, "the premise: the capture's read of it failed").toBe(true);
    expect(
      vi.mocked(vdSet).mock.calls.filter(([id, , yy]) => id === paramId && yy === y),
      "the premise: no pass wrote it",
    ).toEqual([]);
    expect(report.refusal, "the premise: a jack holds no head, so the run goes ahead").toBeUndefined();
    const credited = (u: SelfTestReport["unverified"][number]): boolean =>
      u.outcome === "confirmed" || u.outcome === "roundTripped";
    expect(credited(report.unverified.find((u) => u.key === "jack-axis")!)).toBe(false);
    expect(credited(report.unverified.find((u) => u.key === "stereo-block")!), "the positive control").toBe(true);
  });

  // UNEXERCISED: no pass that completed wrote and read every address of the guess, and no pass left
  // one of them different or unread. Each case below reaches it a different way, and asserts it on
  // the guesses the run left no difference at, beside the premise that no pass completed.
  const ch1Fader = (id: number, y: number): boolean => id === PARAMS.CH_FADER.id && y === channelControl(m44, "ch1")!.y;
  const untouchedGuesses = (report: SelfTestReport): SelfTestReport["unverified"] => {
    const differed = new Set(report.residual.map((r) => r.unverifiedKey));
    return report.unverified.filter((u) => !differed.has(u.key));
  };

  // A read that fails once the sweep has started stops each pass, so nothing it wrote counts as
  // round-tripped; the failed read is CH 1's fader, which no guess holds, so no guess is unread.
  it("leaves a guess unexercised when a failed read stops every pass", async () => {
    installMock44(seed44());
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    let writing = false;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      writing = true;
      return realSet(id, x, y, v);
    });
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      writing && ch1Fader(id, y) ? Promise.reject(new Error("read timeout")) : realGet(id, x, y),
    );
    expect(
      [...unverifiedAddresses(m44)].filter(([addr]) => ch1Fader(...(addr.split(":").map(Number) as [number, number]))),
      "the premise: no guess holds the address",
    ).toEqual([]);

    const report = await runSelfTest(m44, 0);

    for (let pass = 0; pass < passesFor(m44); pass++) {
      expect(report.errors, `the premise: pass ${pass} stopped on the read`).toContain(
        `p${pass} read: CH_FADER: read timeout`,
      );
    }
    const untouched = untouchedGuesses(report);
    expect(untouched.length, "the premise: a guess no pass left different").toBeGreaterThan(0);
    for (const u of untouched) expect(u.outcome, u.key).toBe("unexercised");
  });

  // The write side: CH 1's fader takes the first write a pass sends it and keeps nothing, then
  // refuses the second, so each pass stops in its second round — after the guesses' addresses
  // took their values in the first, which leaves them out of the difference the stop reports.
  it("leaves a guess unexercised when a refused write stops every pass after it converged", async () => {
    const table = installMock44(seed44());
    let faderWrites = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (ch1Fader(id, y)) {
        faderWrites += 1;
        return faderWrites % 2 === 0 ? Promise.reject(new Error("device busy")) : Promise.resolve();
      }
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });

    const report = await runSelfTest(m44, 0);

    for (let pass = 0; pass < passesFor(m44); pass++) {
      expect(
        report.errors.some((e) => e.startsWith(`p${pass} `) && e.endsWith("device busy")),
        `the premise: pass ${pass} stopped on the refusal`,
      ).toBe(true);
    }
    const untouched = untouchedGuesses(report);
    expect(untouched.length, "the premise: a guess no pass left different").toBeGreaterThan(0);
    for (const u of untouched) expect(u.outcome, u.key).toBe("unexercised");
  });

  // A cancel inside the first pass leaves no pass completed and nothing in the residual.
  it("leaves every guess unexercised when the run is cancelled inside the first pass", async () => {
    installMock44(seed44());
    const controller = new AbortController();
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      controller.abort();
      return realSet(id, x, y, v);
    });

    const report = await runSelfTest(m44, 0, controller.signal);

    expect(report.aborted, "the premise: the run was cancelled").toBe(true);
    expect(vi.mocked(vdSet), "the premise: the first pass had started writing").toHaveBeenCalled();
    expect(report.residual).toEqual([]);
    expect(report.unverified.map((u) => [u.key, u.outcome])).toEqual(
      UNVERIFIED_MAPPINGS.filter((m) => m.models.includes("URX44")).map((m) => [m.key, "unexercised"]),
    );
  });

  // Param 22 carries the MONO IN channels' sources; a stereo channel's go out on 209 / 210.
  // Registered for every channel, the guess held slots no pass ever writes.
  it.each(["URX44"] as const)("%s: registers only input-ports slots a pass writes", (id) => {
    const m = getModel(id);
    const seed = emptyPlan(id);
    ensureFixedConnections(m, seed);
    const written = new Set<string>();
    for (let pass = 0; pass < passesFor(m); pass++) {
      for (const c of planToCommands(m, perturbedPlan(m, seed, pass)))
        if (c.x === 0) written.add(`${c.paramId}:${c.y}`);
    }
    const slots = [...unverifiedAddresses(m)].filter(([, key]) => key === "input-ports").map(([addr]) => addr);
    expect(slots.length).toBeGreaterThan(0);
    expect(slots.filter((addr) => !written.has(addr))).toEqual([]);
  });
});

// The unit's Console Lock (console-lock.ts). The unit goes on taking writes while it is locked, so
// the run holds its own back: it does not start on a locked unit, and one locked under it stops at
// the next command. Stopped once it has written, it keeps what the restore needs, and the restore
// runs alone (`restoreSelfTest`) once the unit is unlocked — the sweep is not run again.
describe("runSelfTest and Console Lock", () => {
  const LOCK = `${PARAMS.CONSOLE_LOCK.id}:0:0`;
  // The registration the run makes to watch for the lock, and a way to announce one through it.
  const lockStream = (): { announce: (value: number) => void } => {
    let deliver: ((p: ParamUpdate) => void) | null = null;
    vi.mocked(vdParamsSubscribe).mockImplementation(async (_addrs, onUpdate) => {
      deliver = onUpdate;
      return () => {
        deliver = null;
      };
    });
    return { announce: (value) => deliver?.({ paramId: PARAMS.CONSOLE_LOCK.id, x: 0, y: 0, value }) };
  };

  it("does not start on a locked unit, and writes nothing", async () => {
    const table = installMockDevice(populatedPlan());
    table.set(LOCK, 1);
    lockStream();
    const report = await runSelfTest(model, 0);
    expect(report.phase).toBe("refused");
    expect(report.refusal).toBe("consoleLock");
    expect(report.pendingRestore).toBeUndefined();
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(formatSelfTestReport(report)).toContain("the unit is under Console Lock");
  });

  it("keeps no restore when the notifications are lost before the run has written anything", async () => {
    // A run with no loss, to find the read the first write follows: the sweep's own read of the
    // unit, in its write phase, with nothing written yet.
    installMockDevice(populatedPlan());
    lockStream();
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    let reads = 0;
    let lastReadBeforeWrite = -1;
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      reads++;
      return realGet(id, x, y);
    });
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (lastReadBeforeWrite < 0) lastReadBeforeWrite = reads;
      return realSet(id, x, y, v);
    });
    await runSelfTest(model, 0);
    expect(lastReadBeforeWrite, "the premise: the run read before it wrote").toBeGreaterThan(0);
    vi.mocked(vdSet).mockClear().mockImplementation(realSet);

    const table = installMockDevice(populatedPlan());
    lockStream();
    const before = new Map(table);
    let lose: (() => void) | null = null;
    vi.mocked(onNotificationsLost).mockImplementation((listener) => {
      lose = listener;
      return () => {
        lose = null;
      };
    });
    const get = vi.mocked(vdGet).getMockImplementation()!;
    reads = 0;
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      if (++reads === lastReadBeforeWrite) lose?.();
      return get(id, x, y);
    });
    const report = await runSelfTest(model, 0);
    vi.mocked(onNotificationsLost).mockImplementation(() => () => {});
    expect(report.lost, "the premise: the loss stopped it").toBe(true);
    expect(report.phase, "the premise: in the write phase").toBe("write");
    expect(vi.mocked(vdSet), "the premise: nothing was written").not.toHaveBeenCalled();
    expect(report.written).toBe(0);
    expect(report.pendingRestore, "nothing to put back").toBeUndefined();
    expect(table).toEqual(before);
  });

  // The shell refuses a write once the unit has announced Console Lock, before the page has the
  // announcement (vd.rs `Session::set`), and the page refuses one on a connection that lost its
  // notifications (platform.ts `lostWrite`): neither reaches the unit, whichever stop the run hears.
  it.each([
    ["lock", "writes-held: the unit announced Console Lock (fetch 3)"],
    ["loss", "writes-held: the unit announced Console Lock (fetch 3)"],
    ["loss", "notifications-lost: a change the unit announced may not have reached the app, so nothing is written"],
  ] as const)("keeps no restore when its first write is refused before sending (%s: %s)", async (stop, refusal) => {
    const table = installMockDevice(populatedPlan());
    const lock = lockStream();
    const before = new Map(table);
    let lose: (() => void) | null = null;
    vi.mocked(onNotificationsLost).mockImplementation((listener) => {
      lose = listener;
      return () => {
        lose = null;
      };
    });
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    let writes = 0;
    vi.mocked(vdSet).mockImplementation(async () => {
      writes++;
      if (stop === "lock") lock.announce(1);
      else lose?.();
      throw new Error(refusal);
    });
    const report = await runSelfTest(model, 0);
    vi.mocked(onNotificationsLost).mockImplementation(() => () => {});
    vi.mocked(vdSet).mockImplementation(realSet);
    expect(writes, "the premise: the first write was refused").toBe(1);
    expect(stop === "lock" ? report.locked : report.lost, "the premise: the stop").toBe(true);
    expect(report.written).toBe(0);
    expect(report.pendingRestore, "nothing reached the unit").toBeUndefined();
    expect(table).toEqual(before);
  });

  // The transport may not send a write at all — the unit went offline before it — which the shell
  // says (vd.rs `NOT_SENT`) and the page marks: nothing reached the unit.
  it.each(["lock", "loss"] as const)(
    "keeps no restore when the transport never sent its first write (%s)",
    async (stop) => {
      const table = installMockDevice(populatedPlan());
      const lock = lockStream();
      const before = new Map(table);
      let lose: (() => void) | null = null;
      vi.mocked(onNotificationsLost).mockImplementation((listener) => {
        lose = listener;
        return () => {
          lose = null;
        };
      });
      const realSet = vi.mocked(vdSet).getMockImplementation()!;
      let writes = 0;
      vi.mocked(vdSet).mockImplementation(async () => {
        writes++;
        if (stop === "lock") lock.announce(1);
        else lose?.();
        throw Object.assign(new Error("device-lost: the unit went offline"), { notSent: true });
      });
      const report = await runSelfTest(model, 0);
      vi.mocked(onNotificationsLost).mockImplementation(() => () => {});
      vi.mocked(vdSet).mockImplementation(realSet);
      expect(writes, "the premise: the first write was not sent").toBe(1);
      expect(stop === "lock" ? report.locked : report.lost, "the premise: the stop").toBe(true);
      expect(report.written).toBe(0);
      expect(report.pendingRestore, "nothing reached the unit").toBeUndefined();
      expect(table).toEqual(before);
    },
  );

  it("keeps the restore when its first write is sent and the answer is lost with the notifications", async () => {
    installMockDevice(populatedPlan());
    lockStream();
    let lose: (() => void) | null = null;
    vi.mocked(onNotificationsLost).mockImplementation((listener) => {
      lose = listener;
      return () => {
        lose = null;
      };
    });
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    let writes = 0;
    vi.mocked(vdSet).mockImplementation(async () => {
      writes++;
      lose?.();
      throw new Error("broker-io: ConnectionReset");
    });
    const report = await runSelfTest(model, 0);
    vi.mocked(onNotificationsLost).mockImplementation(() => () => {});
    vi.mocked(vdSet).mockImplementation(realSet);
    expect(writes, "the premise: one write went out").toBe(1);
    expect(report.lost).toBe(true);
    expect(report.written, "its fate is unknown, so it counts").toBe(1);
    expect(report.pendingRestore, "the unit may hold it").toBeDefined();
  });

  it("keeps the restore, saying why, when the standalone restore loses the notifications", async () => {
    installMockDevice(populatedPlan());
    lockStream();
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    let lose: (() => void) | null = null;
    vi.mocked(onNotificationsLost).mockImplementation((listener) => {
      lose = listener;
      return () => {
        lose = null;
      };
    });
    let writes = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (++writes === 5) lose?.();
      return realSet(id, x, y, v);
    });
    const report = await runSelfTest(model, 0);
    expect(report.pendingRestore, "the premise: a restore is kept").toBeDefined();
    writes = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (++writes === 2) lose?.();
      return realSet(id, x, y, v);
    });
    const restore = await restoreSelfTest(model, report.pendingRestore!, 0);
    vi.mocked(onNotificationsLost).mockImplementation(() => () => {});
    vi.mocked(vdSet).mockImplementation(realSet);
    expect(restore.lost).toBe(true);
    expect(restore.restored).toBe(false);
    expect(restore.pendingRestore, "kept until a restore succeeds").toBe(report.pendingRestore);
  });

  it("stops at the next command when the connection's notifications are lost, and keeps what the restore needs", async () => {
    const seed = populatedPlan();
    const table = installMockDevice(seed);
    const before = new Map(table);
    lockStream();
    let lose: (() => void) | null = null;
    vi.mocked(onNotificationsLost).mockImplementation((listener) => {
      lose = listener;
      return () => {
        lose = null;
      };
    });
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    let writes = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      writes++;
      if (writes === 5) lose?.();
      return realSet(id, x, y, v);
    });

    const report = await runSelfTest(model, 0);

    expect(report.lost).toBe(true);
    expect(report.locked).toBeUndefined();
    expect(report.aborted, "stopped the way a cancel stops").toBe(true);
    expect(writes, "the write on the wire lands; nothing after it goes").toBe(5);
    expect(report.written, "every write that landed is counted").toBe(5);
    expect(report.pendingRestore?.model).toBe("URX44V");
    expect(formatSelfTestReport(report)).toContain(
      "- Stopped: the changes the unit announced could not be fetched; the unit is left changed, and what the restore needs is kept for Restore after self-test",
    );
    expect(lose, "the run let go of the listener").toBeNull();

    // On the next connection the restore alone puts the unit back.
    vi.mocked(vdSet).mockImplementation(realSet);
    vi.mocked(onNotificationsLost).mockImplementation(() => () => {});
    const restore = await restoreSelfTest(model, report.pendingRestore!, 0);
    expect(restore.restored).toBe(true);
    for (const [k, v] of before) expect(table.get(k), k).toBe(v);
  });

  it("stops at the next command when the unit is locked under it, and keeps what the restore needs", async () => {
    const seed = populatedPlan();
    const table = installMockDevice(seed);
    const before = new Map(table);
    const stream = lockStream();
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    let writes = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      writes++;
      if (writes === 5) stream.announce(1);
      return realSet(id, x, y, v);
    });

    const report = await runSelfTest(model, 0);

    expect(report.locked).toBe(true);
    expect(report.aborted, "stopped the way a cancel stops").toBe(true);
    expect(writes, "the write on the wire lands; nothing after it goes").toBe(5);
    expect(report.restored).toBe(false);
    expect(report.pendingRestore?.model).toBe("URX44V");
    expect(formatSelfTestReport(report)).toContain(
      "- Stopped: the unit went into Console Lock; the unit is left changed, and what the restore needs is kept for Restore after self-test",
    );
    const changed = [...table].filter(([k, v]) => before.has(k) && before.get(k) !== v);
    expect(changed.length, "the premise: the run left the unit changed").toBeGreaterThan(0);

    // Unlocked again: the restore alone puts the unit back, and sends no sweep.
    table.set(LOCK, 0);
    vi.mocked(vdSet).mockImplementation(realSet);
    const restore = await restoreSelfTest(model, report.pendingRestore!, 0);
    expect(restore.restored).toBe(true);
    expect(restore.pendingRestore).toBeUndefined();
    expect(restore.passes).toBe(0);
    for (const [k, v] of before) if (k !== LOCK) expect(table.get(k), k).toBe(v);
  });

  it("stops before writing when the lock arrives during the reads, and keeps nothing", async () => {
    const table = installMockDevice(populatedPlan());
    const stream = lockStream();
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    let reads = 0;
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      if (++reads === 40) stream.announce(1);
      return realGet(id, x, y);
    });
    const report = await runSelfTest(model, 0);
    expect(report.locked).toBe(true);
    expect(report.pendingRestore).toBeUndefined();
    expect(formatSelfTestReport(report).split("\n")).toContain("- Stopped: the unit went into Console Lock");
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(table.size).toBeGreaterThan(0);
  });

  // A stop that comes while the run's watch starts ends the run on it, whatever the registration or
  // the read it came during then comes back with — a failure, or a read that says the unit is locked
  // or unlocked: the run returns its report, which says the stop and no refusal, and nothing is
  // written — the self-test and the restore alike. A lock announced inside a registration that then
  // fails is the one start that ends on the failure: the control package's guard that heard it goes
  // with the registration (the case after these).
  const WATCH_START_CASES = (["registration", "read"] as const)
    .flatMap((phase) =>
      (["lock", "loss"] as const).flatMap((stop) =>
        (["fails", "says locked", "says unlocked"] as const).map((then) => [phase, stop, then] as const),
      ),
    )
    .filter(([phase, stop, then]) => !(phase === "registration" && stop === "lock" && then === "fails"));
  // The watch's registration or its read of the lock announces the stop, then fails or answers.
  const failWatchStart = (
    phase: "registration" | "read",
    stop: "lock" | "loss",
    then: "fails" | "says locked" | "says unlocked",
  ): void => {
    let deliver: ((p: ParamUpdate) => void) | null = null;
    let lose: (() => void) | null = null;
    vi.mocked(onNotificationsLost).mockImplementation((listener) => {
      lose = listener;
      return () => {
        lose = null;
      };
    });
    const announce = (): void => {
      if (stop === "lock") deliver?.({ paramId: PARAMS.CONSOLE_LOCK.id, x: 0, y: 0, value: 1 });
      else lose?.();
    };
    vi.mocked(vdParamsSubscribe).mockImplementation(async (_addrs, onUpdate) => {
      deliver = onUpdate;
      if (phase === "registration") {
        announce();
        if (then === "fails") throw new Error("connection-reset");
      }
      return () => {
        deliver = null;
      };
    });
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    let answered = false;
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      if (answered || id !== PARAMS.CONSOLE_LOCK.id) return realGet(id, x, y);
      answered = true;
      if (phase === "read") announce();
      if (phase === "read" && then === "fails") return Promise.reject(new Error("connection-reset"));
      return Promise.resolve(then === "says locked" ? 1 : 0);
    });
  };

  it("does not start, writing nothing, when the watch's registration fails after a lock it announced", async () => {
    const table = installMockDevice(populatedPlan());
    const before = new Map(table);
    failWatchStart("registration", "lock", "fails");
    await expect(runSelfTest(model, 0)).rejects.toThrow("connection-reset");
    vi.mocked(onNotificationsLost).mockImplementation(() => () => {});
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(table).toEqual(before);
  });

  it.each(WATCH_START_CASES)("ends with its report on a %s after a %s that then %s", async (phase, stop, then) => {
    const table = installMockDevice(populatedPlan());
    const before = new Map(table);
    failWatchStart(phase, stop, then);
    const report = await runSelfTest(model, 0);
    vi.mocked(onNotificationsLost).mockImplementation(() => () => {});
    expect(stop === "lock" ? report.locked : report.lost, "the report says the stop").toBe(true);
    expect(report.refusal, "and no refusal").toBeUndefined();
    expect(report.aborted).toBe(true);
    expect(report.pendingRestore, "nothing was written, so nothing to put back").toBeUndefined();
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(table).toEqual(before);
  });

  it.each(WATCH_START_CASES)(
    "ends the restore with its report on a %s after a %s that then %s",
    async (phase, stop, then) => {
      installMockDevice(populatedPlan());
      const stream = lockStream();
      const realSet = vi.mocked(vdSet).getMockImplementation()!;
      let writes = 0;
      vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
        if (++writes === 3) stream.announce(1);
        return realSet(id, x, y, v);
      });
      const pending = (await runSelfTest(model, 0)).pendingRestore!;
      expect(pending, "the premise").toBeDefined();
      vi.mocked(vdSet).mockClear().mockImplementation(realSet);
      failWatchStart(phase, stop, then);
      const restore = await restoreSelfTest(model, pending, 0);
      vi.mocked(onNotificationsLost).mockImplementation(() => () => {});
      expect(stop === "lock" ? restore.locked : restore.lost, "the report says the stop").toBe(true);
      expect(restore.refusal, "and no refusal").toBeUndefined();
      expect(restore.restored).toBeFalsy();
      expect(restore.pendingRestore, "kept for another try").toBe(pending);
      expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    },
  );

  it("keeps the restore for another try when the unit is still locked, or is another model", async () => {
    const seed = populatedPlan();
    const table = installMockDevice(seed);
    const stream = lockStream();
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    let writes = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (++writes === 3) stream.announce(1);
      return realSet(id, x, y, v);
    });
    const report = await runSelfTest(model, 0);
    const pending = report.pendingRestore!;
    expect(pending, "the premise").toBeDefined();
    vi.mocked(vdSet).mockClear();

    table.set(LOCK, 1);
    const locked = await restoreSelfTest(model, pending, 0);
    expect(locked.refusal).toBe("consoleLock");
    expect(locked.pendingRestore).toBe(pending);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();

    table.set(LOCK, 0);
    vi.mocked(vdConnect).mockResolvedValueOnce({ model: "URX22", label: "URX22", firmware: "", epoch: 2 });
    const other = await restoreSelfTest(model, pending, 0);
    expect(other.refusal).toBe("modelMismatch");
    expect(other.pendingRestore).toBe(pending);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  // A restore can run to its end and still not put the unit back — its writes refused, a read
  // failed — and what the run read before the sweep is then still the only record of the unit.
  it("keeps the restore for another try when one runs to its end without putting the unit back", async () => {
    const seed = populatedPlan();
    const table = installMockDevice(seed);
    const before = new Map(table);
    const stream = lockStream();
    const realSet = vi.mocked(vdSet).getMockImplementation()!;
    let writes = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (++writes === 5) stream.announce(1);
      return realSet(id, x, y, v);
    });
    const report = await runSelfTest(model, 0);
    const pending = report.pendingRestore!;
    expect(pending, "the premise").toBeDefined();

    table.set(LOCK, 0);
    vi.mocked(vdSet).mockRejectedValue(new Error("broker-rejected: refused"));
    const refused = await restoreSelfTest(model, pending, 0);
    expect(refused.phase, "the premise: the restore ran to its end").toBe("done");
    expect(refused.restored).toBe(false);
    expect(refused.pendingRestore).toBe(pending);

    vi.mocked(vdSet).mockImplementation(realSet);
    const retried = await restoreSelfTest(model, pending, 0);
    expect(retried.restored).toBe(true);
    expect(retried.pendingRestore).toBeUndefined();
    for (const [k, v] of before) if (k !== LOCK) expect(table.get(k), k).toBe(v);
  });
});

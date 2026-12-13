import { beforeEach, describe, expect, it, vi } from "vitest";
import { getModel } from "../../models";
import { emptyPlan, ensureFixedConnections, setExclusiveConnection, type Plan } from "../plan";

// client.ts drives the device through platform.vdGet / vdSet (numbers) and
// vdGetStr / vdSetStr (the CH SETTING names), so mock those four: the rest of
// platform.ts (file IO, dialogs) is untouched here.
// Every write and package read lands on the mocked platform (device-io.test-util.ts).
vi.mock("./device-write", async (importOriginal) =>
  (await import("./device-io.test-util")).writeThroughVdSet(await importOriginal()),
);
vi.mock("./device-read", async (importOriginal) =>
  (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
);
vi.mock("../platform", async (importOriginal) => ({
  vdGet: vi.fn(),
  vdSet: vi.fn(),
  vdGetStr: vi.fn(),
  vdSetStr: vi.fn(),
  // A write the page or the shell refused before sending it, as the bridge says it.
  refusedBeforeSending: (await importOriginal<typeof import("../platform")>()).refusedBeforeSending,
}));

import { vdGet, vdGetStr, vdSet, vdSetStr } from "../platform";
import {
  compareCounts,
  compareNames,
  comparePlan,
  diffHeldNames,
  diffNames,
  readAddressOf,
  readHeldNames,
  RefusedReadingError,
  type HeldName,
  diffPlan,
  dryRun,
  formatCompareReport,
  formatWriteReport,
  rateAction,
  readClockState,
  readFollowUsb,
  readSdRecorderHold,
  readTrackCount,
  readCardPresent,
  cardPresentOfNotify,
  sdRecorderHold,
  sendCommands,
  reachedAndFailed,
  sendConverging,
  sendNames,
  sendPresetsAndReconverge,
  sendPresetsFirst,
  setFollowUsb,
  FollowUsbHold,
  readLcdSelection,
  writeLcdSelection,
  type SendOutcome,
} from "./client";
import { deviceWrite } from "./device-write";
import {
  addrKey,
  channelControl,
  cmdAddr,
  planToCommands,
  planToNameWrites,
  nameControl,
  sendControl,
  type NameWrite,
  type VdCommand,
} from "./translate";
import { defaultPlan } from "../../models/initial-state";
import { FX_EFFECT_ARRAY_PARAM, FX_EFFECT_TYPE_DEFAULT, fxParams } from "./fx-effect";
import { COLOR_PALETTE, NODE_NAME_MAX_CHARS, PARAMS } from "./params";
import { unwrittenRaw } from "./device-io.test-util";

// What the fake unit answers at an address nothing wrote: the shared answer of every fake
// (device-io.test-util.ts).
import type { ParamSpec } from "./params";
import { writeSettle } from "./settle";
import { deviceRead, deviceReadHeldName, deviceReadText, type HeldNameValue } from "./device-read";

const model = getModel("URX44V");

function basePlan(): Plan {
  const plan = emptyPlan("URX44V");
  ensureFixedConnections(model, plan);
  return plan;
}

// A plan that actually implies name writes: an unnamed node emits none.
function namedPlan(): Plan {
  const plan = basePlan();
  for (const node of model.nodes) plan.nodeNames[node.id] = `N-${node.id}`;
  return plan;
}

const aborted = (): AbortSignal => AbortSignal.abort();

// The device's "current state" table = exactly what emit would write for a plan,
// so vdGet returns the plan's own values: a device already matching the plan.
function deviceTableFor(plan: Plan): Map<string, number> {
  const table = new Map<string, number>();
  for (const cmd of planToCommands(model, plan)) table.set(`${cmd.paramId}:${cmd.x}:${cmd.y}`, cmd.vdValue);
  return table;
}

beforeEach(() => {
  vi.mocked(vdGet).mockReset();
  vi.mocked(vdSet).mockReset();
  vi.mocked(vdGetStr).mockReset();
  vi.mocked(vdSetStr).mockReset();
});

describe("clock state", () => {
  // Both halves decide whether a rate write can stick, so the read is one call
  // that either answers or rejects — a partial answer is the failure it prevents.
  it("reads the Follow USB policy and the running rate together", async () => {
    vi.mocked(vdGet).mockImplementation((id) =>
      Promise.resolve(id === PARAMS.FOLLOW_USB.id ? 1 : id === PARAMS.SAMPLE_RATE.id ? 48000 : 0),
    );
    vi.mocked(deviceRead).mockClear();
    expect(await readClockState("URX44V")).toEqual({ followUsb: true, sampleRate: 48000 });
    expect(vi.mocked(deviceRead).mock.calls.map(([setting]) => setting.id)).toEqual([
      "device.follow-usb",
      "device.sample-rate",
    ]);
  });

  it("reports Follow USB off as false rather than the raw value", async () => {
    vi.mocked(vdGet).mockImplementation((id) => Promise.resolve(id === PARAMS.SAMPLE_RATE.id ? 96000 : 0));
    expect(await readClockState("URX22")).toEqual({ followUsb: false, sampleRate: 96000 });
    expect(await readFollowUsb("URX22")).toBe(false);
  });

  // Read through the control package: a Follow USB that is neither on nor off, or a rate outside the unit's set, is
  // no clock state, and the write that asked stops before anything is sent.
  it.each([2, -1])("refuses a Follow USB value that is neither on nor off (%s)", async (raw) => {
    vi.mocked(vdGet).mockImplementation((id) => Promise.resolve(id === PARAMS.SAMPLE_RATE.id ? 48000 : raw));
    await expect(readFollowUsb("URX44V")).rejects.toThrow("broker-bad-response: 848:0:0");
    await expect(readClockState("URX44V")).rejects.toThrow("broker-bad-response: 848:0:0");
  });

  it.each([0, 47999, 32000])("refuses a rate outside the unit's set (%s)", async (raw) => {
    vi.mocked(vdGet).mockImplementation((id) => Promise.resolve(id === PARAMS.SAMPLE_RATE.id ? raw : 0));
    await expect(readClockState("URX44V")).rejects.toThrow("broker-bad-response: 766:0:0");
  });

  it("rejects rather than reporting half a clock state when the rate read fails", async () => {
    vi.mocked(vdGet).mockImplementation((id) =>
      id === PARAMS.FOLLOW_USB.id ? Promise.resolve(1) : Promise.reject(new Error("timeout")),
    );
    await expect(readClockState("URX44V")).rejects.toThrow("timeout");
  });

  it("rejects when the policy read fails, without reading the rate", async () => {
    vi.mocked(vdGet).mockRejectedValue(new Error("timeout"));
    await expect(readClockState("URX44V")).rejects.toThrow("timeout");
    expect(vi.mocked(vdGet)).toHaveBeenCalledTimes(1);
  });

  // Through the control package where its write reads nothing first (the URX22, which has no recorder). On a
  // URX44 / URX44V the package's write first refuses a recorder holding a file, which is not measured there, so the
  // router's own write stays.
  it("writes Follow USB as 1 / 0 on its own address, through the package on every model", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    for (const model of ["URX22", "URX44", "URX44V"]) {
      vi.mocked(deviceWrite).mockClear();
      await setFollowUsb(model, true);
      await setFollowUsb(model, false);
      const setting = { model, id: "device.follow-usb", target: {} };
      expect(vi.mocked(deviceWrite).mock.calls, model).toEqual([
        [{ paramId: PARAMS.FOLLOW_USB.id, x: 0, y: 0, setting }, 1],
        [{ paramId: PARAMS.FOLLOW_USB.id, x: 0, y: 0, setting }, 0],
      ]);
    }
  });

  it("propagates a failed Follow USB write rather than reporting success", async () => {
    vi.mocked(vdSet).mockRejectedValue(new Error("nak"));
    await expect(setFollowUsb("URX22", true)).rejects.toThrow("nak");
    await expect(setFollowUsb("URX44V", true)).rejects.toThrow("nak");
  });

  // The sample rate's package write reads Follow USB first, and a read straight after this app's own Follow USB write
  // answers the value it replaced until the unit announces it: the rate waits for that announcement, as long as the
  // settle bound, counted from the Follow USB write.
  it("holds a rate write behind the announcement of a Follow USB this app wrote just before", async () => {
    const hold = new FollowUsbHold(10_000);
    const rate = { setting: { model: "URX44V", id: "device.sample-rate" as const, target: {} } };
    hold.sending(PARAMS.FOLLOW_USB.id, 0, 0, writeSettle.mark(), 0);
    let done = false;
    const waiting = hold.before(rate).then(() => (done = true));
    await Promise.resolve();
    // Another command, and another value at Follow USB, do not end it.
    await hold.before({ setting: { model: "URX44V", id: "device.brightness", target: {} } });
    writeSettle.note({ paramId: PARAMS.FOLLOW_USB.id, x: 0, y: 0, value: 1 });
    await new Promise((r) => setTimeout(r, 5));
    expect(done, "waiting for Follow USB off").toBe(false);
    writeSettle.note({ paramId: PARAMS.FOLLOW_USB.id, x: 0, y: 0, value: 0 });
    await waiting;
    expect(done).toBe(true);
    // Taken once: the next rate write waits for nothing.
    await hold.before(rate);
  });

  it("lets a rate write go once the bound has passed with no announcement, and waits for nothing it did not write", async () => {
    const hold = new FollowUsbHold(20);
    const rate = { setting: { model: "URX22", id: "device.sample-rate" as const, target: {} } };
    const started = Date.now();
    await hold.before(rate);
    expect(Date.now() - started, "nothing written: no wait").toBeLessThan(15);
    hold.sending(PARAMS.FOLLOW_USB.id, 0, 0, writeSettle.mark(), 0);
    await hold.before(rate);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });

  it("sends the rate after the Follow USB setFollowUsb wrote has been announced", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const model = getModel("URX22");
    const rate = planToCommands(model, emptyPlan(model.id)).find((c) => c.name === "SAMPLE_RATE")!;
    expect(rate.setting, "the rate goes through the control package").toEqual({
      model: "URX22",
      id: "device.sample-rate",
      target: {},
    });
    await setFollowUsb("URX22", false);
    vi.mocked(vdSet).mockClear();
    const sent = sendCommands([rate]);
    await new Promise((r) => setTimeout(r, 5));
    expect(vi.mocked(vdSet), "not before Follow USB is announced").not.toHaveBeenCalled();
    writeSettle.note({ paramId: PARAMS.FOLLOW_USB.id, x: 0, y: 0, value: 0 });
    await sent;
    expect(vi.mocked(vdSet).mock.calls).toEqual([[PARAMS.SAMPLE_RATE.id, 0, 0, rate.vdValue]]);
  });

  // The LCD selection through the control package: a stereo channel's side, or anything else the LCD selects, is a
  // reading; a value outside the selection's domain is not. A side goes out as the package's setting.
  it("reads the LCD selection through the package, and writes a stereo channel's side as its setting", async () => {
    const urx44v = getModel("URX44V");
    for (const raw of [0, 257, 263, 300, 65535]) {
      vi.mocked(vdGet).mockResolvedValue(raw);
      expect(await readLcdSelection(urx44v), String(raw)).toBe(raw);
    }
    vi.mocked(vdGet).mockResolvedValue(65536);
    await expect(readLcdSelection(urx44v)).rejects.toThrow("broker-bad-response: 762:0:0");
    vi.mocked(vdSet).mockResolvedValue(undefined);
    vi.mocked(deviceWrite).mockClear();
    await writeLcdSelection(urx44v, 259);
    expect(vi.mocked(deviceWrite).mock.calls).toEqual([
      [{ paramId: 762, x: 0, y: 0, setting: { model: "URX44V", id: "panel.stereo-selection", target: {} } }, 259],
    ]);
    expect(vi.mocked(vdSet).mock.calls).toEqual([[762, 0, 0, 259]]);
  });

  // The matrix the rate three-way prompt is built from.
  it("decides what a rate write must settle before it is sent", () => {
    expect(rateAction(48000, { followUsb: false, sampleRate: 48000 })).toBe("proceed");
    expect(rateAction(48000, { followUsb: true, sampleRate: 48000 })).toBe("proceed");
    expect(rateAction(96000, { followUsb: false, sampleRate: 48000 })).toBe("confirmReclock");
    expect(rateAction(96000, { followUsb: true, sampleRate: 48000 })).toBe("askChoice");
  });
});

describe("microSD recorder hold", () => {
  beforeEach(() => vi.resetAllMocks());

  // The six states the unit reports, as the control package names them.
  it("reads a playback and a recording apart", () => {
    expect(
      ["stopped", "playing", "playback-paused", "recording", "record-standby", "recording-paused"].map(sdRecorderHold),
    ).toEqual([null, "playback", "playback", "recording", "recording", "recording"]);
  });

  // Through the control package: a state outside the six is an invalid answer, which the write that
  // asked for the hold stops on, as on a failed read.
  it("reads 836 through the package, refuses a state the unit does not report, and propagates a failed read", async () => {
    const urx44v = { id: "URX44V" } as const;
    vi.mocked(vdGet).mockResolvedValue(4);
    await expect(readSdRecorderHold(urx44v)).resolves.toBe("recording");
    expect(vi.mocked(vdGet).mock.calls).toEqual([[PARAMS.SD_PLAYBACK.id, 0, 0]]);
    vi.mocked(vdGet).mockResolvedValue(6);
    await expect(readSdRecorderHold(urx44v)).rejects.toThrow(`broker-bad-response: ${PARAMS.SD_PLAYBACK.id}:0:0`);
    vi.mocked(vdGet).mockRejectedValue(new Error("timeout"));
    await expect(readSdRecorderHold(urx44v)).rejects.toThrow("timeout");
  });
});

// Whether a card is in, through the control package: a switch's 0 or 1, and any other value refused, in a read and in
// an announcement alike.
describe("microSD card presence", () => {
  beforeEach(() => vi.resetAllMocks());

  it("reads 837 as a switch and refuses any other value", async () => {
    const urx44v = { id: "URX44V" } as const;
    vi.mocked(vdGet).mockResolvedValue(1);
    await expect(readCardPresent(urx44v)).resolves.toBe(true);
    vi.mocked(vdGet).mockResolvedValue(0);
    await expect(readCardPresent(urx44v)).resolves.toBe(false);
    vi.mocked(vdGet).mockResolvedValue(2);
    await expect(readCardPresent(urx44v)).rejects.toThrow(`broker-bad-response: ${PARAMS.SD_CARD.id}:0:0`);
    expect([0, 1, 2, -1].map((raw) => cardPresentOfNotify(urx44v, raw))).toEqual([false, true, null, null]);
  });
});

describe("microSD Track Count", () => {
  beforeEach(() => vi.resetAllMocks());

  // In tracks, through the control package, which refuses a raw outside 1…8 (2…16 tracks).
  it("reads 839 in tracks and refuses a raw outside the unit's counts", async () => {
    const urx44v = { id: "URX44V" } as const;
    vi.mocked(vdGet).mockResolvedValue(8);
    await expect(readTrackCount(urx44v)).resolves.toBe(16);
    vi.mocked(vdGet).mockResolvedValue(1);
    await expect(readTrackCount(urx44v)).resolves.toBe(2);
    for (const raw of [0, 9]) {
      vi.mocked(vdGet).mockResolvedValue(raw);
      await expect(readTrackCount(urx44v), `raw ${raw}`).rejects.toThrow(
        `broker-bad-response: ${PARAMS.SD_REC_TRACK_COUNT.id}:0:0`,
      );
    }
  });
});

describe("dryRun", () => {
  it("returns the plan's full command list", () => {
    const plan = basePlan();
    expect(dryRun(model, plan)).toEqual(planToCommands(model, plan));
  });
});

describe("diffPlan", () => {
  it("reports no diffs when the device already matches the plan", async () => {
    const plan = basePlan();
    const table = deviceTableFor(plan);
    vi.mocked(vdGet).mockImplementation((id, x, y) => Promise.resolve(table.get(`${id}:${x}:${y}`) ?? 0));
    const { diffs, errors } = await diffPlan(model, plan);
    expect(errors).toEqual([]);
    expect(diffs).toEqual([]);
  });

  // A unit holding a ducker level between whole dB holds what a plan read off it says, though the
  // package would send that value on its whole-dB step: no difference, until the plan is edited.
  it("takes a value the unit holds between the package's steps as the plan's own", async () => {
    const ducker = model.nodes.find((n) => n.kind === "ducker")!;
    const plan = basePlan();
    const withThreshold = (db: number): Plan => {
      const p = structuredClone(plan);
      p.nodeParams[ducker.id] = {
        ...p.nodeParams[ducker.id],
        ducker: { ...p.nodeParams[ducker.id]?.ducker, threshold: db },
      };
      return p;
    };
    const read = withThreshold(-40.5);
    const cmd = planToCommands(model, read).find((c) => c.name === "DUCKER_THRESHOLD" && c.node === ducker.id)!;
    expect([cmd.vdValue, cmd.exact], "the premise: the package sends it on its step").toEqual([-4100, -4050]);
    const table = deviceTableFor(read);
    table.set(`${cmd.paramId}:${cmd.x}:${cmd.y}`, -4050);
    vi.mocked(vdGet).mockImplementation((id, x, y) => Promise.resolve(table.get(`${id}:${x}:${y}`) ?? 0));
    expect((await diffPlan(model, read)).diffs).toEqual([]);
    expect((await comparePlan(planToCommands(model, read))).entries.every((e) => e.match)).toBe(true);
    const edited = (await diffPlan(model, withThreshold(-41))).diffs.map((d) => [
      d.command.name,
      d.command.vdValue,
      d.current,
    ]);
    expect(edited).toEqual([["DUCKER_THRESHOLD", -4100, -4050]]);
  });

  it("reports only the commands whose device value differs", async () => {
    const plan = basePlan();
    // A value the router writes and reads itself, which any raw is a reading of.
    const target = planToCommands(model, plan).find((c) => !c.setting && !c.readAs)!;
    const table = deviceTableFor(plan);
    table.set(`${target.paramId}:${target.x}:${target.y}`, target.vdValue + 1);
    vi.mocked(vdGet).mockImplementation((id, x, y) => Promise.resolve(table.get(`${id}:${x}:${y}`) ?? 0));
    const { diffs } = await diffPlan(model, plan);
    expect(diffs).toHaveLength(1);
    expect(diffs[0].command).toEqual(target);
    expect(diffs[0].current).toBe(target.vdValue + 1);
  });

  // An unreadable parameter leaves its device value unknown, so it is reported
  // and left out of the diff rather than written blind — the caller aborts the
  // whole write on a non-empty errors list.
  it("drops an unreadable command from the diff and records the error", async () => {
    const plan = basePlan();
    const target = planToCommands(model, plan)[0];
    const table = deviceTableFor(plan);
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      id === target.paramId && x === target.x && y === target.y
        ? Promise.reject(new Error("timeout"))
        : Promise.resolve(table.get(`${id}:${x}:${y}`) ?? 0),
    );
    const { diffs, errors } = await diffPlan(model, plan);
    expect(diffs).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("timeout");
  });

  // A caller that aborts on any read failure gains nothing from the rest of the
  // sweep, and on a link that times out rather than fails fast those reads are
  // minutes of waiting for an answer already decided.
  it("stops at the first read failure when asked to", async () => {
    const plan = basePlan();
    vi.mocked(vdGet).mockRejectedValue(new Error("timeout"));
    const all = await diffPlan(model, plan);
    const stopped = await diffPlan(model, plan, { stopOnError: true });
    expect(stopped.errors).toHaveLength(1);
    expect(all.errors.length).toBeGreaterThan(1);
  });
});

// The SSMCS compressor's internal Threshold and Makeup: a reading outside 0..200 is a failed read on
// every pass that compares the unit with a plan, as it is on the way into the plan — never a difference to
// send against, and never a "matches".
describe("the SSMCS internal settings' readings", () => {
  // CH 1 in SSMCS mode, both values at the top and the bottom of the set.
  function ssmcsPlan(): Plan {
    const plan = basePlan();
    plan.nodeParams.ch1 = { compEqType: 1, ssmcs: { comp: { threshold: 200, makeup: 0 } } };
    return plan;
  }
  const at = (plan: Plan, name: string) => planToCommands(model, plan).find((c) => c.name === name)!;
  const reading = (table: Map<string, number>, overrides: Record<string, number>) =>
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      const k = `${id}:${x}:${y}`;
      return Promise.resolve(overrides[k] ?? table.get(k) ?? 0);
    });

  it.each([
    ["SSMCS_COMP_THRESHOLD", 201],
    ["SSMCS_COMP_MAKEUP", -1],
  ])("fail diffPlan's and comparePlan's read of %s at %d", async (name, value) => {
    const plan = ssmcsPlan();
    const target = at(plan, name);
    reading(deviceTableFor(plan), { [`${target.paramId}:0:0`]: value });
    const diff = await diffPlan(model, plan);
    expect(diff.diffs).toEqual([]);
    expect(diff.errors).toEqual([`${name}: read ${value}, not an integer from 0 to 200`]);
    expect(diff.unread).toEqual([target]);
    expect(diff.refused).toEqual(diff.errors);
    const compare = await comparePlan(planToCommands(model, plan));
    expect(compare.errors).toEqual([`${name}: read ${value}, not an integer from 0 to 200`]);
    expect(compare.entries.some((e) => e.command.name === name)).toBe(false);
  });

  it("leave an ordinary read failure out of the refused lines", async () => {
    vi.mocked(vdGet).mockRejectedValue(new Error("timeout"));
    const diff = await diffPlan(model, ssmcsPlan());
    expect(diff.errors.length).toBeGreaterThan(0);
    expect(diff.refused).toEqual([]);
  });

  it("compare the ends of the set as ordinary readings", async () => {
    const plan = ssmcsPlan();
    reading(deviceTableFor(plan), {});
    const diff = await diffPlan(model, plan);
    expect([diff.diffs, diff.errors]).toEqual([[], []]);
    const compare = await comparePlan(planToCommands(model, plan));
    const both = compare.entries.filter((e) => e.command.name.startsWith("SSMCS_COMP_") && e.command.paramId >= 100);
    expect(both.map((e) => [e.command.name, e.device, e.match])).toEqual([
      ["SSMCS_COMP_THRESHOLD", 200, true],
      ["SSMCS_COMP_MAKEUP", 0, true],
    ]);
  });

  // A write the unit answers with an out-of-range value is not re-sent against that answer: the converge
  // stops at the failed read and says so.
  it("stop a converge on such a reading instead of re-sending", async () => {
    const plan = ssmcsPlan();
    const target = at(plan, "SSMCS_COMP_THRESHOLD");
    const table = deviceTableFor(plan);
    table.set(`${target.paramId}:0:0`, 150);
    reading(table, {});
    vi.mocked(vdSet).mockImplementation((id, x, y) => {
      if (id === target.paramId) table.set(`${id}:${x}:${y}`, 201);
      return Promise.resolve();
    });
    const r = await sendConverging(model, plan, { settleMs: 0 });
    const sent = vi.mocked(vdSet).mock.calls.filter(([id]) => id === target.paramId);
    expect(sent).toEqual([[target.paramId, 0, 0, 200]]);
    expect(r.readErrors).toEqual(["SSMCS_COMP_THRESHOLD: read 201, not an integer from 0 to 200"]);
  });
});

describe("sendCommands", () => {
  it("sends every command and reports each as ok", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const commands = planToCommands(model, basePlan());
    const outcomes = await sendCommands(commands);
    expect(outcomes).toHaveLength(commands.length);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(vi.mocked(vdSet)).toHaveBeenCalledTimes(commands.length);
  });

  // Order matters (a type selector binds the array that follows it), so the loop
  // stops at the first failure and the rest are reported as never attempted.
  it("stops at the first failure and marks the rest as skipped", async () => {
    const commands = planToCommands(model, basePlan());
    const first = commands[0];
    vi.mocked(vdSet).mockImplementation((id, x, y) =>
      id === first.paramId && x === first.x && y === first.y ? Promise.reject(new Error("nak")) : Promise.resolve(),
    );
    const outcomes = await sendCommands(commands);
    expect(outcomes).toHaveLength(commands.length);
    expect(outcomes[0].ok).toBe(false);
    expect(outcomes[0].error).toBe("nak");
    expect(outcomes[0].skipped).toBeUndefined();
    expect(outcomes.slice(1).every((o) => !o.ok && o.skipped === true)).toBe(true);
    // Only the failing command reached the transport.
    expect(vi.mocked(vdSet)).toHaveBeenCalledTimes(1);
  });

  // A stop ends the loop on the send it interrupted. One the page or the shell refused for it
  // (a Console Lock, the connection's lost notifications) never left the app; one that failed
  // otherwise may have reached the unit, and whoever decides what a write leaves standing is told.
  it.each([
    ["writes-held: the unit announced Console Lock (fetch 3)", false],
    ["notifications-lost: a change the unit announced may not have reached the app, so nothing is written", false],
    ["broker-io: ConnectionReset", true],
  ] as const)("on a stop, tells the send it interrupted only when it may have gone out (%s)", async (error, told) => {
    const commands = planToCommands(model, basePlan());
    const stop = new AbortController();
    vi.mocked(vdSet).mockImplementation(async () => {
      stop.abort(new Error("stopped"));
      throw new Error(error);
    });
    const seen: SendOutcome[] = [];
    await expect(sendCommands(commands, stop.signal, (o) => seen.push(o))).rejects.toThrow("stopped");
    expect(vi.mocked(vdSet)).toHaveBeenCalledTimes(1);
    expect(seen.map((o) => [o.result, o.error])).toEqual(told ? [["unknown", error]] : []);
  });

  // A write the transport never sent (marked by `vdSet`, platform.ts `NOT_SENT`) never left: on a
  // stop it is not told, and otherwise it is told as unsent.
  it("tells a write the transport never sent as unsent, and not at all on a stop", async () => {
    const commands = planToCommands(model, basePlan());
    const unsent = (): Error => Object.assign(new Error("device-lost: the unit went offline"), { notSent: true });
    const stop = new AbortController();
    vi.mocked(vdSet).mockImplementation(async () => {
      stop.abort(new Error("stopped"));
      throw unsent();
    });
    const onStop: SendOutcome[] = [];
    await expect(sendCommands(commands, stop.signal, (o) => onStop.push(o))).rejects.toThrow("stopped");
    expect(onStop).toEqual([]);
    vi.mocked(vdSet).mockImplementation(async () => {
      throw unsent();
    });
    const told: SendOutcome[] = [];
    await sendCommands(commands, undefined, (o) => told.push(o));
    expect(told.map((o) => [o.result, o.unsent])).toEqual([["unknown", true]]);
  });
});

// The unit computes the 1-knob's bands from its base curve only at a Level that changes: a send that
// writes the base writes the Level's neighbour just before the Level, one write that reports as the Level's.
describe("sendCommands: the EQ 1-knob's base curve", () => {
  it("writes the Level's neighbour before the Level once the base has gone out", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const plan = basePlan();
    plan.nodeParams.ch3 = { eqOneKnob: { on: true, type: 0, level: 100 }, eqOneKnobBase: { low: -6, high: 6 } };
    const commands = planToCommands(model, plan).filter((c) => c.name.startsWith("EQ_ONE_KNOB") && c.y === 2);
    const outcomes = await sendCommands(commands);
    expect(outcomes.map((o) => o.ok)).toEqual(commands.map(() => true));
    expect(vi.mocked(vdSet).mock.calls.map(([id, , , v]) => [id, v])).toEqual([
      [46, 1],
      [47, 0],
      [73, -600],
      [88, 600],
      [48, 99],
      [48, 100],
    ]);
  });

  it("writes the Level alone where no base went out ahead of it in the send", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const plan = basePlan();
    plan.nodeParams.ch3 = { eqOneKnob: { on: true, type: 0, level: 60 }, eqOneKnobBase: { low: -6 } };
    const level = planToCommands(model, plan).filter((c) => c.name === "EQ_ONE_KNOB_LEVEL" && c.y === 2);
    await sendCommands(level);
    expect(vi.mocked(vdSet).mock.calls.map(([id, , , v]) => [id, v])).toEqual([[48, 60]]);
  });
});

// Clip Safe OFF landing together with an A.Gain write puts that A.Gain back, so the OFF is
// held until the unit has announced the A.Gain sent ahead of it.
describe("sendCommands: Clip Safe OFF behind an A.Gain", () => {
  const gain: VdCommand = { name: "HA_GAIN", paramId: PARAMS.HA_GAIN.id, x: 0, y: 0, vdValue: -500 } as VdCommand;
  const clip = (on: boolean): VdCommand =>
    ({ name: "CLIP_SAFE", paramId: PARAMS.CLIP_SAFE.id, x: 0, y: 0, vdValue: on ? 1 : 0 }) as VdCommand;
  const sentIds = (): number[] => vi.mocked(vdSet).mock.calls.map((c) => c[0]);
  const ticks = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it("holds the OFF until the A.Gain is announced", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const done = sendCommands([gain, clip(false)], undefined, undefined, undefined, 60_000);
    await ticks();
    expect(sentIds(), "only the A.Gain has gone out").toEqual([PARAMS.HA_GAIN.id]);
    writeSettle.note({ paramId: PARAMS.HA_GAIN.id, x: 0, y: 0, value: -500 });
    const outcomes = await done;
    expect(sentIds()).toEqual([PARAMS.HA_GAIN.id, PARAMS.CLIP_SAFE.id]);
    expect(outcomes.every((o) => o.ok)).toBe(true);
  });

  it("does not hold an ON, nor an OFF with no A.Gain ahead of it", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    await sendCommands([gain, clip(true)], undefined, undefined, undefined, 60_000);
    await sendCommands([clip(false)], undefined, undefined, undefined, 60_000);
    expect(sentIds()).toEqual([PARAMS.HA_GAIN.id, PARAMS.CLIP_SAFE.id, PARAMS.CLIP_SAFE.id]);
  });
});

// An effect parameter's package write reads its holder's selector first (and REV-X Reverb Time its Room Size), and
// a read straight after a write answers the value it replaced until the write is announced: the value is
// held until the unit has announced the selector, FX type or Room Size sent ahead of it (`PrerequisiteHold`).
describe("sendCommands: an effect parameter behind what its package write reads first", () => {
  const at = (paramId: number, y: number, vdValue: number, setting: VdCommand["setting"]): VdCommand =>
    ({ name: "INSERT_FX", paramId, x: 0, y, vdValue, setting }) as VdCommand;
  const selector = at(135, 1, 512, { model: "URX44V", id: "channel.insert-fx.type", target: { channel: 2 } });
  const coarse = at(701, 6, 3, {
    model: "URX44V",
    id: "channel.insert-fx.parameter",
    target: { channel: 2, effect: "pitch-fix", parameter: "coarse" },
  });
  const fxType = at(679, 0, 0, { model: "URX44V", id: "bus.fx.type", target: { bus: "fx-1" } });
  const room = at(681, 12, 20, {
    model: "URX44V",
    id: "bus.fx.parameter",
    target: { bus: "fx-1", effect: "rev-x-hall", parameter: "room-size" },
  });
  const time = at(681, 7, 30, {
    model: "URX44V",
    id: "bus.fx.parameter",
    target: { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" },
    roomSize: 20,
  });
  const fx2Value = at(685, 7, 5, {
    model: "URX44V",
    id: "bus.fx.parameter",
    target: { bus: "fx-2", effect: "mono-delay", parameter: "feedback" },
  });
  const sent = (): string[] => vi.mocked(vdSet).mock.calls.map((c) => `${c[0]}:${c[2]}`);
  const ticks = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it("holds an engine value until the selector ahead of it is announced", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const done = sendCommands([selector, coarse], undefined, undefined, undefined, 60_000);
    await ticks();
    expect(sent(), "only the selector has gone out").toEqual(["135:1"]);
    writeSettle.note({ paramId: 135, x: 0, y: 1, value: 512 });
    const outcomes = await done;
    expect(sent()).toEqual(["135:1", "701:6"]);
    expect(outcomes.every((o) => o.ok)).toBe(true);
  });

  it("holds Reverb Time behind both its FX type and its Room Size", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const done = sendCommands([fxType, room, time], undefined, undefined, undefined, 60_000);
    await ticks();
    expect(sent(), "the type, and Room Size behind it, wait").toEqual(["679:0"]);
    writeSettle.note({ paramId: 679, x: 0, y: 0, value: 0 });
    await ticks();
    expect(sent(), "Room Size went out once the type was announced; Reverb Time waits for it").toEqual([
      "679:0",
      "681:12",
    ]);
    writeSettle.note({ paramId: 681, x: 0, y: 12, value: 20 });
    await done;
    expect(sent()).toEqual(["679:0", "681:12", "681:7"]);
  });

  it("does not hold a value behind another bus's type, nor one with nothing sent ahead of it", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    await sendCommands([fxType, fx2Value], undefined, undefined, undefined, 60_000);
    await sendCommands([coarse], undefined, undefined, undefined, 60_000);
    expect(sent()).toEqual(["679:0", "685:7", "701:6"]);
  });

  // The unit links or unlinks a pair a beat after the Signal Type write is acked and clears both channels' Insert FX
  // as it does: a selector sent in between is taken and then cleared.
  const signalType = (y: number, value: number): VdCommand =>
    ({
      name: "SIGNAL_TYPE",
      paramId: 23,
      x: 0,
      y,
      vdValue: value,
      setting: { model: "URX44V", id: "channel.stereo-link", target: { channel: y + 1 } },
    }) as VdCommand;
  const selectorOn = (y: number): VdCommand =>
    at(135, y, 1794, { model: "URX44V", id: "channel.insert-fx.type", target: { channel: y + 1 } });

  it("holds a channel's Insert-FX selector until its pair's Signal Type ahead of it is announced", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const done = sendCommands(
      [signalType(0, 0), selectorOn(0), selectorOn(1)],
      undefined,
      undefined,
      undefined,
      60_000,
    );
    await ticks();
    expect(sent(), "only the Signal Type has gone out").toEqual(["23:0"]);
    writeSettle.note({ paramId: 23, x: 0, y: 0, value: 0 });
    const outcomes = await done;
    expect(sent()).toEqual(["23:0", "135:0", "135:1"]);
    expect(outcomes.every((o) => o.ok)).toBe(true);
  });

  it("does not hold a selector behind another pair's Signal Type", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    await sendCommands([signalType(2, 0), selectorOn(0), selectorOn(1)], undefined, undefined, undefined, 60_000);
    expect(sent()).toEqual(["23:2", "135:0", "135:1"]);
  });
});

// A Flex12GEQ write through the package reads its bus's EQ Type first, and a band gain its side's Limit, which the
// bus's Link copies from the other side: each is held until the unit has announced the EQ Type, Limit or Link sent
// ahead of it (`PrerequisiteHold`), since a read straight after a write answers the value it replaced.
describe("sendCommands: a Flex12GEQ write behind what its package write reads first", () => {
  const at = (paramId: number, y: number, vdValue: number, setting: VdCommand["setting"], x = 0): VdCommand =>
    ({ name: "OUT_GEQ_BAND", paramId, x, y, vdValue, setting }) as VdCommand;
  const type = (y: number) =>
    at(590, y, 2, { model: "URX44V", id: "bus.eq.type", target: { bus: y ? "mix-2" : "mix-1" } });
  const on = at(636, 1, 1, { model: "URX44V", id: "bus.geq.on", target: { bus: "mix-1", side: "right" } });
  const link = at(637, 0, 1, { model: "URX44V", id: "bus.geq.link", target: { bus: "mix-1" } });
  const limitL = at(894, 0, 1, { model: "URX44V", id: "bus.geq.limit", target: { bus: "mix-1", side: "left" } });
  const gain = (y: number) =>
    at(638 + 17, y, 300, {
      model: "URX44V",
      id: "bus.geq.gain",
      target: { bus: "mix-1", side: y ? "right" : "left", band: "1000" },
    });
  const stereoGain = at(545, 0, -200, {
    model: "URX44V",
    id: "bus.geq.gain",
    target: { bus: "stereo", side: "left", band: "20" },
  });
  const sent = (): string[] => vi.mocked(vdSet).mock.calls.map((c) => `${c[0]}:${c[2]}`);
  const ticks = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it("holds a [GEQ] button until its bus's EQ Type ahead of it is announced", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const done = sendCommands([type(0), on], undefined, undefined, undefined, 60_000);
    await ticks();
    expect(sent(), "only the EQ Type has gone out").toEqual(["590:0"]);
    writeSettle.note({ paramId: 590, x: 0, y: 0, value: 2 });
    const outcomes = await done;
    expect(sent()).toEqual(["590:0", "636:1"]);
    expect(outcomes.every((o) => o.ok)).toBe(true);
  });

  it("holds a band gain behind its side's Limit and its bus's Link", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const done = sendCommands([link, limitL, gain(0)], undefined, undefined, undefined, 60_000);
    await ticks();
    expect(sent(), "the Link and the Limit go out; the gain waits").toEqual(["637:0", "894:0"]);
    writeSettle.note({ paramId: 894, x: 0, y: 0, value: 1 });
    await ticks();
    expect(sent(), "the Limit is announced; the gain still waits for the Link").toEqual(["637:0", "894:0"]);
    writeSettle.note({ paramId: 637, x: 0, y: 0, value: 1 });
    await done;
    expect(sent()).toEqual(["637:0", "894:0", "655:0"]);
  });

  it("does not hold a write behind another bus's EQ Type or another side's Limit, nor one with nothing sent ahead of it", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    await sendCommands([type(2), limitL, gain(1), stereoGain], undefined, undefined, undefined, 60_000);
    await sendCommands([on], undefined, undefined, undefined, 60_000);
    expect(sent()).toEqual(["590:2", "894:0", "655:1", "545:0", "636:1"]);
  });

  it("sends a held write once the bound has passed with no announcement", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const outcomes = await sendCommands([type(0), on], undefined, undefined, undefined, 20);
    expect(sent()).toEqual(["590:0", "636:1"]);
    expect(outcomes.every((o) => o.ok)).toBe(true);
  });
});

describe("sendConverging", () => {
  // A mutable device: vdSet stores, vdGet reads. An optional stubborn address
  // ignores writes until it has been written `stickAfter` times (models a param
  // the device resets as a side effect of another write, accepted on re-send).
  function installDevice(opts?: { stuckKey?: string; stickAfter?: number }): Map<string, number> {
    const table = new Map<string, number>();
    const writes = new Map<string, number>();
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      const k = `${id}:${x}:${y}`;
      return Promise.resolve(table.has(k) ? table.get(k)! : unwrittenRaw(id, x, y));
    });
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      const k = `${id}:${x}:${y}`;
      if (opts?.stuckKey === k) {
        const n = (writes.get(k) ?? 0) + 1;
        writes.set(k, n);
        if (opts.stickAfter !== undefined && n >= opts.stickAfter) table.set(k, v);
      } else {
        table.set(k, v);
      }
      return Promise.resolve();
    });
    return table;
  }

  // A plan that differs from a blank device (so there is something to write).
  function dirtyPlan(): Plan {
    const plan = basePlan();
    plan.nodeParams["ch1"] = { on: true, hpf: true };
    return plan;
  }

  it("converges in one round when every write sticks", async () => {
    installDevice();
    const r = await sendConverging(model, dirtyPlan(), { settleMs: 0 });
    expect(r.rounds).toBe(1);
    expect(r.residual).toEqual([]);
  });

  it("re-sends and converges a param the device drops on the first write", async () => {
    // CH_ON (140:0:0) is accepted only on its second write.
    installDevice({ stuckKey: "140:0:0", stickAfter: 2 });
    const r = await sendConverging(model, dirtyPlan(), { settleMs: 0 });
    expect(r.rounds).toBe(2);
    expect(r.residual).toEqual([]);
  });

  it("gives up after maxRounds and reports the residual for a stuck param", async () => {
    installDevice({ stuckKey: "140:0:0" }); // never sticks
    const r = await sendConverging(model, dirtyPlan(), { settleMs: 0 });
    expect(r.rounds).toBe(3);
    expect(r.residual.some((d) => d.command.paramId === 140)).toBe(true);
  });

  // A chain of sideEffect heads, each of which moves a value the round before it had already
  // settled: unlinking the pair drops CH2's COMP/EQ type, the type rebuilds CH2's SSMCS, and
  // the SSMCS morphing moves the A.Gain of the jack CH2 reads. Every link is a round of its own, four in all.
  function installHeadChainDevice(plan: Plan): Map<string, number> {
    const table = installDevice();
    for (const c of planToCommands(model, plan)) table.set(`${c.paramId}:${c.x}:${c.y}`, c.vdValue);
    const signalType = PARAMS.SIGNAL_TYPE.id;
    table.set(`${signalType}:0:0`, 1);
    table.set(`${signalType}:0:1`, 1);
    const ssmcs = planToCommands(model, plan).filter((c) => c.name.startsWith("SSMCS_") && c.y === 1);
    const inner = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, y, v) => {
      await inner(id, x, y, v);
      if (id === signalType) table.set(`${PARAMS.COMP_EQ_TYPE.id}:0:1`, 0);
      if (id === PARAMS.COMP_EQ_TYPE.id && y === 1) for (const c of ssmcs) table.set(`${c.paramId}:0:1`, 0);
      if (id === PARAMS.SSMCS_MORPHING.id && y === 1) table.set(`${PARAMS.HA_GAIN.id}:0:1`, 0);
    });
    return table;
  }
  function headChainPlan(): Plan {
    const plan = dirtyPlan();
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: false };
    plan.nodeParams["ch2"] = { on: true, compEqType: 1, ssmcs: { compDrive: 120, morphing: 40 } };
    // CH 2 reads jack 2, whose A.Gain (HA_GAIN y 1) the morph moves.
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch2:in", "source");
    plan.nodeParams["in.micline_1_2"] = { gainR: 6 };
    return plan;
  }

  it("follows a round that sent a sideEffect head with another, past the base budget", async () => {
    const plan = headChainPlan();
    const table = installHeadChainDevice(plan);

    const r = await sendConverging(model, plan, { settleMs: 0 });

    expect(r.residual).toEqual([]);
    expect(r.rounds).toBe(4);
    const gain = planToCommands(model, plan).find((c) => c.name === "HA_GAIN" && c.y === 1)!;
    expect(table.get(`${gain.paramId}:0:1`)).toBe(gain.vdValue);
  });

  // The unit's Pan Link on CH 3 -> MIX 1: turning it on sets the send's pans to the channel's
  // PAN, a channel PAN written while it is on carries the send pans with it, and a send pan
  // written while it is on moves the channel PAN instead — none of it announced. Writing MIX 1's
  // BUS Type turns its Pan Link off. `chPanTrail` records every value the channel PAN takes, so
  // a write that moved it on the way to the right answer is visible even when the last value is
  // right.
  function installPanLinkDevice(plan: Plan): {
    table: Map<string, number>;
    chPan: string;
    sendPans: string[];
    chPanTrail: number[];
  } {
    const table = installDevice();
    for (const c of planToCommands(model, plan)) table.set(`${c.paramId}:${c.x}:${c.y}`, c.vdValue);
    const ch = channelControl(model, "ch3")!;
    const sc = sendControl(model, "ch3", "bus.mix1")!;
    const chPan = `${ch.pan}:0:${ch.y}`;
    const sendPans = sc.pan.map((p) => `${p}:0:${sc.y}`);
    const link = `${PARAMS.PAN_LINK.id}:0:0`;
    const busType = `${PARAMS.BUS_TYPE.id}:0:0`;
    const chPanTrail: number[] = [];
    const inner = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, y, v) => {
      const k = `${id}:${x}:${y}`;
      const linked = table.get(link) === 1;
      await inner(id, x, y, v);
      if (k === busType) table.set(link, 0);
      if (k === link && v === 1) for (const s of sendPans) table.set(s, table.get(chPan) ?? 0);
      if (linked && k === chPan) for (const s of sendPans) table.set(s, v);
      if (linked && sendPans.includes(k)) {
        table.set(chPan, v);
        for (const s of sendPans) table.set(s, v);
      }
      // A send pan written at its L slot moves the R slot on the unit, linked or not.
      if (k === sendPans[0]) table.set(sendPans[1]!, v);
      if (k === chPan || (linked && sendPans.includes(k))) chPanTrail.push(table.get(chPan)!);
    });
    return { table, chPan, sendPans, chPanTrail };
  }
  const panConn = (plan: Plan, to: string) =>
    plan.connections.find((c) => c.from === "ch3:out" && c.to === `${to}:in`)!;

  // The write the unit fights: a plan read from a linked unit, with the channel PAN
  // moved. The send pans it read are the channel's old PAN, and writing them back moved the
  // channel there, round after round. Linked, they are the unit's to drive, so the one write
  // that goes out is the PAN, and the unit carries the send pans to it.
  it("writes a channel PAN moved under Pan Link in one round, sending no send pan", async () => {
    const plan = basePlan();
    plan.nodeParams["bus.mix1"] = { panLink: true };
    panConn(plan, "bus.stereo").params = { ...panConn(plan, "bus.stereo").params, pan: -20 };
    panConn(plan, "bus.mix1").params = { ...panConn(plan, "bus.mix1").params, pan: -20 };
    const { table, chPan, sendPans, chPanTrail } = installPanLinkDevice(plan);
    for (const s of sendPans) table.set(s, -20);
    panConn(plan, "bus.stereo").params = { ...panConn(plan, "bus.stereo").params, pan: 30 };

    const r = await sendConverging(model, plan, { settleMs: 0 });

    expect(r.residual).toEqual([]);
    expect(r.rounds).toBe(1);
    expect(r.outcomes.map((o) => o.command.name)).not.toContain("SEND_PAN");
    expect(chPanTrail).toEqual([30]);
    expect([table.get(chPan), ...sendPans.map((s) => table.get(s))]).toEqual([30, 30, 30]);
  });

  // The other direction: the plan's MIX 1 is not linked and holds a send pan of its own, the
  // unit's is. Pan Link has to be off on the unit before the send pan lands, or the send pan
  // moves the channel PAN and a second round has to put the channel back.
  it("turns Pan Link off before writing the send pans it was driving", async () => {
    const plan = basePlan();
    plan.nodeParams["bus.mix1"] = { panLink: false };
    panConn(plan, "bus.stereo").params = { ...panConn(plan, "bus.stereo").params, pan: -20 };
    panConn(plan, "bus.mix1").params = { ...panConn(plan, "bus.mix1").params, pan: 40 };
    const { table, chPan, sendPans, chPanTrail } = installPanLinkDevice(plan);
    table.set(`${PARAMS.PAN_LINK.id}:0:0`, 1);
    for (const s of sendPans) table.set(s, -20);

    const r = await sendConverging(model, plan, { settleMs: 0 });

    expect(r.residual).toEqual([]);
    expect(r.rounds).toBe(1);
    expect(chPanTrail).toEqual([]);
    expect([table.get(chPan), ...sendPans.map((s) => table.get(s))]).toEqual([-20, 40, 40]);
  });

  // A plan holding MIX 1 FIXED with Pan Link on, written to a unit on VARI with it off. Writing
  // the BUS Type turns the unit's Pan Link off, so the switch the plan holds has to go out after
  // it, or the unit ends unlinked and a second round has to put it back.
  it("writes Pan Link after the BUS Type that turns it off", async () => {
    const plan = basePlan();
    plan.nodeParams["bus.mix1"] = { busType: 1, panLink: true };
    const { table } = installPanLinkDevice(plan);
    table.set(`${PARAMS.BUS_TYPE.id}:0:0`, 0);
    table.set(`${PARAMS.BUS_TYPE.id}:0:1`, 0);
    table.set(`${PARAMS.PAN_LINK.id}:0:0`, 0);

    const r = await sendConverging(model, plan, { settleMs: 0 });

    expect(r.residual).toEqual([]);
    expect(r.rounds).toBe(1);
    expect(table.get(`${PARAMS.PAN_LINK.id}:0:0`)).toBe(1);
  });

  // The unit rebuilds the strip a preset drives a beat after the preset's write returns. A read
  // taken before that finds the strip still matching, the converge ends, and the rebuild then
  // replaces the plan's strip values with the preset's. The strip here already holds the plan's
  // values and only the preset differs, which is the state that read gets wrong.
  function installPresetRebuildingDevice(plan: Plan): { table: Map<string, number>; at: string; want: number } {
    const table = installDevice();
    for (const c of planToCommands(model, plan)) table.set(`${c.paramId}:${c.x}:${c.y}`, c.vdValue);
    const drive = planToCommands(model, plan).find((c) => c.name === "SSMCS_COMP_DRIVE" && c.y === 1)!;
    const at = `${drive.paramId}:0:1`;
    const strings = new Map<string, string>([["91:1", "0025"]]);
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) => Promise.resolve(strings.get(`${param}:${y}`) ?? ""));
    vi.mocked(vdSetStr).mockImplementation((param, _x, y, v) => {
      strings.set(`${param}:${y}`, v);
      if (param === PARAMS.SWEET_SPOT_DATA.id) setTimeout(() => table.set(at, 0), 10);
      return Promise.resolve();
    });
    return { table, at, want: drive.vdValue };
  }

  it("writes a differing preset and converges the strip again once its rebuild has landed", async () => {
    const plan = presetPlan();
    const { table, at, want } = installPresetRebuildingDevice(plan);

    const r = await sendPresetsAndReconverge(model, plan, { settleMs: 40 });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(r.presets.map((o) => o.ok)).toEqual([true]);
    expect(r.result?.residual).toEqual([]);
    expect(table.get(at)).toBe(want);
  });

  it("writes nothing and converges nothing when no preset differs", async () => {
    const plan = presetPlan();
    installPresetRebuildingDevice(plan);
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) =>
      Promise.resolve(param === PARAMS.SWEET_SPOT_DATA.id && y === 1 ? "0024" : param === 18 && y === 0 ? "Vox" : ""),
    );

    const r = await sendPresetsAndReconverge(model, plan, { settleMs: 40 });

    expect(r.result).toBeNull();
    expect(vi.mocked(vdSetStr)).not.toHaveBeenCalled();
  });

  it("stops a head that never settles at twice the base budget", async () => {
    const plan = headChainPlan();
    installHeadChainDevice(plan);
    const inner = vi.mocked(vdSet).getMockImplementation()!;
    // The COMP/EQ type is accepted and never kept.
    vi.mocked(vdSet).mockImplementation((id, x, y, v) =>
      id === PARAMS.COMP_EQ_TYPE.id && y === 1 ? Promise.resolve() : inner(id, x, y, v),
    );

    const r = await sendConverging(model, plan, { settleMs: 0 });

    expect(r.rounds).toBe(6);
    expect(r.residual.some((d) => d.command.name === "COMP_EQ_TYPE" && d.command.y === 1)).toBe(true);
  });

  // Re-sending the whole plan over a link that just failed would re-trigger the
  // side-effect resets this loop exists to settle, so one round is all it does.
  it("stops after a round that failed to send instead of retrying", async () => {
    installDevice();
    vi.mocked(vdSet).mockRejectedValue(new Error("link down"));
    const r = await sendConverging(model, dirtyPlan(), { settleMs: 0 });
    expect(r.rounds).toBe(1);
    expect(r.outcomes.some((o) => !o.ok && !o.skipped)).toBe(true);
  });

  // The EQ 1-knob reset chain: an OFF->ON transition discards the type back to
  // Intensity, and a type write discards the level to that type's neutral. A round
  // that re-sends only what differs walks the chain one link per round — ON, then
  // the type it just discarded, then the level that discarded — and the level lands
  // only in a round of its own. The chain travels as one group, so a single round
  // lands all three.
  it("re-sends a reset chain whole rather than one link per round", async () => {
    const table = installDevice();
    const inner = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, y, v) => {
      const wasOn = table.get(`46:${x}:${y}`) ?? 0;
      await inner(id, x, y, v);
      if (id === 46 && v === 1 && wasOn !== 1) table.set(`47:${x}:${y}`, 0);
      if (id === 47) table.set(`48:${x}:${y}`, 0);
    });
    // The device already holds the type and level the plan wants, with 1-knob off:
    // only the ON differs, which is exactly the state a round-1 bank reset leaves.
    table.set("47:0:0", 2);
    table.set("48:0:0", 11);
    const plan = dirtyPlan();
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], eqOneKnob: { on: true, type: 2, level: 11 } };

    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.residual).toEqual([]);
    expect(r.rounds).toBe(1);
    expect([table.get("46:0:0"), table.get("47:0:0"), table.get("48:0:0")]).toEqual([1, 2, 11]);
  });

  // `exclude` names addresses the caller knows the DEVICE is right about, so the loop must
  // neither read them nor send them. The live flush is the caller: a refetch head it wrote
  // has just handed those values to the unit, and the converge is otherwise about to write
  // the plan's pre-write copies straight back over them.
  it("neither reads nor sends an excluded address", async () => {
    const table = installDevice();
    const plan = dirtyPlan();
    table.set("139:0:0", 999); // the ch1 fader, away from the plan, so it WOULD be sent
    vi.mocked(vdGet).mockClear();

    const r = await sendConverging(model, plan, { settleMs: 0, exclude: new Set([addrKey(139, 0, 0)]) });
    expect(vi.mocked(vdGet).mock.calls.some(([id, x, y]) => id === 139 && x === 0 && y === 0)).toBe(false);
    expect(table.get("139:0:0")).toBe(999);
    // And it is not reported as something that failed to converge, which would send the
    // live flush into its teardown.
    expect(r.residual.some((d) => d.command.paramId === 139)).toBe(false);
  });

  // Group expansion is the way an excluded address could be sent without ever being
  // diffed: a round pulls in every member of a group any differing command belongs to.
  // The EQ 1-knob chain is the group that exists, so the exclusion is tested against it.
  it("does not let a group pull an excluded member back in", async () => {
    const table = installDevice();
    const inner = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, y, v) => {
      const wasOn = table.get(`46:${x}:${y}`) ?? 0;
      await inner(id, x, y, v);
      if (id === 46 && v === 1 && wasOn !== 1) table.set(`47:${x}:${y}`, 0);
      if (id === 47) table.set(`48:${x}:${y}`, 0);
    });
    table.set("47:0:0", 2);
    table.set("48:0:0", 11);
    const plan = dirtyPlan();
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], eqOneKnob: { on: true, type: 2, level: 11 } };

    // 48 differs from nothing here — it is reached only as a member of 46's group.
    await sendConverging(model, plan, { settleMs: 0, exclude: new Set([addrKey(48, 0, 0)]) });
    expect(vi.mocked(vdSet).mock.calls.some(([id]) => id === 48)).toBe(false);
    // The rest of the group still went, so the exclusion dropped one member rather than
    // suppressing the expansion.
    expect(vi.mocked(vdSet).mock.calls.some(([id]) => id === 46)).toBe(true);
  });

  // Does the COMP 1-knob chain need a group, the way the EQ 1-knob's does? Writing 42
  // discards 43 to 0, which is the same shape — and the EQ's group exists because
  // that shape ran the round budget out. This settles it by driving the chain rather than by
  // reasoning from the shape: the device below models the discard, and the case starts from
  // the state that produces the longest walk (only the ON differs, so round 1 sends 42 alone
  // and creates the difference at 43 that round 2 has to repair).
  //
  // It converges, in two rounds, inside the budget — so no group. The EQ's chain is three
  // links (46 discards 47, 47 discards 48), which walked a link per round costs a round each;
  // this one is two. Nothing further is discarded once 43 lands, because the values the level
  // recomputes are not emitted at all while the knob is on.
  it("walks the COMP 1-knob chain to convergence without a group", async () => {
    const table = installDevice();
    const inner = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation(async (id, x, y, v) => {
      const wasOn = table.get(`42:${x}:${y}`) ?? 0;
      await inner(id, x, y, v);
      if (id === 42 && v === 1 && wasOn !== 1) table.set(`43:${x}:${y}`, 0); // the unit's discard
    });
    table.set("43:0:0", 70); // the level the plan wants is already there; only the ON differs
    const plan = dirtyPlan();
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], comp: { oneKnob: true, oneKnobLevel: 70 } };

    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.residual).toEqual([]);
    expect(r.rounds).toBe(2);
    expect([table.get("42:0:0"), table.get("43:0:0")]).toEqual([1, 70]);
  });

  // A re-diff that cannot read the device leaves the residual unknowable, so the
  // loop ends and surfaces why rather than sending another round blind.
  it("stops and reports readErrors when a re-diff cannot read the device", async () => {
    installDevice({ stuckKey: "140:0:0" }); // forces a second round
    const realGet = vi.mocked(vdGet).getMockImplementation()!;
    let reads = 0;
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      // Fail once the first round's writes are done and the re-diff starts.
      if (++reads > 200 && id === 140) return Promise.reject(new Error("timeout"));
      return realGet(id, x, y);
    });
    const r = await sendConverging(model, dirtyPlan(), { settleMs: 0 });
    expect(r.readErrors.length).toBeGreaterThan(0);
    expect(r.rounds).toBeLessThan(3);
  });

  // +48V and HI-Z: a round never sends one of them ON while the unit, as the round's own read
  // found it, holds the other one on — and a round that turns the other one off first still
  // sends it, since the command order puts the OFF ahead of it.
  describe("+48V and HI-Z", () => {
    const Y = 2; // jack 3, which CH 3 reads
    const key = (id: number): string => `${id}:0:${Y}`;
    const JACK = "in.micline_3_4";
    const jackPlan = (phantomL: boolean, hiZL: boolean): Plan => {
      const plan = basePlan();
      setExclusiveConnection(plan, `${JACK}:out`, "ch3:in", "source");
      plan.nodeParams[JACK] = { ...plan.nodeParams[JACK], phantomL, hiZL };
      return plan;
    };
    const switchWrites = (): Array<[number, number]> =>
      vi
        .mocked(vdSet)
        .mock.calls.filter(([id, , y]) => y === Y && (id === PARAMS.PHANTOM.id || id === PARAMS.HI_Z.id))
        .map(([id, , , v]) => [id, v]);

    it("does not turn +48V back on while the unit holds HI-Z on", async () => {
      // The plan holds both on, as a read of a unit holding both leaves it; the unit's panel
      // has since turned +48V off.
      const plan = jackPlan(true, true);
      const table = installDevice();
      for (const [k, v] of deviceTableFor(plan)) table.set(k, v);
      table.set(key(PARAMS.PHANTOM.id), 0);
      const r = await sendConverging(model, plan, { settleMs: 0 });
      expect(switchWrites(), "no +48V ON over the unit's HI-Z").toEqual([]);
      expect(table.get(key(PARAMS.HI_Z.id)), "the unit's HI-Z is left as it is").toBe(1);
      expect(r.residual.map((d) => d.command.name)).toEqual(["PHANTOM"]);
    });

    // The live flush adds to `exclude` while the loop runs, as the unit announces a switch turned
    // on at its own panel, and a round sends nothing to an address it names by then.
    it("sends nothing to an address excluded after the round's read found it", async () => {
      const plan = jackPlan(false, false);
      const table = installDevice();
      for (const [k, v] of deviceTableFor(plan)) table.set(k, v);
      table.set(key(PARAMS.HI_Z.id), 1);
      const exclude = new Set<number>();
      const answer = vi.mocked(vdGet).getMockImplementation()!;
      vi.mocked(vdGet).mockImplementation(async (id, x, y) => {
        const v = await answer(id, x, y);
        if (id === PARAMS.HI_Z.id && y === Y) exclude.add(addrKey(id, x, y));
        return v;
      });
      await sendConverging(model, plan, { settleMs: 0, exclude });
      expect(exclude.size, "the premise: the read found it before it was excluded").toBe(1);
      expect(switchWrites(), "the unit's own HI-Z is left on").toEqual([]);
    });

    it("sends +48V ON behind the HI-Z OFF the same round sends", async () => {
      const plan = jackPlan(true, false);
      const table = installDevice();
      for (const [k, v] of deviceTableFor(plan)) table.set(k, v);
      table.set(key(PARAMS.PHANTOM.id), 0);
      table.set(key(PARAMS.HI_Z.id), 1);
      const r = await sendConverging(model, plan, { settleMs: 0 });
      expect(switchWrites()).toEqual([
        [PARAMS.HI_Z.id, 0],
        [PARAMS.PHANTOM.id, 1],
      ]);
      expect(r.residual).toEqual([]);
    });
  });
});

describe("formatWriteReport", () => {
  // A write aborted on a read failure wrote nothing, so the report must not file
  // those under "Write failures" — the fetch report already models reads properly.
  it("reports read failures as their own category, not as write failures", () => {
    const md = formatWriteReport("URX44V", [], [], ["CH_FADER: timeout"]);
    expect(md).toContain("## Read failures");
    expect(md).toContain("CH_FADER: timeout");
    expect(md).toContain("nothing was written");
    expect(md).not.toContain("Write failures: 1");
  });

  // A read that fails after something went out is a read-back that could not confirm the
  // write, not the read a write stops on — saying "nothing was written" there is false.
  it("says a write whose read-back failed was written and is unconfirmed", () => {
    const md = formatWriteReport("URX44V", [], [], ["CH_FADER: timeout"], { wrote: true });
    expect(md).toContain("Written, then read failures: 1");
    expect(md).toContain("could not be confirmed");
    expect(md).not.toContain("nothing was written");
  });

  it("names the strips an accepted preset rebuilt before the write stopped", () => {
    const md = formatWriteReport("URX44V", [{ name: "name 91:1", error: "nak" }], [], [], {
      wrote: true,
      unconfirmed: ["ch1"],
    });
    expect(md).toContain("strips not confirmed: 1");
    expect(md).toContain("## Not confirmed");
    expect(md).toContain("- ch1");
  });

  // A refusal and a failed read in one write: the headline counts both, since the refusal
  // alone would leave the read failures listed below it unannounced.
  it("counts read failures in the headline beside a refused write", () => {
    const md = formatWriteReport("URX44V", [{ name: "CH1 GATE", error: "nak" }], [], ["CH_FADER: timeout"]);
    expect(md).toContain("- Write failures: 1; parameters that did not converge: 0; read failures: 1");
    expect(md).toContain("## Read failures");
  });

  // The report reads only name/paramId/x/y/vdValue, so stub a minimal command
  // (the full VdCommand carries planValue/request, irrelevant to formatting).
  const cmd = (name: string, paramId: number, vdValue: number) =>
    ({ name, paramId, x: 0, y: 1, vdValue }) as unknown as VdCommand;

  it("lists write failures with their error", () => {
    const md = formatWriteReport("URX44V", [{ name: "CH1 GATE", error: "timed out" }], []);
    expect(md).toContain("Write failures: 1");
    expect(md).toContain("- CH1 GATE — timed out");
  });

  it("lists non-converged params with wrote vs device value", () => {
    const md = formatWriteReport("URX44V", [], [{ command: cmd("CH1 ON", 140, 1), current: 0 }]);
    expect(md).toContain("did not converge: 1");
    expect(md).toContain("CH1 ON @ 140:0:1 — wrote 1, device has 0");
  });

  it("renders an unreadable device value rather than crashing", () => {
    const md = formatWriteReport("URX44V", [], [{ command: cmd("CH1 ON", 140, 1), current: null }]);
    expect(md).toContain("device has unreadable");
  });

  // Both shapes are "it failed and said nothing": an outcome carrying no error at
  // all, and one carrying an empty message — which is what a rejection with no
  // reason leaves behind, and which used to print a bare dash.
  it("falls back to a generic reason for a failure that named none", () => {
    expect(formatWriteReport("URX44V", [{ name: "CH2 EQ" }], [])).toContain("- CH2 EQ — unknown error");
    expect(formatWriteReport("URX44V", [{ name: "CH2 EQ", error: "" }], [])).toContain("- CH2 EQ — unknown error");
  });
});

const cmpCmd = (name: string, paramId: number, vdValue: number) =>
  ({ name, paramId, x: 0, y: 1, vdValue }) as unknown as VdCommand;
const cmpEntry = (name: string, paramId: number, vdValue: number, device: number) => ({
  command: cmpCmd(name, paramId, vdValue),
  device,
  match: device === vdValue,
});

// One definition of the count rule, shared by the report and the status line.
describe("compareCounts", () => {
  it("counts compared and differ from the entries and returns the differing ones", () => {
    const { compared, differ, numDiffs, nameDiffs } = compareCounts(
      [cmpEntry("A", 1, 1, 1), cmpEntry("B", 2, 2, 9)],
      [{ write: { param: 18, y: 0, value: "x", node: "ch1" }, device: "y", match: false }],
    );
    expect(compared).toBe(3);
    expect(differ).toBe(2);
    expect(numDiffs.map((e) => e.command.name)).toEqual(["B"]);
    expect(nameDiffs).toHaveLength(1);
  });
});

describe("formatCompareReport", () => {
  const entry = cmpEntry;

  // The point of the full log: an all-match comparison still lists every read, so
  // an instant "matches" is verifiable as N reads that agreed rather than zero.
  it("logs every parameter, matched or not, with a compared count", () => {
    const md = formatCompareReport("URX44V", [entry("CH1 FADER", 139, 800, 800), entry("CH1 PAN", 140, 512, 480)], []);
    expect(md).toContain("Compared 2 parameters: 1 match, 1 differ");
    expect(md).toContain("## Full log (every parameter compared)");
    expect(md).toContain("CH1 FADER @ 139:0:1 — plan 800, device 800 — match");
    expect(md).toContain("CH1 PAN @ 140:0:1 — plan 512, device 480 — DIFFER");
  });

  it("surfaces the mismatches up top before the full log", () => {
    const md = formatCompareReport("URX44V", [entry("CH1 PAN", 140, 512, 480)], []);
    expect(md.indexOf("## Differences (plan vs device)")).toBeLessThan(md.indexOf("## Full log"));
    expect(md).toContain("- CH1 PAN @ 140:0:1 — plan 512, device 480");
  });

  it("compares names against the device value", () => {
    const md = formatCompareReport(
      "URX44V",
      [],
      [{ write: { param: 18, y: 2, value: "Lead Vox", node: "ch3" }, device: "ch 3", match: false }],
    );
    expect(md).toContain('name @ 18:2 — plan "Lead Vox", device "ch 3" — DIFFER');
  });

  // A read failure leaves the comparison incomplete, so it is its own section
  // rather than being folded into "matched".
  it("reports unreadable parameters as an incomplete comparison", () => {
    const md = formatCompareReport("URX44V", [entry("CH1 ON", 140, 1, 1)], [], ["CH_PAN: timeout"]);
    expect(md).toContain("1 match, 0 differ; 1 could not be read");
    expect(md).toContain("## Could not be read (comparison incomplete)");
    expect(md).toContain("CH_PAN: timeout");
  });

  // An address more than one node writes was compared against the surviving
  // node's value only — the others' plan values are on no address of their own,
  // so a "matches" there means less than it reads.
  it("names the nodes a shared address dropped", () => {
    const shared = entry("INSERT_FX_EFFECT", 689, -1500, -1500);
    shared.command.node = "ch2";
    shared.command.shadowed = ["ch1"];
    const md = formatCompareReport("URX44V", [shared], []);
    expect(md).toContain("1 match, 0 differ; 1 shared by more than one node");
    expect(md).toContain("## Shared device settings (one address, more than one node)");
    expect(md).toContain("- INSERT_FX_EFFECT @ 689:0:1 — kept ch2, dropped ch1");
  });

  it("omits the shared section when no address has more than one node", () => {
    const md = formatCompareReport("URX44V", [entry("CH1 PAN", 140, 512, 512)], []);
    expect(md).not.toContain("## Shared device settings");
    expect(md).not.toContain("shared by more than one node");
  });
});

describe("cancellation", () => {
  // Every sweep over the device checks the signal per command, so a cancel takes
  // effect within one round trip instead of after the whole plan.
  it("stops a read sweep before the first round trip", async () => {
    await expect(diffPlan(model, basePlan(), { signal: aborted() })).rejects.toThrow();
    expect(vi.mocked(vdGet)).not.toHaveBeenCalled();
  });

  it("stops a write sweep before the first round trip", async () => {
    await expect(sendCommands(planToCommands(model, basePlan()), aborted())).rejects.toThrow();
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  it("stops a comparison before the first round trip", async () => {
    await expect(comparePlan(planToCommands(model, basePlan()), aborted())).rejects.toThrow();
    expect(vi.mocked(vdGet)).not.toHaveBeenCalled();
  });

  it("stops a sweep partway once the signal fires", async () => {
    const ctl = new AbortController();
    let reads = 0;
    vi.mocked(vdGet).mockImplementation(() => {
      if (++reads === 3) ctl.abort();
      return Promise.resolve(0);
    });
    await expect(diffPlan(model, basePlan(), { signal: ctl.signal })).rejects.toThrow();
    expect(reads).toBe(3);
  });

  // The converge loop re-checks between rounds, so a cancel does not buy another
  // full re-send of the plan.
  // The loop's own exit condition is abort-on-first-read-error, so once one read has
  // failed the rest of the sweep is issued to be thrown away — several hundred round
  // trips on the exact link that is already too slow to answer. Diagnostics opt out:
  // the self-test's verdict is per-address, and a sweep that stopped early would
  // report everything after the failure as untested rather than as tested and passing.
  it("abandons the seed sweep at its first read failure, unless a diagnostic asks not to", async () => {
    vi.mocked(vdGet).mockRejectedValue(new Error("timeout"));
    const abortShaped = await sendConverging(model, basePlan(), { settleMs: 0 });
    expect(abortShaped.readErrors).toHaveLength(1);

    vi.mocked(vdGet).mockClear();
    const diagnostic = await sendConverging(model, basePlan(), { settleMs: 0, stopOnError: false });
    expect(diagnostic.readErrors.length).toBeGreaterThan(1);
  });

  it("stops the converge loop between rounds", async () => {
    const ctl = new AbortController();
    const plan = basePlan();
    const commands = planToCommands(model, plan);
    vi.mocked(vdGet).mockResolvedValue(-1);
    vi.mocked(vdSet).mockImplementation(() => {
      ctl.abort();
      return Promise.resolve();
    });
    await expect(
      sendConverging(model, plan, {
        initialDiffs: [{ command: commands[0], current: -1 }],
        settleMs: 0,
        signal: ctl.signal,
      }),
    ).rejects.toThrow();
  });
});

// The emit site is where `boundRaw` bounds the numeric leaves, and it is the one
// place every name passes on the way to the wire. The load funnel and the rename
// bound their own inputs, but a name also reaches the plan from a device read
// (`readback`) and from a rename made on the unit's own LCD, neither of which goes
// through either — so a plan holding an over-long name must still not emit one.
describe("planToNameWrites bounds what reaches the wire", () => {
  it("cuts a name no gate upstream of it happened to bound", () => {
    const plan = namedPlan();
    // `namedPlan` names every node, but only some carry a name control — so take the
    // target from what the emit actually writes rather than from the plan's keys.
    const carried = planToNameWrites(model, plan)[0].value;
    const target = Object.keys(plan.nodeNames).find((id) => plan.nodeNames[id] === carried)!;
    plan.nodeNames[target] = "あ".repeat(200);
    const writes = planToNameWrites(model, plan);
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect([...w.value].length).toBeLessThanOrEqual(NODE_NAME_MAX_CHARS);
    // Cut on a code-point boundary, so the wire never carries half a character.
    expect(writes.find((w) => w.value.startsWith("あ"))!.value).toBe("あ".repeat(NODE_NAME_MAX_CHARS));
  });
});

describe("diffNames", () => {
  // A stop between two names, or one that came during the last read, ends the diff with it.
  it("stops on a stop that came while it read, the last read included", async () => {
    const plan = namedPlan();
    const writes = planToNameWrites(model, plan);
    for (const at of [1, writes.length]) {
      const controller = new AbortController();
      let reads = 0;
      vi.mocked(vdGetStr).mockImplementation(async () => {
        if (++reads === at) controller.abort(new Error("stopped"));
        return "";
      });
      await expect(diffNames(model, plan, controller.signal)).rejects.toThrow("stopped");
      expect(reads, `stopped at read ${at}`).toBe(at);
    }
  });

  it("keeps only the names the device does not already have", async () => {
    const plan = namedPlan();
    const writes = planToNameWrites(model, plan);
    expect(writes.length).toBeGreaterThan(1);
    // The device agrees with everything but the first name.
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) =>
      Promise.resolve(
        param === writes[0].param && y === writes[0].y
          ? "something else"
          : (writes.find((w) => w.param === param && w.y === y)?.value ?? ""),
      ),
    );
    const { writes: out, errors } = await diffNames(model, plan);
    expect(errors).toEqual([]);
    expect(out).toEqual([writes[0]]);
  });

  it("reports nothing to write when every name already matches", async () => {
    const plan = namedPlan();
    const writes = planToNameWrites(model, plan);
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) =>
      Promise.resolve(writes.find((w) => w.param === param && w.y === y)?.value ?? ""),
    );
    expect(await diffNames(model, plan)).toEqual({ writes: [], errors: [] });
  });

  // The device pads a name out to its field width; a plan name that fits is not a
  // difference just because the device stores it with trailing blanks.
  it("compares against the device value with its padding trimmed", async () => {
    const plan = namedPlan();
    const writes = planToNameWrites(model, plan);
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) => {
      const value = writes.find((w) => w.param === param && w.y === y)?.value ?? "";
      return Promise.resolve(`${value}    `);
    });
    expect((await diffNames(model, plan)).writes).toEqual([]);
  });

  // The other side of that trim, and the one that could not converge. The trim above
  // is one-sided, so it only closes the gap when the PLAN side is clean — and a name
  // ending in a space survived every gate into the plan. The device does not settle it
  // either: a name ending in a space is stored and read back unchanged rather than
  // padded away. So the comparison differed on every sync and re-sent the name
  // forever, invisibly — each round reports one write and succeeds at it, and the two
  // names render identically wherever they are shown.
  it("does not re-send a name forever because the plan side carried the padding", async () => {
    const plan = namedPlan();
    for (const id of Object.keys(plan.nodeNames)) plan.nodeNames[id] += " ";
    const writes = planToNameWrites(model, plan);
    expect(writes.length).toBeGreaterThan(0);
    // Nothing leaves for the wire still carrying it — that value is what the device
    // then holds, and what the trimmed read is compared against.
    for (const w of writes) expect(w.value).toBe(w.value.trimEnd());
    // The device holds exactly what emit sent it.
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) =>
      Promise.resolve(writes.find((w) => w.param === param && w.y === y)?.value ?? ""),
    );
    expect((await diffNames(model, plan)).writes).toEqual([]);
  });

  // Matching diffPlan: an unreadable name is reported and left out, so the caller
  // aborts rather than writing over a name it could not read.
  it("leaves an unreadable name out of the writes and records the error", async () => {
    const plan = namedPlan();
    const writes = planToNameWrites(model, plan);
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) =>
      param === writes[0].param && y === writes[0].y
        ? Promise.reject(new Error("timeout"))
        : Promise.resolve("something else"),
    );
    const { writes: out, errors } = await diffNames(model, plan);
    expect(errors).toEqual([`name ${writes[0].param}:${writes[0].y}: timeout`]);
    expect(out).toHaveLength(writes.length - 1);
    expect(out).not.toContainEqual(writes[0]);
  });

  it("renders a non-Error rejection as a string rather than [object Object]", async () => {
    const plan = namedPlan();
    const writes = planToNameWrites(model, plan);
    vi.mocked(vdGetStr).mockRejectedValue("link-down");
    const { errors } = await diffNames(model, plan);
    expect(errors).toHaveLength(writes.length);
    expect(errors[0]).toBe(`name ${writes[0].param}:${writes[0].y}: link-down`);
  });

  it("reads nothing for a plan that names no node", async () => {
    expect(await diffNames(model, basePlan())).toEqual({ writes: [], errors: [] });
    expect(vi.mocked(vdGetStr)).not.toHaveBeenCalled();
  });
});

// What a restore puts back is the name the unit held, which is not always one this app can send: a
// channel's goes without the control characters the package refuses, every name is cut to the
// unit's eight characters with its trailing blanks dropped, and a preset is no string at all. The
// unit keeps a name exactly as written, so the comparison is exact and so is the test of whether
// a write can put the name back.
describe("diffHeldNames", () => {
  const held = new Map<string, HeldNameValue>([
    ["ch1", "A\tB"],
    ["ch2", "Vox"],
    ["ch3", "ABCDEFGHIJ"],
    ["ch4", "Vox\t"],
    ["bus.mix1", "   "],
    ["bus.mix2", ""],
    ["ch_5_6", { preset: "3" }],
  ]);
  // The fake holds a name per address; a node's addresses all take its one name unless a case sets
  // one of them apart. A preset reads as null through the package; the raw string read has no such
  // answer.
  const device = new Map<string, HeldNameValue>();
  const addrsOf = (node: string): { a: string; y: number }[] => {
    const nc = nameControl(model, node)!;
    return nc.instances.map((y) => ({ a: `${nc.param}:${y}`, y }));
  };
  const setNode = (node: string, name: HeldNameValue): void => {
    for (const { a } of addrsOf(node)) device.set(a, name);
  };
  const entries = (names: ReadonlyMap<string, HeldNameValue>): HeldName[] =>
    [...names].flatMap(([node, name]) => addrsOf(node).map(({ y }) => ({ node, y, held: name })));
  beforeEach(() => {
    device.clear();
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) => {
      const name = device.get(`${param}:${y}`);
      return Promise.resolve(typeof name === "string" ? name : "");
    });
    vi.mocked(deviceReadHeldName).mockImplementation((_setting, param, y) => {
      const a = `${param}:${y}`;
      return Promise.resolve(device.has(a) ? device.get(a)! : "");
    });
  });
  const nodesOf = (writes: readonly NameWrite[]): string[] => [...new Set(writes.map((w) => w.node!))];

  it("puts nothing back where the unit still holds each name exactly", async () => {
    for (const [node, name] of held) setNode(node, name);
    expect(await diffHeldNames(model, entries(held))).toEqual({ writes: [], errors: [], unwritable: [] });
  });

  it("writes back the names this app sends as they were, and leaves out the rest", async () => {
    for (const node of held.keys()) setNode(node, "Moved");
    const r = await diffHeldNames(model, entries(held));
    expect(r.errors).toEqual([]);
    expect(nodesOf(r.writes)).toEqual(["ch2", "bus.mix2"]);
    expect(r.writes.every((w) => w.value === held.get(w.node!))).toBe(true);
    expect(nodesOf(r.unwritable.map((u) => u.write))).toEqual(["ch1", "ch3", "ch4", "bus.mix1", "ch_5_6"]);
    expect(r.unwritable.map((u) => u.held)).toContainEqual({ preset: "3" });
  });

  // A preset is compared by its number: another preset is not the one that was there, and this app
  // writes no preset back.
  it("tells one preset from another", async () => {
    for (const [node, name] of held) setNode(node, name);
    expect((await diffHeldNames(model, entries(held))).unwritable).toEqual([]);
    setNode("ch_5_6", { preset: "4" });
    const r = await diffHeldNames(model, entries(held));
    expect(r.writes).toEqual([]);
    expect(r.unwritable.map((u) => [u.write.node, u.held])).toEqual([["ch_5_6", { preset: "3" }]]);
  });

  // A blank that went, or a trailing tab, is a difference: the unit does not pad names.
  it("tells a lost trailing blank from the name it ended", async () => {
    for (const [node, name] of held) setNode(node, name);
    setNode("ch4", "Vox");
    setNode("bus.mix1", "");
    const r = await diffHeldNames(model, entries(held));
    expect(nodesOf(r.unwritable.map((u) => u.write))).toEqual(["ch4", "bus.mix1"]);
    expect(r.writes).toEqual([]);
  });

  // A bus's name has two addresses, and the unit can hold a different name at each: each is read and
  // compared with what it held itself, never with the other's.
  it("reads and compares each address of a name on its own", async () => {
    const [l, r] = addrsOf("bus.stream");
    device.set(l!.a, "");
    device.set(r!.a, "StreamR");
    const { held: read, errors } = await readHeldNames(model);
    expect(errors).toEqual([]);
    expect(read.filter((h) => h.node === "bus.stream").map((h) => h.held)).toEqual(["", "StreamR"]);
    expect(await diffHeldNames(model, read)).toEqual({ writes: [], errors: [], unwritable: [] });
    device.set(r!.a, "Moved");
    const moved = await diffHeldNames(model, read);
    expect(moved.writes.map((w) => [w.node, w.y, w.value])).toEqual([["bus.stream", r!.y, "StreamR"]]);
  });

  // A bus's name is read through the control package at its first address and with the string read
  // at its second; a write back goes through the package where the package writes that name — not a
  // MIX's, which the router writes at both addresses itself.
  it("reads a bus's first name address through the package, and writes a MIX's itself", async () => {
    for (const [node, name] of held) setNode(node, name);
    vi.mocked(deviceReadHeldName).mockClear();
    const { held: read } = await readHeldNames(model);
    const viaPackage = vi.mocked(deviceReadHeldName).mock.calls.map(([setting, param, y]) => [param, y, setting]);
    const [mixL, mixR] = addrsOf("bus.mix2");
    const [streamL, streamR] = addrsOf("bus.stream");
    const at = (a: string) => viaPackage.find(([param, y]) => `${param}:${y}` === a)?.[2];
    expect(at(mixL!.a)).toEqual({ model: "URX44V", id: "bus.name", target: { bus: "mix-2" } });
    expect(at(streamL!.a)).toEqual({ model: "URX44V", id: "bus.name", target: { bus: "stream" } });
    expect(at(mixR!.a), "a bus's second address is read as a string").toBeUndefined();
    expect(at(streamR!.a)).toBeUndefined();
    setNode("bus.mix2", "Moved");
    setNode("bus.stream", "Moved");
    const back = (await diffHeldNames(model, read)).writes.map((w) => [w.node, w.y, w.setting?.id]);
    expect(back).toEqual([
      ["bus.mix2", mixL!.y, undefined],
      ["bus.mix2", mixR!.y, undefined],
      ["bus.stream", streamL!.y, "bus.name"],
      ["bus.stream", streamR!.y, undefined],
    ]);
  });

  it("names the channel's name it could not read and goes on", async () => {
    for (const [node, name] of held) setNode(node, name);
    vi.mocked(deviceReadHeldName).mockRejectedValueOnce(new Error("timeout"));
    const r = await diffHeldNames(model, entries(held));
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^name \d+:\d+: timeout$/);
  });

  it("names a name it could not read before the sweep", async () => {
    vi.mocked(vdGetStr).mockRejectedValueOnce(new Error("timeout"));
    const { held: read, errors } = await readHeldNames(model);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^name \d+:\d+: timeout$/);
    expect(read.length).toBeGreaterThan(0);
  });

  // A rejection that is no Error is still worded, in both reads.
  it("words a rejection that is no Error as a string", async () => {
    vi.mocked(vdGetStr).mockRejectedValueOnce("link-down");
    expect((await readHeldNames(model)).errors).toEqual([expect.stringMatching(/: link-down$/)]);
    for (const [node, name] of held) setNode(node, name);
    vi.mocked(deviceReadHeldName).mockRejectedValueOnce("link-down");
    expect((await diffHeldNames(model, entries(held))).errors).toEqual([expect.stringMatching(/: link-down$/)]);
  });

  // An address the model gives no name is no name to put back.
  it("passes over a held entry for a node with no name", async () => {
    expect(await diffHeldNames(model, [{ node: "in.micline_1_2", y: 0, held: "X" }])).toEqual({
      writes: [],
      errors: [],
      unwritable: [],
    });
  });
});

describe("sendNames", () => {
  // Each name's outcome is told as it lands, so a stop thrown between two names still says what
  // went out; a name a stop held throws the stop rather than failing.
  it("tells each outcome as it lands and stops between two names, or on a name a stop held", async () => {
    const writes = planToNameWrites(model, namedPlan());
    const controller = new AbortController();
    const told: boolean[] = [];
    vi.mocked(vdSetStr).mockImplementation(async () => {
      if (told.length === 1) controller.abort(new Error("stopped"));
    });
    await expect(sendNames(writes, controller.signal, (o) => told.push(o.ok))).rejects.toThrow("stopped");
    expect(told, "the two that landed").toEqual([true, true]);

    const held = new AbortController();
    vi.mocked(vdSetStr).mockImplementation(async () => {
      held.abort(new Error("locked"));
      throw new Error("writes-held: the unit is under Console Lock");
    });
    const heldTold: boolean[] = [];
    await expect(sendNames(writes, held.signal, (o) => heldTold.push(o.ok))).rejects.toThrow("locked");
    expect(heldTold, "a held name is no failure").toEqual([]);

    // A name that failed otherwise under the stop may have reached the unit: it is told.
    const lost = new AbortController();
    vi.mocked(vdSetStr).mockImplementation(async () => {
      lost.abort(new Error("lost"));
      throw new Error("broker-io: ConnectionReset");
    });
    const lostTold: Array<string | undefined> = [];
    await expect(sendNames(writes, lost.signal, (o) => lostTold.push(o.error))).rejects.toThrow("lost");
    expect(lostTold).toEqual(["broker-io: ConnectionReset"]);
  });

  it("writes every name through the string transport", async () => {
    vi.mocked(vdSetStr).mockResolvedValue(undefined);
    const writes = planToNameWrites(model, namedPlan());
    const outcomes = await sendNames(writes);
    expect(outcomes).toHaveLength(writes.length);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(vi.mocked(vdSetStr).mock.calls[0]).toEqual([writes[0].param, 0, writes[0].y, writes[0].value]);
  });

  // Names are idempotent and independent, so unlike sendCommands a failure does
  // not stop the rest: the write that failed is the only one reported failed.
  it("continues past a failure rather than skipping the rest", async () => {
    const writes = planToNameWrites(model, namedPlan());
    vi.mocked(vdSetStr).mockImplementation((param, _x, y) =>
      param === writes[0].param && y === writes[0].y ? Promise.reject(new Error("nak")) : Promise.resolve(),
    );
    const outcomes = await sendNames(writes);
    expect(outcomes[0]).toEqual({ write: writes[0], ok: false, error: "nak" });
    expect(outcomes.slice(1).every((o) => o.ok)).toBe(true);
    expect(vi.mocked(vdSetStr)).toHaveBeenCalledTimes(writes.length);
  });

  it("renders a non-Error rejection as a string", async () => {
    vi.mocked(vdSetStr).mockRejectedValue("link-down");
    const [outcome] = await sendNames(planToNameWrites(model, namedPlan()));
    expect(outcome.error).toBe("link-down");
  });

  it("writes nothing when there is nothing to write", async () => {
    expect(await sendNames([])).toEqual([]);
    expect(vi.mocked(vdSetStr)).not.toHaveBeenCalled();
  });
});

// CH2 in SSMCS with a Sweet Spot preset and one strip value of its own, plus a node name.
function presetPlan(): Plan {
  const plan = basePlan();
  plan.nodeParams["ch2"] = { on: true, compEqType: 1, ssmcs: { sweetSpotData: 24, compDrive: 120 } };
  plan.nodeNames["ch1"] = "Vox";
  return plan;
}

describe("sendPresetsFirst", () => {
  it("sends the preset alone and hands back its wait and the names", async () => {
    vi.mocked(vdSetStr).mockResolvedValue(undefined);
    const writes = planToNameWrites(model, presetPlan());
    const r = await sendPresetsFirst(writes);
    const preset = addrKey(PARAMS.SWEET_SPOT_DATA.id, 0, 1);
    expect(vi.mocked(vdSetStr).mock.calls).toEqual([[PARAMS.SWEET_SPOT_DATA.id, 0, 1, "0024"]]);
    expect(r.rest.map((w) => w.value)).toEqual(["Vox"]);
    expect([...r.pending.mustSettle]).toEqual([preset]);
    expect([...(r.pending.boundaryMarks?.keys() ?? [])]).toEqual([preset]);
  });

  // A refused preset rewrote nothing, so nothing is waited for on its account.
  it("waits for no preset the unit refused", async () => {
    vi.mocked(vdSetStr).mockRejectedValue(new Error("nak"));
    const r = await sendPresetsFirst(planToNameWrites(model, presetPlan()));
    expect(r.outcomes).toEqual([expect.objectContaining({ ok: false, error: "nak" })]);
    expect(r.pending.mustSettle.size).toBe(0);
  });

  // Three channels on presets: the second is refused. The first rebuilt its strip; the third
  // never goes out, as nothing after a refused write does.
  function threePresetPlan(): Plan {
    const plan = basePlan();
    for (const [id, preset] of [
      ["ch1", 5],
      ["ch2", 24],
      ["ch3", 7],
    ] as const)
      plan.nodeParams[id] = { on: true, compEqType: 1, ssmcs: { sweetSpotData: preset } };
    return plan;
  }
  const refuseSecond = (): void => {
    vi.mocked(vdSetStr).mockImplementation((param, _x, y) =>
      param === PARAMS.SWEET_SPOT_DATA.id && y === 1 ? Promise.reject(new Error("nak")) : Promise.resolve(),
    );
  };

  it("stops at the first refused preset and hands back the rest as not sent", async () => {
    refuseSecond();
    const r = await sendPresetsFirst(planToNameWrites(model, threePresetPlan()));
    expect(r.outcomes.map((o) => [o.write.node, o.ok])).toEqual([
      ["ch1", true],
      ["ch2", false],
    ]);
    expect(r.notSent.map((w) => w.node)).toEqual(["ch3"]);
    expect(vi.mocked(vdSetStr).mock.calls.map(([, , y]) => y)).toEqual([0, 1]);
  });

  it("names an accepted preset's node as unconfirmed when a later one is refused, and converges nothing", async () => {
    refuseSecond();
    vi.mocked(vdGetStr).mockResolvedValue("0001");
    vi.mocked(vdGet).mockResolvedValue(0);

    const r = await sendPresetsAndReconverge(model, threePresetPlan(), { settleMs: 0 });

    expect(r.result).toBeNull();
    expect(r.unconfirmed).toEqual(["ch1"]);
    expect(r.notSent.map((w) => w.node)).toEqual(["ch3"]);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  // A cancel between two presets stops the next one, as it stops the next numeric write; what
  // already went out is named, since its strip was rebuilt and nothing read it back.
  it("stops sending presets at a cancel and names what already went out", async () => {
    const controller = new AbortController();
    vi.mocked(vdSetStr).mockImplementation(() => {
      controller.abort();
      return Promise.resolve();
    });
    vi.mocked(vdGetStr).mockResolvedValue("0001");
    vi.mocked(vdGet).mockResolvedValue(0);

    const r = await sendPresetsAndReconverge(model, threePresetPlan(), { settleMs: 0, signal: controller.signal });

    expect(vi.mocked(vdSetStr).mock.calls.map(([, , y]) => y)).toEqual([0]);
    expect(r.canceled).toBe(true);
    expect(r.unconfirmed).toEqual(["ch1"]);
    expect(r.notSent.map((w) => w.node)).toEqual(["ch2", "ch3"]);
    expect(r.result).toBeNull();
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  // Once every preset has gone out, a cancel lands in the converge behind them, which throws. What
  // the presets did is still handed back: every accepted one rebuilt a strip nothing read back.
  it.each([
    ["while the last preset is sent", "last-preset"],
    ["inside the converge behind the presets", "reconverge"],
  ] as const)("names every accepted preset's node when cancelled %s", async (_label, at) => {
    const controller = new AbortController();
    vi.mocked(vdSetStr).mockImplementation((_param, _x, y) => {
      if (at === "last-preset" && y === 2) controller.abort();
      return Promise.resolve();
    });
    vi.mocked(vdGetStr).mockResolvedValue("0001");
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      if (at === "reconverge" && vi.mocked(vdSetStr).mock.calls.length === 3) controller.abort();
      return Promise.resolve(unwrittenRaw(id, x, y));
    });

    const r = await sendPresetsAndReconverge(model, threePresetPlan(), { settleMs: 0, signal: controller.signal });

    // Premise: the cancel came after the last preset, so none is left unsent.
    expect(vi.mocked(vdSetStr).mock.calls.map(([, , y]) => y)).toEqual([0, 1, 2]);
    if (at === "reconverge") expect(vi.mocked(vdGet)).toHaveBeenCalled();
    expect(r.canceled).toBe(true);
    expect(r.unconfirmed).toEqual(["ch1", "ch2", "ch3"]);
    expect(r.notSent).toEqual([]);
    expect(r.result).toBeNull();
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  // Only a cancel becomes `canceled`. Anything else the converge behind the presets throws is
  // the caller's to see, or a failure would be reported as the operator's own cancel.
  it("passes on a failure inside the converge behind the presets that is not a cancel", async () => {
    const controller = new AbortController();
    vi.mocked(vdSetStr).mockResolvedValue(undefined);
    vi.mocked(vdGetStr).mockResolvedValue("0001");
    vi.mocked(vdGet).mockImplementation((id, x, y) => Promise.resolve(unwrittenRaw(id, x, y)));
    vi.mocked(vdSet).mockResolvedValue(undefined);
    const boom = new Error("boom");

    const run = sendPresetsAndReconverge(model, threePresetPlan(), {
      settleMs: 0,
      signal: controller.signal,
      onSent: () => {
        throw boom;
      },
    });

    await expect(run).rejects.toBe(boom);
    // Premise: every preset went out and the converge behind them sent something.
    expect(vi.mocked(vdSetStr).mock.calls.map(([, , y]) => y)).toEqual([0, 1, 2]);
    expect(vi.mocked(vdSet)).toHaveBeenCalled();
  });

  // The presets are read before any goes out; a read that fails there sends none of them.
  it("sends no preset when the presets cannot be read first", async () => {
    vi.mocked(vdGetStr).mockRejectedValue(new Error("read timeout"));

    const r = await sendPresetsAndReconverge(model, threePresetPlan(), { settleMs: 0 });

    expect(r.readErrors.length).toBeGreaterThan(0);
    expect(r.presets).toEqual([]);
    expect(r.canceled).toBe(false);
    expect(r.result).toBeNull();
    expect(vi.mocked(vdSetStr)).not.toHaveBeenCalled();
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
  });

  // The shell rejects with a bare string as well as with an Error; either is the refusal's text.
  it("reports a preset refused with a value that is not an Error by that value", async () => {
    vi.mocked(vdSetStr).mockRejectedValue("broker-rejected");
    const r = await sendPresetsFirst(planToNameWrites(model, threePresetPlan()));
    expect(r.outcomes).toEqual([expect.objectContaining({ ok: false, error: "broker-rejected" })]);
  });
});

// A read that fails at an address an unverified mapping names is reported against that
// mapping — on URX44, jack 1's A.Gain rests on the jack axis — and one elsewhere carries no note.
describe("a failed read at a guessed address", () => {
  const m44 = getModel("URX44");
  const plan44 = (): Plan => {
    const plan = defaultPlan("URX44");
    ensureFixedConnections(m44, plan);
    return plan;
  };
  const failAt = (paramId: number, y: number): void =>
    void vi
      .mocked(vdGet)
      .mockImplementation((id, _x, yy) =>
        id === paramId && yy === y ? Promise.reject(new Error("timeout")) : Promise.resolve(unwrittenRaw(id, _x, yy)),
      );

  it("names the guess in diffPlan's error, and only there", async () => {
    failAt(PARAMS.HA_GAIN.id, 0);
    const { errors } = await diffPlan(m44, plan44());
    expect(errors).toEqual(["HA_GAIN (unverified mapping jack-axis): timeout"]);
    failAt(PARAMS.CH_ON.id, 0);
    expect((await diffPlan(m44, plan44())).errors).toEqual(["CH_ON: timeout"]);
  });

  it("names the guess in comparePlan's error when given the model", async () => {
    failAt(PARAMS.HA_GAIN.id, 0);
    const commands = planToCommands(m44, plan44());
    expect((await comparePlan(commands, undefined, m44)).errors).toEqual([
      "HA_GAIN (unverified mapping jack-axis): timeout",
    ]);
  });
});

// A MIX's colour is the router's own write at both instances, and is read as the control package
// reads it: at its first instance through the package, at its second as the raw, checked by the same
// rule. An index outside the palette is neither a match nor a difference, in a comparison, a diff
// before a write or the re-read after it.
describe("a MIX's colour, read as the control package reads it", () => {
  const coloured = (): Plan => {
    const plan = basePlan();
    plan.nodeColors["bus.mix1"] = COLOR_PALETTE[1]!.hex;
    return plan;
  };
  const colourAt = (y: number): string => `${PARAMS.MIX_COLOR.id}:0:${y}`;
  const addrOf = (c: VdCommand): string => `${c.paramId}:${c.x}:${c.y}`;
  const unitHolding = (plan: Plan, edit: Record<string, number>): void => {
    const table = deviceTableFor(plan);
    for (const [k, v] of Object.entries(edit)) table.set(k, v);
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      Promise.resolve(table.get(`${id}:${x}:${y}`) ?? unwrittenRaw(id, x, y)),
    );
  };

  it.each([0, 1])("fails the comparison at instance %i on an index outside the palette", async (y) => {
    const plan = coloured();
    unitHolding(plan, { [colourAt(y)]: 11 });
    const { entries, errors } = await comparePlan(planToCommands(model, plan));
    expect(errors).toEqual([expect.stringContaining(`broker-bad-response: ${colourAt(y)}`)]);
    expect(entries.some((e) => addrOf(e.command) === colourAt(y))).toBe(false);
  });

  // A reading the colour's setting refuses, at either instance, as a send's the package reads as an invalid
  // response is: a caller that reads the address again keeps it rather than taking the next answer.
  it.each([0, 1])("refuses an index outside the palette at instance %i as a reading its setting refuses", async (y) => {
    const plan = coloured();
    unitHolding(plan, { [colourAt(y)]: 11 });
    const command = planToCommands(model, plan).find((c) => addrOf(c) === colourAt(y))!;
    await expect(readAddressOf(command)).rejects.toBeInstanceOf(RefusedReadingError);
    const send = planToCommands(model, plan).find((c) => c.name === "SEND_ON")!;
    unitHolding(plan, { [addrOf(send)]: 2 });
    await expect(readAddressOf(send)).rejects.toBeInstanceOf(RefusedReadingError);
  });

  it("takes a palette index as a match or a difference at either instance", async () => {
    const plan = coloured();
    unitHolding(plan, { [colourAt(1)]: 0 });
    vi.mocked(deviceRead).mockClear();
    const { entries, errors } = await comparePlan(planToCommands(model, plan));
    // Through the package at the first instance alone: the package reads the colour there, and the
    // second is read at its own address.
    const viaPackage = vi.mocked(deviceRead).mock.calls.filter(([setting]) => setting.id === "bus.color");
    expect(viaPackage.map(([, p, x, y]) => `${p}:${x}:${y}`)).toEqual([colourAt(0)]);
    expect(errors).toEqual([]);
    const at = (y: number) => entries.find((e) => addrOf(e.command) === colourAt(y));
    expect(at(0)?.match).toBe(true);
    expect(at(1)).toMatchObject({ match: false, device: 0 });
  });

  it("leaves an index outside the palette out of the diff a write sends", async () => {
    const plan = coloured();
    unitHolding(plan, { [colourAt(0)]: -1, [colourAt(1)]: 11 });
    const { diffs, errors, unread } = await diffPlan(model, plan);
    expect(diffs.filter((d) => d.command.name === "MIX_COLOR")).toEqual([]);
    expect(errors).toHaveLength(2);
    expect(unread.map(addrOf).sort()).toEqual([colourAt(0), colourAt(1)]);
  });

  it("stops a converge whose re-read finds an index outside the palette, and sends it no more", async () => {
    const plan = coloured();
    const table = deviceTableFor(plan);
    table.set(colourAt(1), 10);
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      Promise.resolve(table.get(`${id}:${x}:${y}`) ?? unwrittenRaw(id, x, y)),
    );
    // The unit takes the write at the second instance and answers 11 there from then on.
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      table.set(`${id}:${x}:${y}`, `${id}:${x}:${y}` === colourAt(1) ? 11 : v);
      return Promise.resolve();
    });
    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.outcomes.filter((o) => addrOf(o.command) === colourAt(1))).toHaveLength(1);
    expect(r.readErrors).toEqual([expect.stringContaining(`broker-bad-response: ${colourAt(1)}`)]);
  });
});

describe("comparePlan", () => {
  // A comparison that returns "matches" instantly is otherwise indistinguishable
  // from one that read nothing, so every parameter is kept — matched or not.
  it("keeps every parameter it read, not only the mismatches", async () => {
    const plan = basePlan();
    const table = deviceTableFor(plan);
    vi.mocked(vdGet).mockImplementation((id, x, y) => Promise.resolve(table.get(`${id}:${x}:${y}`) ?? 0));
    const { entries, errors } = await comparePlan(planToCommands(model, plan));
    expect(errors).toEqual([]);
    expect(entries).toHaveLength(planToCommands(model, plan).length);
    expect(entries.every((e) => e.match)).toBe(true);
  });

  it("records the device's value beside the plan's on a mismatch", async () => {
    const plan = basePlan();
    // A value the router writes and reads itself, which any raw is a reading of.
    const target = planToCommands(model, plan).find((c) => !c.setting && !c.readAs)!;
    const table = deviceTableFor(plan);
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      const k = `${id}:${x}:${y}`;
      return Promise.resolve(k === `${target.paramId}:${target.x}:${target.y}` ? 12345 : (table.get(k) ?? 0));
    });
    const { entries } = await comparePlan(planToCommands(model, plan));
    const mismatch = entries.filter((e) => !e.match);
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0].device).toBe(12345);
    expect(mismatch[0].command.vdValue).toBe(target.vdValue);
  });

  // Reads all — no stopOnError — so one dead parameter does not truncate the audit,
  // and "matched" stays distinct from "could not be read".
  it("collects a read failure and keeps sweeping the rest", async () => {
    const plan = basePlan();
    const commands = planToCommands(model, plan);
    const table = deviceTableFor(plan);
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      id === commands[0].paramId && x === commands[0].x && y === commands[0].y
        ? Promise.reject(new Error("timeout"))
        : Promise.resolve(table.get(`${id}:${x}:${y}`) ?? 0),
    );
    const { entries, errors } = await comparePlan(planToCommands(model, plan));
    expect(errors).toEqual([`${commands[0].name}: timeout`]);
    expect(entries).toHaveLength(commands.length - 1);
    expect(vi.mocked(vdGet)).toHaveBeenCalledTimes(commands.length);
  });

  it("renders a non-Error rejection as a string", async () => {
    vi.mocked(vdGet).mockRejectedValue("link-down");
    const { entries, errors } = await comparePlan(planToCommands(model, basePlan()));
    expect(entries).toEqual([]);
    expect(errors[0]).toContain(": link-down");
  });
});

// The control package reads REV-X Reverb Time in the unit's Room Size, so what the plan's raw is held against is the
// unit's stop in the unit's own table. Encoded in the plan's, the unit's value is another stop where the two tables
// differ, or none — and a value with no raw failed the read, and the write with it.
describe("REV-X Reverb Time where the unit's Room Size is not the plan's", () => {
  const ROOM = `${FX_EFFECT_ARRAY_PARAM[0]}:0:12`;
  const TIME = `${FX_EFFECT_ARRAY_PARAM[0]}:0:7`;
  /** A plan whose FX 1 holds REV-X type `type` (Hall, Room, Plate) at Room Size `room` and Reverb Time `time`, and a
   *  unit that holds what the plan sends but `unitRoom` and `unitTime` there, and stores what it is written. */
  const setUp = (
    room: number,
    time: number,
    unitRoom: number,
    unitTime: number,
    type: number = FX_EFFECT_TYPE_DEFAULT[0],
  ) => {
    const plan = basePlan();
    plan.nodeParams["bus.fx1"] = { fxEffect: { type, params: { roomSize: room, reverbTime: time } } };
    const table = deviceTableFor(plan);
    table.set(ROOM, unitRoom);
    table.set(TIME, unitTime);
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      Promise.resolve(table.get(`${id}:${x}:${y}`) ?? unwrittenRaw(id, x, y)),
    );
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });
    return { plan, table };
  };
  const at = (plan: Plan, key: string): VdCommand =>
    planToCommands(model, plan).find((c) => `${c.paramId}:${c.x}:${c.y}` === key)!;

  it.each(
    [0, 1, 2].flatMap((type) =>
      [
        [0, 31],
        [31, 0],
        [0, 1],
      ].map(([room, unitRoom]) => [type, room!, unitRoom!] as const),
    ),
  )("reads type %i's unit stop at Room Size %i in the plan and %i on the unit", async (type, room, unitRoom) => {
    const { plan } = setUp(room, 23, unitRoom, 23, type);
    const diff = await diffPlan(model, plan);
    expect(diff.errors).toEqual([]);
    expect(diff.diffs.map((d) => [cmdAddr(d.command), d.current])).toEqual([[cmdAddr(at(plan, ROOM)), unitRoom]]);
    const { entries, errors } = await comparePlan([at(plan, ROOM), at(plan, TIME)]);
    expect(errors).toEqual([]);
    expect(entries.map((e) => [e.match, e.device])).toEqual([
      [false, unitRoom],
      [true, 23],
    ]);
  });

  // The unit's Room Size can move straight after Reverb Time is read. The stop held against the plan's is the one the
  // unit answered in that read, which the package checked under the Room Size it read first; no later reading of the
  // Room Size takes it back to a stop the unit never answered, or to none.
  it.each(
    [0, 1, 2].flatMap((type) =>
      [
        [0, 1],
        [0, 31],
        [31, 0],
      ].map(([from, to]) => [type, from!, to!] as const),
    ),
  )(
    "holds type %i's stop the unit answered when its Room Size moves from %i to %i after it",
    async (type, from, to) => {
      const moveAfterTime = (table: Map<string, number>): void => {
        const answer = vi.mocked(vdGet).getMockImplementation()!;
        let moved = false;
        vi.mocked(vdGet).mockImplementation(async (id, x, y) => {
          const raw = await answer(id, x, y);
          if (`${id}:${x}:${y}` === TIME && !moved) {
            moved = true;
            table.set(ROOM, to);
          }
          return raw;
        });
      };
      const diffed = setUp(from, 23, from, 24, type);
      moveAfterTime(diffed.table);
      const diff = await diffPlan(model, diffed.plan);
      expect(diff.errors).toEqual([]);
      expect(diff.diffs.map((d) => [cmdAddr(d.command), d.current])).toEqual([[cmdAddr(at(diffed.plan, TIME)), 24]]);

      const compared = setUp(from, 23, from, 24, type);
      moveAfterTime(compared.table);
      const { entries, errors } = await comparePlan([at(compared.plan, ROOM), at(compared.plan, TIME)]);
      expect(errors).toEqual([]);
      expect(entries.map((e) => [e.match, e.device])).toEqual([
        [true, from],
        [false, 24],
      ]);
    },
  );

  it("takes another stop of the unit's as a difference, and writes both to the plan's", async () => {
    const { plan, table } = setUp(0, 23, 31, 30);
    const diff = await diffPlan(model, plan);
    expect(diff.errors).toEqual([]);
    expect(diff.diffs.map((d) => [cmdAddr(d.command), d.current])).toEqual([
      [cmdAddr(at(plan, ROOM)), 31],
      [cmdAddr(at(plan, TIME)), 30],
    ]);
    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.residual).toEqual([]);
    expect([table.get(ROOM), table.get(TIME)]).toEqual([0, 23]);
  });
});

describe("compareNames", () => {
  it("keeps every name it read, matched or not, with the device's value", async () => {
    const plan = namedPlan();
    const writes = planToNameWrites(model, plan);
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) =>
      Promise.resolve(
        param === writes[0].param && y === writes[0].y
          ? "DEVICE"
          : `${writes.find((w) => w.param === param && w.y === y)?.value ?? ""}  `,
      ),
    );
    const { entries, errors } = await compareNames(model, planToNameWrites(model, plan));
    expect(errors).toEqual([]);
    expect(entries).toHaveLength(writes.length);
    expect(entries[0]).toEqual({ write: writes[0], device: "DEVICE", match: false });
    expect(entries.slice(1).every((e) => e.match)).toBe(true);
  });

  it("collects a read failure and keeps sweeping the rest", async () => {
    const plan = namedPlan();
    const writes = planToNameWrites(model, plan);
    vi.mocked(vdGetStr).mockImplementation((param, _x, y) =>
      param === writes[0].param && y === writes[0].y ? Promise.reject(new Error("timeout")) : Promise.resolve(""),
    );
    const { entries, errors } = await compareNames(model, planToNameWrites(model, plan));
    expect(errors).toEqual([`name ${writes[0].param}:${writes[0].y}: timeout`]);
    expect(entries).toHaveLength(writes.length - 1);
  });

  it("renders a non-Error rejection as a string", async () => {
    vi.mocked(vdGetStr).mockRejectedValue("link-down");
    const { errors } = await compareNames(model, planToNameWrites(model, namedPlan()));
    expect(errors[0]).toContain(": link-down");
  });

  // A MIX's name is the router's write at both addresses, and read through the control package at its
  // first as the readback reads it; STREAMING's goes through the package at its first alone.
  it("reads a bus's first name address through the package", async () => {
    const plan = basePlan();
    plan.nodeNames["bus.mix1"] = "MixA";
    plan.nodeNames["bus.stream"] = "Live";
    vi.mocked(vdGetStr).mockResolvedValue("");
    vi.mocked(deviceReadText).mockClear();
    const writes = planToNameWrites(model, plan);
    const { errors } = await compareNames(model, writes);
    expect(errors).toEqual([]);
    const viaPackage = vi.mocked(deviceReadText).mock.calls.map(([setting, , y]) => [setting.target, y]);
    const mix = nameControl(model, "bus.mix1")!.instances;
    const stream = nameControl(model, "bus.stream")!.instances;
    expect(viaPackage).toEqual([
      [{ bus: "mix-1" }, mix[0]],
      [{ bus: "stream" }, stream[0]],
    ]);
    expect(writes.map((w) => [w.node, w.y])).toEqual([
      ["bus.mix1", mix[0]],
      ["bus.mix1", mix[1]],
      ["bus.stream", stream[0]],
    ]);
  });

  it("reads nothing for a plan that names no node", async () => {
    expect(await compareNames(model, planToNameWrites(model, basePlan()))).toEqual({ entries: [], errors: [] });
    expect(vi.mocked(vdGetStr)).not.toHaveBeenCalled();
  });
});

// What a caller may take from a converge, as a set of ADDRESSES. A run-level verdict answers a
// different question: a write can succeed without having sent the address in question at all,
// which is how an earlier version of the adoption took values no write had touched.
//
// Driven through `sendConverging` rather than built as a literal. The first version of these
// cases handed the function a `ConvergeResult` object, which pins the arithmetic over a record
// and is blind to what the loop actually produces — and the loop produces a record these cases
// were reading wrong: `stopOnError` breaks the diff at the first read failure, so the addresses
// AFTER it are in neither `residual` nor `unread`, and subtracting those two left them
// confirmed although nothing had read them.
describe("the raws a converge found the unit holding", () => {
  const dirty = (): Plan => {
    const plan = basePlan();
    plan.nodeParams["ch1"] = { on: true, hpf: true };
    return plan;
  };
  const key = (c: VdCommand): string => `${c.paramId}:${c.x}:${c.y}`;
  /** A device that stores what it is written, with `breakAt` deciding which read throws. */
  const device = (breakAt?: (id: number, x: number, y: number) => boolean): Map<string, number> => {
    const table = new Map<string, number>();
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      if (breakAt?.(id, x, y)) return Promise.reject(new Error("read timeout"));
      const k = `${id}:${x}:${y}`;
      return Promise.resolve(table.has(k) ? table.get(k)! : unwrittenRaw(id, x, y));
    });
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });
    return table;
  };

  /** One named command out of a plan's emit — the address a case refuses or watches. */
  const cmdFor = (plan: Plan, name: string): VdCommand => {
    const cmd = planToCommands(model, plan).find((c) => c.name === name)!;
    expect(cmd).toBeDefined();
    return cmd;
  };

  // The address every case watches: a ducker threshold the unit holds between the package's whole-dB
  // steps, which the plan read off it says and the package would send on its step. The one form of
  // address `held` records, since only there does the read say which of two values the unit holds.
  const ducker = model.nodes.find((n) => n.kind === "ducker")!;
  /** `plan` with its ducker threshold between the steps, and the unit holding it there. */
  const between = (plan: Plan, table: Map<string, number>): VdCommand => {
    plan.nodeParams[ducker.id] = {
      ...plan.nodeParams[ducker.id],
      ducker: { ...plan.nodeParams[ducker.id]?.ducker, threshold: -40.5 },
    };
    const cmd = planToCommands(model, plan).find((c) => c.name === "DUCKER_THRESHOLD" && c.node === ducker.id)!;
    expect([cmd.vdValue, cmd.exact], "the premise: the package sends it on its step").toEqual([-4100, -4050]);
    table.set(key(cmd), -4050);
    return cmd;
  };

  /** The shell's own message for an answer that DECLINED a write, as `vd.rs` spells it. A
   *  bare "nak" is a failure whose fate is UNKNOWN, which is a different case and the one a
   *  stand-in silently turned every refusal into. */
  const refusal = (cmd: VdCommand): Error =>
    new Error(`broker-rejected: ${cmd.paramId}:${cmd.x}:${cmd.y} (response_code 400)`);

  /** A device that drops every write to `cmd`'s address — so it is still differing when the
   *  round's re-read comes round — and then answers the second one with `fail`, stopping the
   *  loop. */
  const stubborn = (cmd: VdCommand, fail: (c: VdCommand) => Error = refusal): Map<string, number> => {
    const table = device();
    let sets = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (id === cmd.paramId && x === cmd.x && y === cmd.y) {
        return ++sets > 1 ? Promise.reject(fail(cmd)) : Promise.resolve();
      }
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });
    return table;
  };

  const failedAt = (r: { outcomes: SendOutcome[] }, cmd: VdCommand): boolean =>
    r.outcomes.some((o) => reachedAndFailed(o) && cmdAddr(o.command) === cmdAddr(cmd));

  /** The factory plan with FX2's type moved off its factory value, so a head the device does not already hold
   *  is in the write. */
  const headedPlan = (): Plan => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.fx2"] = { ...plan.nodeParams["bus.fx2"], fxEffect: { type: 768 } };
    return plan;
  };

  /** The commands whose write moves values the catalogue does not enumerate, of those the device does
   *  not already hold: its unwritten answer differs from what the plan sends. */
  const headCmds = (plan: Plan): VdCommand[] => {
    const heads = new Set(
      Object.entries(PARAMS as Record<string, ParamSpec>)
        .filter(([, spec]) => spec.sideEffect !== undefined)
        .map(([name]) => name),
    );
    return planToCommands(model, plan).filter(
      (c) => heads.has(c.name) && c.vdValue !== unwrittenRaw(c.paramId, c.x, c.y),
    );
  };

  it("records the raw a read found where the plan's value has two forms, and nothing else", async () => {
    const plan = dirty();
    const watched = between(plan, device());
    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.residual).toEqual([]);
    expect(r.outcomes.length, "the premise: the loop sent something").toBeGreaterThan(0);
    expect([...r.held]).toEqual([[cmdAddr(watched), -4050]]);
  });

  it("takes an address out once a later read finds it moved", async () => {
    // The last read's answer rather than the first: an address that agreed at round 1 and disagrees at
    // round 2 is one the unit no longer holds, and the front panel is a reachable way there while a
    // converge is running.
    const plan = defaultPlan("URX44V");
    const stuck = cmdFor(plan, "CH_ON");
    const table = device();
    const watched = between(plan, table);
    let stuckSets = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      if (id === stuck.paramId && x === stuck.x && y === stuck.y) {
        // Dropped every time, so a second round happens at all; on the second one the watched
        // address moves under the loop, the way a front-panel turn would move it.
        if (++stuckSets === 2) table.set(key(watched), -3000);
        return Promise.resolve();
      }
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });
    const r = await sendConverging(model, plan, { settleMs: 0, maxRounds: 2 });
    expect(r.rounds).toBe(2);
    expect(r.residual.map((d) => cmdAddr(d.command))).toContain(cmdAddr(watched));
    expect(r.held.has(cmdAddr(watched))).toBe(false);
  });

  it("leaves an address as it was when a later read of it fails", async () => {
    // The seed read reads the whole scope, a round goes out, and THEN the watched address's read fails.
    // Its last successful read still says where the unit is: a link that cannot answer now is not a unit
    // that moved.
    let sets = 0;
    let watchedAt = "";
    const plan = dirty();
    const watched = between(
      plan,
      device((id, x, y) => sets > 0 && `${id}:${x}:${y}` === watchedAt),
    );
    watchedAt = key(watched);
    const set = vi.mocked(vdSet).getMockImplementation()!;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      sets++;
      return set(id, x, y, v);
    });
    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.unread.map(cmdAddr), "the premise: the re-read of it failed").toEqual([cmdAddr(watched)]);
    expect(r.held.get(cmdAddr(watched))).toBe(-4050);
  });

  it("keeps an address a refused write cannot have moved", async () => {
    // Round 1 sends the whole diff and its re-read finds the watched address held; round 2 re-sends one
    // other address and the device refuses it. A refusal moved nothing.
    const plan = defaultPlan("URX44V");
    const stuck = cmdFor(plan, "CH_ON");
    const watched = between(plan, stubborn(stuck));
    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.rounds).toBe(2);
    expect(failedAt(r, stuck)).toBe(true);
    expect(r.held.get(cmdAddr(watched))).toBe(-4050);
  });

  it("keeps the addresses an ordinary command's unknown answer cannot have moved", async () => {
    // A write whose fate is unknown takes out what IT would have written, and an ordinary parameter
    // moves nothing else.
    const plan = defaultPlan("URX44V");
    const stuck = cmdFor(plan, "CH_ON");
    const watched = between(
      plan,
      stubborn(stuck, (c) => new Error(`broker-timeout: write at ${c.paramId}:${c.x}:${c.y}`)),
    );
    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.rounds).toBe(2);
    expect(r.outcomes.some((o) => o.result === "unknown" && cmdAddr(o.command) === cmdAddr(stuck))).toBe(true);
    expect(r.held.get(cmdAddr(watched))).toBe(-4050);
  });

  // The three below differ from each other in ONE thing — how the side-effect head's write ends — so
  // what each measures is that ending.
  it("keeps every address when a side-effect head is REFUSED", async () => {
    const plan = headedPlan();
    const head = headCmds(plan)[0]!;
    expect(head).toBeDefined();
    const watched = between(plan, stubborn(head));
    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.rounds).toBe(2);
    expect(failedAt(r, head)).toBe(true);
    expect(r.held.get(cmdAddr(watched))).toBe(-4050);
  });

  it("vouches for nothing when a side-effect head's answer never came", async () => {
    // The shell SENDS before it waits (the transport `vd.rs` runs on), so a timeout, a device-lost push
    // mid-write or a closed link leaves the request on the wire with its fate unknown — the head may
    // have landed and reset the very address an earlier round read. Only an explicit refusal says
    // otherwise.
    const plan = headedPlan();
    const head = headCmds(plan)[0]!;
    between(
      plan,
      stubborn(head, (c) => new Error(`device-lost: ${c.paramId}:${c.x}:${c.y}`)),
    );
    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.rounds).toBe(2);
    expect(r.outcomes.some((o) => o.result === "unknown" && cmdAddr(o.command) === cmdAddr(head))).toBe(true);
    expect(r.held.size).toBe(0);
  });

  it("drops everything once a side-effect head LANDS", async () => {
    // This round's head is acknowledged and the command after it is refused, so the loop stops with no
    // re-read: which values the head reset is what this loop settles by re-reading, and it never got to.
    const plan = headedPlan();
    const order = planToCommands(model, plan);
    const head = headCmds(plan)[0]!;
    const at = (c: VdCommand): number => order.findIndex((o) => cmdAddr(o) === cmdAddr(c));
    // After the head in EMIT order, since the send stops at the first refusal: written the other way
    // round the head never goes out and the case measures the refusal instead.
    const refused = order.find((c) => c.vdValue !== 0 && at(c) > at(head))!;
    expect(refused).toBeDefined();
    const table = device();
    between(plan, table);
    let refusedSets = 0;
    vi.mocked(vdSet).mockImplementation((id, x, y, v) => {
      const same = (c: VdCommand): boolean => id === c.paramId && x === c.x && y === c.y;
      // Both accepted and not kept, so a second round sends them again; only the later one is refused
      // there.
      if (same(head)) return Promise.resolve();
      if (same(refused)) return ++refusedSets > 1 ? Promise.reject(new Error("nak")) : Promise.resolve();
      table.set(`${id}:${x}:${y}`, v);
      return Promise.resolve();
    });
    const r = await sendConverging(model, plan, { settleMs: 0 });
    expect(r.rounds).toBe(2);
    // The head landed and the command behind it did not, which is what leaves no re-read.
    expect(r.outcomes.some((o) => o.ok && cmdAddr(o.command) === cmdAddr(head))).toBe(true);
    expect(failedAt(r, refused)).toBe(true);
    expect(r.held.size).toBe(0);
  });

  it("reads the shell's own codes for what a failure says about the write", async () => {
    // What separates the two is the code the shell raises, so the classification is asked of
    // the messages `vd.rs` actually writes rather than of a stand-in. Anything it does not
    // spell as a refusal — including a message carrying no code at all — leaves the write on
    // the wire, which is the direction a new code has to fail in.
    const cmd = planToCommands(model, dirty())[0]!;
    const codes: Array<[string, string]> = [
      [`broker-rejected: ${cmd.paramId}:${cmd.x}:${cmd.y} (response_code 400)`, "refused"],
      // A read the write made first, refused: the write was declined before it went out.
      [`broker-rejected-read: ${cmd.paramId}:${cmd.x}:${cmd.y} response_code 400`, "refused"],
      [`broker-timeout: write at ${cmd.paramId}:${cmd.x}:${cmd.y}`, "unknown"],
      ["device-lost: sync_status offline", "unknown"],
      ["broker-closed", "unknown"],
      ["control-worker-gone", "unknown"],
      ["something nobody has written yet", "unknown"],
    ];
    for (const [message, want] of codes) {
      vi.mocked(vdSet).mockRejectedValue(new Error(message));
      const [outcome] = await sendCommands([cmd]);
      expect(outcome!.result, message).toBe(want);
      expect(outcome!.ok, message).toBe(false);
    }
    vi.mocked(vdSet).mockResolvedValue(undefined);
    expect((await sendCommands([cmd]))[0]!.result).toBe("accepted");
  });

  it("stops differing once the unit takes the value the emit sends", async () => {
    // The plan holds a raw the app cannot send, the emit sends the value the control admits, and the
    // unit takes it. From then on the plan and the unit name different settings and no diff says so,
    // because the comparison uses that same admitted value — and the plan keeps the value it held.
    const lpf = fxParams(FX_EFFECT_TYPE_DEFAULT[1]).find((d) => d.key === "delayLpf")!;
    const below = lpf.rawMin! - 1;
    const plan = basePlan();
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: FX_EFFECT_TYPE_DEFAULT[1], params: { delayLpf: below } } };
    const slot = planToCommands(model, plan).find((c) => c.node === "bus.fx2" && c.y === lpf.slot)!;
    expect(slot).toBeDefined();
    expect(slot.vdValue).toBe(lpf.rawMin);
    device();
    const before = await diffPlan(model, plan);
    expect(before.diffs.some((d) => cmdAddr(d.command) === cmdAddr(slot))).toBe(true);
    await sendConverging(model, plan, { settleMs: 0 });
    const after = await diffPlan(model, plan);
    expect(after.diffs.some((d) => cmdAddr(d.command) === cmdAddr(slot))).toBe(false);
    // …while the plan still names the value the unit is not at.
    expect(plan.nodeParams["bus.fx2"]!.fxEffect!.params!.delayLpf).toBe(below);
  });
});

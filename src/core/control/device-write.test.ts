// @vitest-environment jsdom
// The one write funnel (`deviceWrite`): a command the control package owns goes through
// `writeSetting` over the shell's transport, worded and marked on failure as `vdSet` is; every
// other command goes out as `vd_set`. And the read beside it (`deviceRead`, `readAddressOf`):
// such a setting is read from the unit through `readSetting`.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as platform from "../platform";
import { readAddressOf } from "./client";
import {
  deviceRead,
  deviceReadKnob,
  deviceReadName,
  deviceReadRaw,
  deviceReadText,
  EffectNotHeldError,
  RefusedReadingError,
} from "./device-read";
import { OperationFailureError } from "@urx/device-control/operations";
import { deviceWrite, deviceWriteKnob, deviceWriteName, writeErrorOf } from "./device-write";
import shared from "../package-records.fixture.json";
import { errorText, t } from "../../i18n";
import { decodeSetting, type PackageSetting } from "./package-setting";
import { planToCommands, type VdCommand } from "./translate";
import { getModel } from "../../models";
import { emptyPlan, ensureFixedConnections } from "../plan";
import { EQ_TYPE_GEQ } from "../geq";

type Args = Record<string, unknown>;

function installShell(answers: Record<string, (args: Args) => unknown>) {
  const calls: Array<[string, Args]> = [];
  const invoke = vi.fn(async (cmd: string, args?: Args): Promise<unknown> => {
    calls.push([cmd, args ?? {}]);
    const answer = answers[cmd];
    if (!answer) throw new Error(`no answer for ${cmd}`);
    return answer(args ?? {});
  });
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, writable: true, value: { invoke } });
  return { calls };
}

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  platform.holdDeviceWrites(false);
});

const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const gain: PackageSetting = { model: "URX44V", id: "input.gain", target: { input: 2 } };
const source: PackageSetting = { model: "URX44V", id: "source.gain", target: { source: "usb-main-b" } };
const quiet = { vd_package_adopt: () => true, vd_package_finish: () => undefined, vd_package_floors: () => true };

/** A record of the shared fixture the shell builds (package-records.fixture.json), by its case. */
const recorded = (name: string): unknown => shared.find((r) => r.case === name)!.record;

describe("deviceWrite", () => {
  it("writes a command the package owns through the package, at the package's address and value", async () => {
    const shell = installShell({ vd_package_request: () => ({ record: accepted }), ...quiet });
    await deviceWrite({ paramId: 1, x: 0, y: 1, setting: gain }, 1200);
    await deviceWrite({ paramId: 14, x: 0, y: 0, setting: source }, -300);
    const requests = shell.calls
      .filter(([cmd]) => cmd === "vd_package_request")
      .map(([, a]) => [a.method, a.paramId, a.y, a.value]);
    expect(requests).toEqual([
      ["setNumeric", 1, "1", "1200"],
      ["setNumeric", 14, "0", "-300"],
    ]);
    expect(shell.calls.some(([cmd]) => cmd === "vd_set")).toBe(false);
  });

  it("writes a switch the package owns as 1 / 0", async () => {
    const shell = installShell({ vd_package_request: () => ({ record: accepted }), ...quiet });
    await deviceWrite(
      { paramId: 0, x: 0, y: 0, setting: { model: "URX22", id: "input.phantom", target: { input: 1 } } },
      1,
    );
    expect(shell.calls.find(([cmd]) => cmd === "vd_package_request")?.[1]).toMatchObject({
      paramId: 0,
      y: "0",
      value: "1",
    });
  });

  it("sends every other command as vd_set", async () => {
    const shell = installShell({ vd_set: () => null });
    await deviceWrite({ paramId: 23, x: 0, y: 2 }, 1);
    expect(shell.calls).toEqual([["vd_set", { paramId: 23, x: 0, y: 2, value: 1 }]]);
  });

  it("refuses a package write on the page's holds first, worded as vdSet's, with nothing sent", async () => {
    const shell = installShell({});
    platform.holdDeviceWrites(true);
    const error = await deviceWrite({ paramId: 1, x: 0, y: 1, setting: gain }, 1200).catch((e: unknown) => e);
    expect(String((error as Error).message)).toMatch(new RegExp(`^${platform.WRITES_HELD}:`));
    expect(platform.refusedBeforeSending(error)).toBe(true);
    expect(shell.calls).toEqual([]);
  });

  it("refuses a channel's name write on the page's holds first, with nothing sent", async () => {
    const shell = installShell({});
    platform.holdDeviceWrites(true);
    const name = { model: "URX44V", id: "channel.name", target: { channel: 1 } } as const;
    const error = await deviceWriteName({ param: 18, y: 0, setting: name }, "Vox").catch((e: unknown) => e);
    expect(String((error as Error).message)).toMatch(new RegExp(`^${platform.WRITES_HELD}:`));
    expect(platform.refusedBeforeSending(error)).toBe(true);
    expect(shell.calls).toEqual([]);
  });

  it("words the unit's rejection as vdSet's, with its response code", async () => {
    installShell({
      vd_package_request: () => ({
        record: {
          kind: "failure",
          failure: { kind: "cause", code: "device_rejected", phase: "response" },
          evidence: { state: "rejected", responseCode: "9" },
        },
      }),
      ...quiet,
    });
    const error = (await deviceWrite({ paramId: 1, x: 0, y: 1, setting: gain }, 1200).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe("broker-rejected: 1:0:1 response_code 9");
    expect(platform.refusedBeforeSending(error)).toBe(false);
  });

  it("marks a write the transport never sent, as vdSet does", async () => {
    installShell({
      vd_package_request: () => ({
        record: {
          kind: "failure",
          failure: { kind: "cause", code: "not_connected", phase: "admission" },
          evidence: { state: "not_sent" },
        },
      }),
      ...quiet,
    });
    const error = (await deviceWrite({ paramId: 1, x: 0, y: 1, setting: gain }, 1200).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe("not-connected");
    expect(platform.refusedBeforeSending(error)).toBe(true);
  });
});

describe("writeErrorOf", () => {
  it("passes on an error that is no operation failure as it is", () => {
    const error = new Error("other");
    expect(writeErrorOf(error, "1:0:0")).toBe(error);
    expect(writeErrorOf("text", "1:0:0").message).toBe("text");
  });

  // Every failure the shell's package link answers a write with, worded and marked as vdSet's.
  it.each([
    ["a send past its deadline", "broker-timeout: sending 1:0:1", false],
    ["a write held at admission", "broker-io: 1:0:1 refused locally", true],
    ["an argument refused at validation", "broker-bad-response: 1:0:1 could not be framed", true],
    ["a link lost while sending", "device-lost", false],
    ["an accepted write overflowing at delivery", "broker-io: notification_overflow", false],
  ])("words %s as vdSet's", async (name, text, notSent) => {
    installShell({ vd_package_request: () => ({ record: recorded(name) }), ...quiet });
    const error = (await deviceWrite({ paramId: 1, x: 0, y: 1, setting: gain }, 1200).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe(text);
    expect(platform.refusedBeforeSending(error)).toBe(notSent);
  });

  // A write the shell held for Console Lock lands after the page has handed the announcement on,
  // so the page's own hold is set by the time the refusal is worded.
  // The shell marks a write it held for the unit's Console Lock (`held`, vd/package.rs `Reply`). The refusal is the
  // lock's whatever the lock is by the time it is worded: an unlock in between leaves it so.
  it.each([
    ["while the lock holds", true],
    ["after the unit has unlocked", false],
  ])("words a write the shell held for Console Lock as the page's own hold, %s", async (_, locked) => {
    installShell({
      vd_package_request: () => {
        platform.holdDeviceWrites(locked);
        return { record: recorded("a write held at admission"), held: { fetch: null } };
      },
      ...quiet,
    });
    const error = (await deviceWrite({ paramId: 1, x: 0, y: 1, setting: gain }, 1200).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toMatch(new RegExp(`^${platform.WRITES_HELD}:`));
    expect(platform.refusedBeforeSending(error)).toBe(true);
  });

  // The same record the shell did not mark: not the lock's, so it is not worded as the lock's.
  it("words an unmarked refusal at admission as a local refusal", async () => {
    installShell({ vd_package_request: () => ({ record: recorded("a write held at admission") }), ...quiet });
    const error = (await deviceWrite({ paramId: 1, x: 0, y: 1, setting: gain }, 1200).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toMatch(/^broker-io: .* refused locally$/);
  });
});

// An effect parameter the control package stops before sending: its check that the holder's selector names the
// effect found another one. Worded apart from a Console Lock hold, and marked not sent.
describe("an effect parameter the package's check stops", () => {
  const coarse: PackageSetting = {
    model: "URX44V",
    id: "channel.insert-fx.parameter",
    target: { channel: 2, effect: "pitch-fix", parameter: "coarse" },
  };
  // The unit's CH 2 selector on Clean, where the write expects Pitch Fix.
  const unitOnClean = (args: Args) =>
    args.method === "getNumeric"
      ? { record: { kind: "success", value: args.paramId === 135 ? "256" : "0", evidence: { state: "read" } } }
      : { record: accepted };

  it("words a prerequisite refusal as effect-mismatch, with nothing sent", () => {
    const error = writeErrorOf(
      new OperationFailureError({ code: "precondition_failed", phase: "preparation", progress: null }),
      "701:0:6",
    );
    expect(error.message).toBe("effect-mismatch: 701:0:6");
    expect(platform.refusedBeforeSending(error)).toBe(true);
    expect(errorText(error)).toBe(t().error.shell.effectMismatch("701:0:6"));
  });

  it("refuses the write before sending it when the unit's selector names another effect", async () => {
    const shell = installShell({ vd_package_request: unitOnClean, ...quiet });
    const error = (await deviceWrite({ paramId: 701, x: 0, y: 6, setting: coarse }, 3).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe("effect-mismatch: 701:0:6");
    expect(platform.refusedBeforeSending(error)).toBe(true);
    expect(shell.calls.some(([cmd, a]) => cmd === "vd_package_request" && a.method === "setNumeric")).toBe(false);
  });

  it("reads it as a value the unit does not hold, rather than as a failed read", async () => {
    installShell({ vd_package_request: unitOnClean, ...quiet });
    const error = await deviceRead(coarse, 701, 0, 6).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EffectNotHeldError);
    expect((error as Error).message).toBe("effect-mismatch: 701:0:6");
  });
});

// A Flex12GEQ write through the package reads the unit's EQ Type first, and a band gain the side's Limit: a bus the
// unit holds on 4band PEQ, or a gain outside the Limit the unit holds, is refused before anything is sent, and worded
// as what the unit holds.
describe("deviceWrite: the Flex12GEQ bank's refusals", () => {
  const gain: PackageSetting = {
    model: "URX44V",
    id: "bus.geq.gain",
    target: { bus: "mix-1", side: "left", band: "1000" },
  };
  const on: PackageSetting = { model: "URX44V", id: "bus.geq.on", target: { bus: "mix-1", side: "left" } };
  // MIX 1 on `type` with the ±6 dB Limit at its left side.
  const unit = (type: string) => (args: Args) =>
    args.method === "getNumeric"
      ? reading(args.paramId === 590 ? type : args.paramId === 894 ? "2" : "0")
      : { record: accepted };
  const setsOf = (shell: ReturnType<typeof installShell>) =>
    shell.calls.filter(([cmd, a]) => cmd === "vd_package_request" && a.method === "setNumeric");

  it("refuses a GEQ write to a bus the unit holds on 4band PEQ, worded as that", async () => {
    const shell = installShell({ vd_package_request: unit("0"), ...quiet });
    for (const [setting, paramId, raw] of [
      [on, 636, 1],
      [gain, 655, 300],
    ] as const) {
      const error = (await deviceWrite({ paramId, x: 0, y: 0, setting }, raw).catch((e: unknown) => e)) as Error;
      expect(error.message).toBe(`geq-type-mismatch: ${paramId}:0:0`);
      expect(platform.refusedBeforeSending(error)).toBe(true);
      expect(errorText(error)).toBe(t().error.shell.geqTypeMismatch(`${paramId}:0:0`));
    }
    expect(setsOf(shell)).toEqual([]);
  });

  it("refuses a gain outside the Limit the unit holds on that side, worded as that, and sends one inside it", async () => {
    const shell = installShell({ vd_package_request: unit("2"), ...quiet });
    const error = (await deviceWrite({ paramId: 655, x: 0, y: 0, setting: gain }, 1000).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe("geq-limit-refused: 655:0:0");
    expect(platform.refusedBeforeSending(error)).toBe(true);
    expect(errorText(error)).toBe(t().error.shell.geqLimitRefused("655:0:0"));
    expect(setsOf(shell)).toEqual([]);
    await deviceWrite({ paramId: 655, x: 0, y: 0, setting: gain }, 550);
    expect(setsOf(shell).map(([, a]) => a.value)).toEqual(["550"]);
  });

  it("keeps the effect wording for an effect parameter's refusal", () => {
    const failure = new OperationFailureError({ code: "precondition_failed", phase: "preparation", progress: null });
    expect(writeErrorOf(failure, "701:0:6", "channel.insert-fx.parameter").message).toBe("effect-mismatch: 701:0:6");
    expect(
      writeErrorOf(
        new OperationFailureError({ code: "invalid_input", phase: "preparation", progress: null }),
        "1:0:1",
        "bus.geq.on",
      ).message,
    ).toBe("broker-bad-response: 1:0:1 could not be framed");
  });
});

const reading = (value: string) => ({ record: { kind: "success", value, evidence: { state: "read" } } });

describe("deviceRead", () => {
  // REV-X Reverb Time: the package reads the unit's FX type and Room Size before the value, and what a comparison holds
  // against the plan is the raw the unit answered for the value in that same read, whatever Room Size the plan's
  // setting carries.
  it("hands on the raw the unit answered in the same read, under the unit's own Room Size", async () => {
    const answers: Record<string, string> = { "679:0": "0", "681:12": "31", "681:7": "24" };
    const shell = installShell({
      vd_package_request: (a) => reading(answers[`${String(a.paramId)}:${String(a.y)}`] ?? "0"),
      ...quiet,
    });
    const time: PackageSetting = {
      model: "URX44V",
      id: "bus.fx.parameter",
      target: { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" },
      roomSize: 0,
    };
    const { raw, value } = await deviceReadRaw(time, 681, 0, 7);
    expect(raw).toBe(24);
    expect(value).toBe(decodeSetting({ ...time, roomSize: 31 }, 24));
    expect(
      shell.calls.filter(([cmd]) => cmd === "vd_package_request").map(([, a]) => `${String(a.paramId)}:${String(a.y)}`),
      "the package read the Room Size in the same read",
    ).toContain("681:12");
    const command = { name: "FX_EFFECT_PARAM", paramId: 681, x: 0, y: 7, vdValue: 23, setting: time } as VdCommand;
    expect(await readAddressOf(command)).toBe(24);
  });

  it("reads a setting the package owns through the package, decoded with its codec", async () => {
    const shell = installShell({ vd_package_request: () => reading("-500"), ...quiet });
    expect(await deviceRead(gain, 1, 0, 1)).toBe(-5);
    expect(
      shell.calls.filter(([cmd]) => cmd === "vd_package_request").map(([, a]) => [a.method, a.paramId, a.y]),
    ).toEqual([["getNumeric", 1, "1"]]);
    expect(shell.calls.some(([cmd]) => cmd === "vd_get")).toBe(false);
  });

  it("reads a switch the package owns as true / false", async () => {
    installShell({ vd_package_request: () => reading("1"), ...quiet });
    const phantom: PackageSetting = { model: "URX22", id: "input.phantom", target: { input: 1 } };
    expect(await deviceRead(phantom, 0, 0, 0)).toBe(true);
  });

  // The unit refusing the read itself: worded as a refused read, with the code the shell's record carries, not as a
  // refused write.
  it("words a read the unit refused as a refused read, with the unit's code", async () => {
    installShell({ vd_package_request: () => ({ record: recorded("a read the unit refused") }), ...quiet });
    const error = (await deviceRead(gain, 1, 0, 1).catch((e: unknown) => e)) as Error;
    const code = (recorded("a read the unit refused") as { evidence: { responseCode: string } }).evidence.responseCode;
    expect(error.message).toBe(`broker-rejected-read: 1:0:1 response_code ${code}`);
    expect(errorText(error)).toBe(t().error.shell.brokerRejectedRead(`1:0:1 response_code ${code}`));
  });

  // A refusal of that reading, as a value its setting does not have, which a caller that reads the
  // address again tells from a read that failed.
  it("fails a reading the package's codec refuses, worded as vdGet's bad response", async () => {
    installShell({ vd_package_request: () => reading("7100"), ...quiet });
    const error = (await deviceRead(gain, 1, 0, 1).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("broker-bad-response: 1:0:1");
    expect(error).toBeInstanceOf(RefusedReadingError);
  });

  // The record does not say what ended the link, so the words name both ends it could be.
  it("words a link lost at delivery as a dropped link", async () => {
    installShell({ vd_package_request: () => ({ record: recorded("a read lost at delivery") }), ...quiet });
    const error = (await deviceRead(gain, 1, 0, 1).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("device-lost");
    expect(errorText(error)).toBe(t().error.shell.deviceLost);
    expect(error, "a failed read, not a refused reading").not.toBeInstanceOf(RefusedReadingError);
  });

  it("words the unit's failure as vdGet's", async () => {
    installShell({
      vd_package_request: () => ({
        record: {
          kind: "failure",
          failure: { kind: "cause", code: "response_timeout", phase: "response" },
          evidence: { state: "unconfirmed" },
        },
      }),
      ...quiet,
    });
    const error = (await deviceRead(source, 14, 0, 0).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("broker-timeout: 14:0:0");
  });
});

describe("readAddressOf", () => {
  it("reads a command the package owns through the package, as the raw value it stands for", async () => {
    const shell = installShell({ vd_package_request: () => reading("-300"), ...quiet });
    const command = { name: "D_GAIN", paramId: 14, x: 0, y: 0, setting: source } as Parameters<typeof readAddressOf>[0];
    expect(await readAddressOf(command)).toBe(-300);
    expect(shell.calls.map(([cmd]) => cmd)).not.toContain("vd_get");
  });

  it("reads every other command with vd_get", async () => {
    const shell = installShell({ vd_get: () => 7 });
    const command = { name: "OUT_FADER", paramId: 23, x: 0, y: 2 } as Parameters<typeof readAddressOf>[0];
    expect(await readAddressOf(command)).toBe(7);
    expect(shell.calls).toEqual([["vd_get", { paramId: 23, x: 0, y: 2 }]]);
  });
});

// A channel's name goes through the control package too, as text; a bus's name, which it does not
// take, on the string path.
describe("a channel's name", () => {
  const name: PackageSetting = { model: "URX44V", id: "channel.name", target: { channel: 5 } };
  const read = (value: unknown) => ({ kind: "success", value, evidence: { state: "read" } });

  it("is written through the package as text, and a bus's name as a string write", async () => {
    const shell = installShell({ vd_package_request: () => ({ record: accepted }), vd_set_str: () => null, ...quiet });
    await deviceWriteName({ param: 206, y: 0, setting: name }, "Vox");
    await deviceWriteName({ param: 584, y: 0 }, "Mix A");
    expect(
      shell.calls.filter(([cmd]) => cmd === "vd_package_request").map(([, a]) => [a.method, a.paramId, a.y, a.value]),
    ).toEqual([["setText", 206, "0", "Vox"]]);
    expect(shell.calls.filter(([cmd]) => cmd === "vd_set_str").map(([, a]) => a.value)).toEqual(["Mix A"]);
  });

  it("is refused by the package before any request when it is longer than the unit takes", async () => {
    const shell = installShell({ vd_package_request: () => ({ record: accepted }), ...quiet });
    await expect(deviceWriteName({ param: 206, y: 0, setting: name }, "ninechars")).rejects.toThrow(
      "broker-bad-response: 206:0:0 could not be framed",
    );
    expect(shell.calls.some(([cmd]) => cmd === "vd_package_request")).toBe(false);
  });

  it("reads as its text, and as no name where the unit names the channel with a preset", async () => {
    let answer: unknown = read({ kind: "text", value: "Vox" });
    installShell({ vd_package_request: () => ({ record: answer }), ...quiet });
    expect(await deviceReadName(name, 206, 0)).toBe("Vox");
    // The shell answers a preset name with its index, as an integer.
    answer = read({ kind: "integer", value: "3" });
    expect(await deviceReadName(name, 206, 0)).toBe("");
  });
});

describe("the SSMCS Sweet Spot preset", () => {
  const preset: PackageSetting = { model: "URX44V", id: "channel.ssmcs.preset", target: { channel: 1 } };
  const read = (value: unknown) => ({ kind: "success", value, evidence: { state: "read" } });

  it("is written through the package as the index its four digits stand for", async () => {
    const shell = installShell({ vd_package_request: () => ({ record: accepted }), ...quiet });
    await deviceWriteName({ param: 91, y: 0, setting: preset }, "0002");
    expect(
      shell.calls.filter(([cmd]) => cmd === "vd_package_request").map(([, a]) => [a.method, a.paramId, a.y, a.value]),
    ).toEqual([["setText", 91, "0", "0002"]]);
  });

  it("is refused before any request when its text names no preset", async () => {
    const shell = installShell({ vd_package_request: () => ({ record: accepted }), ...quiet });
    await expect(deviceWriteName({ param: 91, y: 0, setting: preset }, "0035")).rejects.toThrow(
      /channel\.ssmcs\.preset/,
    );
    expect(shell.calls.some(([cmd]) => cmd === "vd_package_request")).toBe(false);
  });

  it("reads as its four digits, and fails a text the package reads as no preset", async () => {
    let answer: unknown = read("0003");
    const shell = installShell({ vd_package_request: () => ({ record: answer }), ...quiet });
    expect(await deviceReadText(preset, 91, 0)).toBe("0003");
    expect(shell.calls.filter(([cmd]) => cmd === "vd_package_request").map(([, a]) => a.method)).toEqual(["getText"]);
    answer = read("");
    await expect(deviceReadText(preset, 91, 0)).rejects.toThrow("broker-bad-response: 91:0:0");
  });
});

// The device controls (K35 "Device controls, integration and panel selection"): the sample rate's write reads
// Follow USB first, and the microSD recorder on a model with one; a refusal names what refused it, at the rate's
// address, with nothing sent, and a value there the package does not read names the address it was read at.
describe("a device setting whose write reads the unit first", () => {
  const rate = (model: string): PackageSetting => ({ model, id: "device.sample-rate", target: {} });
  // The unit's Follow USB, and its recorder's state, as the package reads them before the rate.
  const unit =
    (followUsb: string, recorder: string) =>
    (args: Args): unknown =>
      args.method === "getNumeric"
        ? reading(args.paramId === 848 ? followUsb : args.paramId === 836 ? recorder : "0")
        : { record: accepted };
  const sets = (calls: Array<[string, Args]>) =>
    calls.filter(([cmd, a]) => cmd === "vd_package_request" && a.method === "setNumeric");
  const reads = (calls: Array<[string, Args]>) =>
    calls.filter(([cmd, a]) => cmd === "vd_package_request" && a.method === "getNumeric").map(([, a]) => a.paramId);

  it("writes the rate once Follow USB is off, and the recorder stopped where the model has one", async () => {
    for (const [model, read] of [
      ["URX22", [848]],
      ["URX44V", [848, 836]],
    ] as const) {
      const shell = installShell({ vd_package_request: unit("0", "0"), ...quiet });
      await deviceWrite({ paramId: 766, x: 0, y: 0, setting: rate(model) }, 96000);
      expect(reads(shell.calls), model).toEqual(read);
      expect(
        sets(shell.calls).map(([, a]) => [a.paramId, a.value]),
        model,
      ).toEqual([[766, "96000"]]);
    }
  });

  it("refuses the rate while Follow USB is on, naming Follow USB, with nothing sent", async () => {
    const shell = installShell({ vd_package_request: unit("1", "0"), ...quiet });
    const error = (await deviceWrite({ paramId: 766, x: 0, y: 0, setting: rate("URX22") }, 96000).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe("follow-usb-on: 766:0:0");
    expect(platform.refusedBeforeSending(error)).toBe(true);
    expect(errorText(error)).toBe(t().error.shell.followUsbOn("766:0:0"));
    expect(sets(shell.calls)).toEqual([]);
  });

  it.each(["1", "3", "5"])("refuses the rate while the recorder is not stopped (%s), naming it", async (state) => {
    const shell = installShell({ vd_package_request: unit("0", state), ...quiet });
    const error = (await deviceWrite({ paramId: 766, x: 0, y: 0, setting: rate("URX44V") }, 96000).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe("recorder-busy: 766:0:0");
    expect(platform.refusedBeforeSending(error)).toBe(true);
    expect(errorText(error)).toBe(t().error.shell.recorderBusy("766:0:0"));
    expect(sets(shell.calls)).toEqual([]);
  });

  it("names the address a value it does not read came from, with nothing sent", async () => {
    for (const [followUsb, recorder, at] of [
      ["2", "0", "848:0:0"],
      ["0", "6", "836:0:0"],
    ] as const) {
      const shell = installShell({ vd_package_request: unit(followUsb, recorder), ...quiet });
      const error = (await deviceWrite({ paramId: 766, x: 0, y: 0, setting: rate("URX44V") }, 48000).catch(
        (e: unknown) => e,
      )) as Error;
      expect(error.message).toBe(`broker-bad-response: ${at}`);
      expect(platform.refusedBeforeSending(error)).toBe(true);
      expect(sets(shell.calls)).toEqual([]);
    }
  });

  // A read ahead of the rate that fails is that read's failure, at its own address and with the unit's own code; the
  // rate is not sent. The rate's own failure is the control.
  it.each([
    ["Follow USB's read times out", 848, "timeout", "broker-timeout: 848:0:0"],
    ["Follow USB's read is refused", 848, "400", "broker-rejected-read: 848:0:0 response_code 400"],
    ["the recorder's read times out", 836, "timeout", "broker-timeout: 836:0:0"],
    ["the recorder's read is refused", 836, "400", "broker-rejected-read: 836:0:0 response_code 400"],
  ] as const)("names the read when %s, with nothing sent", async (_, at, how, message) => {
    const failure =
      how === "timeout"
        ? {
            kind: "failure",
            failure: { kind: "cause", code: "response_timeout", phase: "response" },
            evidence: { state: "unconfirmed" },
          }
        : {
            kind: "failure",
            failure: { kind: "cause", code: "device_rejected", phase: "response" },
            evidence: { state: "rejected", responseCode: how },
          };
    const answer = unit("0", "0");
    const shell = installShell({
      vd_package_request: (args: Args) =>
        args.method === "getNumeric" && args.paramId === at ? { record: failure } : answer(args),
      ...quiet,
    });
    const error = (await deviceWrite({ paramId: 766, x: 0, y: 0, setting: rate("URX44V") }, 96000).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe(message);
    expect(platform.refusedBeforeSending(error)).toBe(true);
    expect(sets(shell.calls)).toEqual([]);
  });

  it("names the rate when the rate's own write is refused", async () => {
    const answer = unit("0", "0");
    installShell({
      vd_package_request: (args: Args) =>
        args.method === "setNumeric"
          ? {
              record: {
                kind: "failure",
                failure: { kind: "cause", code: "device_rejected", phase: "response" },
                evidence: { state: "rejected", responseCode: "400" },
              },
            }
          : answer(args),
      ...quiet,
    });
    const error = (await deviceWrite({ paramId: 766, x: 0, y: 0, setting: rate("URX44V") }, 96000).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe("broker-rejected: 766:0:0 response_code 400");
    expect(platform.refusedBeforeSending(error)).toBe(false);
  });
});

// An operation that makes more than one request — REV-X Reverb Time reads the unit's FX type and Room Size before its
// value — and the unit refusing one of them: the failure is that request's, at its own address with the unit's code,
// worded as a read or a write by what was refused. A write stopped by a refused read sent nothing.
describe("a request of the operation the unit refuses", () => {
  const time: PackageSetting = {
    model: "URX44V",
    id: "bus.fx.parameter",
    target: { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" },
    roomSize: 31,
  };
  const answers: Record<string, string> = { "679:0": "0", "681:12": "31", "681:7": "24" };
  const refusal = {
    kind: "failure",
    failure: { kind: "cause", code: "device_rejected", phase: "response" },
    evidence: { state: "rejected", responseCode: "404" },
  };
  const requests = (calls: Array<[string, Args]>) =>
    calls
      .filter(([cmd]) => cmd === "vd_package_request")
      .map(([, a]) => ({ method: String(a.method), where: `${String(a.paramId)}:${String(a.x)}:${String(a.y)}` }));
  /** The shell answering as the unit, refusing the `refuse`-th request (0-based) it is asked. */
  const refusing = (refuse: number) => {
    let n = 0;
    return installShell({
      vd_package_request: (a) =>
        n++ === refuse
          ? { record: refusal }
          : a.method === "getNumeric"
            ? {
                record: {
                  kind: "success",
                  value: answers[`${String(a.paramId)}:${String(a.y)}`] ?? "0",
                  evidence: { state: "read" },
                },
              }
            : { record: accepted },
      ...quiet,
    });
  };

  it("names the read it refused, of each the read makes", async () => {
    const all = refusing(-1);
    await deviceReadRaw(time, 681, 0, 7);
    const reads = requests(all.calls);
    expect(
      reads.map((r) => r.where),
      "the FX type and the Room Size before the value",
    ).toEqual(["679:0:0", "681:0:12", "681:0:7"]);
    for (const [i, read] of reads.entries()) {
      refusing(i);
      const error = (await deviceReadRaw(time, 681, 0, 7).catch((e: unknown) => e)) as Error;
      expect(error.message, read.where).toBe(`broker-rejected-read: ${read.where} response_code 404`);
    }
  });

  it("names the request it refused, of each the write makes, and sends nothing past a refused read", async () => {
    const all = refusing(-1);
    await deviceWrite({ paramId: 681, x: 0, y: 7, setting: time }, 23);
    const made = requests(all.calls);
    expect(
      made.map((r) => `${r.method} ${r.where}`),
      "the reads before the write",
    ).toEqual(["getNumeric 679:0:0", "getNumeric 681:0:12", "setNumeric 681:0:7"]);
    for (const [i, request] of made.entries()) {
      const shell = refusing(i);
      const error = (await deviceWrite({ paramId: 681, x: 0, y: 7, setting: time }, 23).catch(
        (e: unknown) => e,
      )) as Error;
      const read = request.method !== "setNumeric";
      expect(error.message, request.where).toBe(
        `${read ? "broker-rejected-read" : "broker-rejected"}: ${request.where} response_code 404`,
      );
      expect(platform.refusedBeforeSending(error), request.where).toBe(read);
      if (read)
        expect(
          requests(shell.calls).some((r) => r.method === "setNumeric"),
          request.where,
        ).toBe(false);
    }
  });
});

// A User Defined Knob's assignment: its three strings as one setting of the package, written in order and read whole.
describe("a knob's assignment", () => {
  const text = (value: string) => ({ record: { kind: "success", value, evidence: { state: "read" } } });
  const timedOut = {
    record: {
      kind: "failure",
      failure: { kind: "cause", code: "response_timeout", phase: "response" },
      evidence: { state: "unconfirmed" },
    },
  };

  it("is written as its Function, Parameter 1 and Parameter 2 in that order, at the knob's slot", async () => {
    const shell = installShell({ vd_package_request: () => ({ record: accepted }), ...quiet });
    await deviceWriteKnob("URX44V", 9, { fn: "Monitor", p1: "Monitor 2", p2: "Level" });
    expect(
      shell.calls.filter(([cmd]) => cmd === "vd_package_request").map(([, a]) => [a.method, a.paramId, a.y, a.value]),
    ).toEqual([
      ["setText", 770, "9", "Monitor"],
      ["setText", 771, "9", "Monitor 2"],
      ["setText", 772, "9", "Level"],
    ]);
  });

  it("is refused before any request off the package's seven assignments", async () => {
    const shell = installShell({ vd_package_request: () => ({ record: accepted }), ...quiet });
    await expect(deviceWriteKnob("URX44V", 0, { fn: "Monitor", p1: "Monitor 3", p2: "Level" })).rejects.toThrow(
      "broker-bad-response: 770:0:0 could not be framed",
    );
    expect(shell.calls.some(([cmd]) => cmd === "vd_package_request")).toBe(false);
  });

  it("stops at the string that fails, named by its address", async () => {
    const shell = installShell({
      vd_package_request: (a) => (a.paramId === 771 ? timedOut : { record: accepted }),
      ...quiet,
    });
    await expect(deviceWriteKnob("URX22", 4, { fn: "Brightness", p1: "Screen", p2: "" })).rejects.toThrow(
      "broker-timeout: 771:0:4",
    );
    expect(shell.calls.filter(([cmd]) => cmd === "vd_package_request").map(([, a]) => a.paramId)).toEqual([770, 771]);
  });

  // The unit refusing one of the three strings: named by its address, with the code the unit refused it with, as a
  // write that went out.
  it.each([770, 771, 772])("names the string the unit refused (%s), with the unit's code", async (refused) => {
    installShell({
      vd_package_request: (a) =>
        a.paramId === refused
          ? {
              record: {
                kind: "failure",
                failure: { kind: "cause", code: "device_rejected", phase: "response" },
                evidence: { state: "rejected", responseCode: "500" },
              },
            }
          : { record: accepted },
      ...quiet,
    });
    const error = (await deviceWriteKnob("URX44V", 9, { fn: "Monitor", p1: "Monitor 2", p2: "Level" }).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toBe(`broker-rejected: ${refused}:0:9 response_code 500`);
    expect(platform.refusedBeforeSending(error)).toBe(false);
  });

  it("is read as its three strings, padding included, and fails whole on any of them", async () => {
    const strings: Record<number, string> = { 770: "Phones  ", 771: "Phones 1", 772: "Level" };
    let fail: number | null = null;
    installShell({
      vd_package_request: (a) => (a.paramId === fail ? timedOut : text(strings[Number(a.paramId)] ?? "")),
      ...quiet,
    });
    expect(await deviceReadKnob("URX44V", 15)).toEqual({ fn: "Phones  ", p1: "Phones 1", p2: "Level" });
    for (const at of [770, 771, 772]) {
      fail = at;
      await expect(deviceReadKnob("URX44V", 15)).rejects.toThrow(`broker-timeout: ${at}:0:15`);
    }
  });
});

describe("plan midpoint values through deviceWrite", () => {
  const cases = [
    ["GATE_ATTACK", 100],
    ["GATE_HOLD", 9],
    ["GATE_DECAY", 107],
    ["COMP_RATIO", 115],
    ["COMP_ATTACK", 100],
    ["COMP_RELEASE", 107],
    ["DUCKER_ATTACK", 100],
    ["DUCKER_DECAY", 13],
  ] as const;
  it.each(cases)("sends the lower decimal stop for %s", async (name, raw) => {
    const model = getModel("URX44V");
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.nodeParams.ch1 = {
      gate: { attack: 0.1015, hold: 0.1, decay: 10.8 },
      comp: { ratio: 1.175, attack: 0.1015, release: 10.8 },
    };
    plan.nodeParams["out.ducker1"] = { ducker: { attack: 0.1015, decay: 1.35 } };
    const cmd = planToCommands(model, plan).find((c) => c.name === name && c.y === 0)!;
    const shell = installShell({ vd_package_request: () => ({ record: accepted }), ...quiet });
    await deviceWrite(cmd, cmd.vdValue);
    expect(
      shell.calls.filter(([method]) => method === "vd_package_request").map(([, args]) => [args.method, args.value]),
    ).toEqual([["setNumeric", String(raw)]]);
  });
  it.each([
    [0.25, "0"],
    [-0.25, "-50"],
  ])("sends GEQ midpoint %s after only its required reads", async (gain, raw) => {
    const model = getModel("URX44V");
    const plan = emptyPlan("URX44V");
    ensureFixedConnections(model, plan);
    plan.sampleRate = 48000;
    plan.nodeParams["bus.stereo"] = {
      eqType: EQ_TYPE_GEQ,
      geq: { link: 0, sides: [{ on: true, limit: 0, bands: [{ gain: gain as number }] }] },
    };
    const cmd = planToCommands(model, plan).find((c) => c.setting?.id === "bus.geq.gain" && c.node === "bus.stereo")!;
    const shell = installShell({
      vd_package_request: (args) => ({
        record:
          args.method === "getNumeric"
            ? { kind: "success", value: args.paramId === 497 ? "2" : "0", evidence: { state: "read" } }
            : accepted,
      }),
      ...quiet,
    });
    await deviceWrite(cmd, cmd.vdValue);
    expect(
      shell.calls
        .filter(([method]) => method === "vd_package_request")
        .map(([, args]) => [args.method, args.paramId, args.value]),
    ).toEqual([
      ["getNumeric", 497, null],
      ["getNumeric", 893, null],
      ["setNumeric", cmd.paramId, raw],
    ]);
  });
});

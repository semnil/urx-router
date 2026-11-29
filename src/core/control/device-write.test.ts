// @vitest-environment jsdom
// The one write funnel (`deviceWrite`): a command the control package owns goes through
// `writeSetting` over the shell's transport, worded and marked on failure as `vdSet` is; every
// other command goes out as `vd_set`. And the read beside it (`deviceRead`, `readAddressOf`):
// such a setting is read from the unit through `readSetting`.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as platform from "../platform";
import { readAddressOf } from "./client";
import { deviceRead } from "./device-read";
import { deviceWrite, writeErrorOf } from "./device-write";
import shared from "../package-records.fixture.json";
import { errorText, t } from "../../i18n";
import type { PackageSetting } from "./package-setting";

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
  it("words a write the shell held for Console Lock as the page's own hold", async () => {
    installShell({
      vd_package_request: () => {
        platform.holdDeviceWrites(true);
        return { record: recorded("a write held at admission") };
      },
      ...quiet,
    });
    const error = (await deviceWrite({ paramId: 1, x: 0, y: 1, setting: gain }, 1200).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toMatch(new RegExp(`^${platform.WRITES_HELD}:`));
    expect(platform.refusedBeforeSending(error)).toBe(true);
  });
});

const reading = (value: string) => ({ record: { kind: "success", value, evidence: { state: "read" } } });

describe("deviceRead", () => {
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

  it("fails a reading the package's codec refuses, worded as vdGet's bad response", async () => {
    installShell({ vd_package_request: () => reading("7100"), ...quiet });
    const error = (await deviceRead(gain, 1, 0, 1).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("broker-bad-response: 1:0:1");
  });

  // The record does not say what ended the link, so the words name both ends it could be.
  it("words a link lost at delivery as a dropped link", async () => {
    installShell({ vd_package_request: () => ({ record: recorded("a read lost at delivery") }), ...quiet });
    const error = (await deviceRead(gain, 1, 0, 1).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("device-lost");
    expect(errorText(error)).toBe(t().error.shell.deviceLost);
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

import { afterEach, describe, expect, it, vi } from "vitest";

// The lock read a live session makes goes through the control package (`deviceRead`), spied on here.
vi.mock("./device-read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./device-read")>()),
  deviceRead: vi.fn(),
}));

import type { Transport, TransportNotification } from "@urx/device-control/operations";
import { getModel } from "../../models";
import { defaultPlan } from "../../models/initial-state";
import {
  deviceWritesHeld,
  holdDeviceWrites,
  stoppedByNotificationsLost,
  vdSet,
  vdSetStr,
  WRITES_HELD,
} from "../platform";
import {
  CONSOLE_LOCK_ADDR,
  consoleLockAbort,
  consoleLockedOf,
  consoleLockUnreadAbort,
  readConsoleLock,
  sameDeviceWrites,
  stoppedByConsoleLock,
  watchConsoleLock,
  watchRun,
  type LockWatchIo,
} from "./console-lock";
import { deviceRead } from "./device-read";
import { packageFailureOf } from "./device-io.test-util";
import { PARAMS } from "./params";

afterEach(() => holdDeviceWrites(false));

const MODEL = "URX44V";

// A unit as far as the control package's guard can see it, through a transport: a value at 895, a notify stream a
// case drives, and a record of what was registered and read, and when it was let go. `during` runs inside the
// registration and inside each read, after it has logged and before it answers, and may throw to fail it.
function unit(locked: number | string, failRead = false) {
  let deliver: ((n: TransportNotification) => void) | null = null;
  let lost: (() => void) | null = null;
  const log: string[] = [];
  const hooks: { during: (phase: "registration" | "read") => void } = { during: () => {} };
  let tickets = 0;
  const transport: Transport = {
    createOperation: () => ({ cancel: () => {}, finish: () => {} }),
    newRequestTicket: () => `request-${++tickets}`,
    getNumeric: async (a) => {
      log.push(`get ${a.paramId}:${a.x}:${a.y}`);
      try {
        if (failRead) throw new Error("not-connected");
        hooks.during("read");
      } catch (error) {
        return packageFailureOf(error);
      }
      return { kind: "success", value: String(locked), evidence: { state: "read" } };
    },
    getText: async () => packageFailureOf(new Error("not-connected")),
    getName: async () => packageFailureOf(new Error("not-connected")),
    setNumeric: async () => packageFailureOf(new Error("not-connected")),
    setText: async () => packageFailureOf(new Error("not-connected")),
    prepareSubscription: (addresses, _operation, onNotify) => ({
      activate: async () => {
        log.push(`subscribe ${addresses.map((a) => `${a.paramId}:${a.x}:${a.y}`).join(",")}`);
        deliver = onNotify;
        hooks.during("registration");
      },
      release: async () => {
        log.push("unsubscribe");
        deliver = null;
      },
    }),
    adoptResult: async () => {},
    failDelivery: async () => {},
    terminate: async () => {},
  };
  const io: LockWatchIo = {
    lost: (listener) => {
      log.push("listen for a loss");
      lost = listener;
      return () => {
        log.push("stop listening for a loss");
        lost = null;
      };
    },
    transport: () => transport,
  };
  const notify = (value: number | string, addr = CONSOLE_LOCK_ADDR): void =>
    deliver?.({
      kind: "numeric",
      address: { paramId: addr[0], x: String(addr[1]), y: String(addr[2]) },
      value: String(value),
    });
  /** The connection's notifications are lost. */
  const lose = (): void => lost?.();
  return { io, log, notify, lose, hooks };
}

describe("the unit's Console Lock", () => {
  it("is 895, which only ever reads, read through the control package, which reads 1 / 0 and nothing else", async () => {
    expect(CONSOLE_LOCK_ADDR).toEqual([895, 0, 0]);
    expect(PARAMS.CONSOLE_LOCK).toMatchObject({ id: 895, planExternal: true, sceneExternal: true });
    vi.mocked(deviceRead).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await readConsoleLock(MODEL)).toBe(true);
    expect(vi.mocked(deviceRead)).toHaveBeenCalledWith(
      { model: MODEL, id: "device.console-lock", target: {} },
      895,
      0,
      0,
    );
    expect(await readConsoleLock(MODEL)).toBe(false);
    expect(consoleLockedOf(MODEL, 1)).toBe(true);
    expect(consoleLockedOf(MODEL, 0)).toBe(false);
    for (const raw of [2, -1, 255]) expect(consoleLockedOf(MODEL, raw), `${raw}`).toBeUndefined();
  });

  it("holds every write in front of the link while the app knows the unit is locked", async () => {
    holdDeviceWrites(true);
    expect(deviceWritesHeld()).toBe(true);
    await expect(vdSet(1, 0, 0, 0)).rejects.toThrow(new RegExp(`^${WRITES_HELD}:`));
    await expect(vdSetStr(1, 0, 0, "x")).rejects.toThrow(new RegExp(`^${WRITES_HELD}:`));
    holdDeviceWrites(false);
    // Let through: the write goes on to the shell, which in a test has none to answer it.
    await expect((async () => vdSet(1, 0, 0, 0))()).rejects.not.toThrow(new RegExp(`^${WRITES_HELD}:`));
  });

  it("tells a stop the lock made from a cancel and from any other failure", () => {
    expect(stoppedByConsoleLock(consoleLockAbort())).toBe(true);
    expect(consoleLockAbort().name, "stops where a cancel stops").toBe("AbortError");
    expect(stoppedByConsoleLock(consoleLockUnreadAbort()), "a lock value read as neither").toBe(true);
    expect(consoleLockUnreadAbort().name).toBe("AbortError");
    expect(stoppedByConsoleLock(new Error(`${WRITES_HELD}: held`))).toBe(true);
    expect(stoppedByConsoleLock(new Error("broker-rejected: 400"))).toBe(false);
    expect(stoppedByConsoleLock(new DOMException("canceled", "AbortError"))).toBe(false);
    const locked = new AbortController();
    locked.abort(consoleLockAbort());
    expect(stoppedByConsoleLock(locked.signal)).toBe(true);
    const canceled = new AbortController();
    canceled.abort();
    expect(stoppedByConsoleLock(canceled.signal)).toBe(false);
    expect(stoppedByConsoleLock(new AbortController().signal)).toBe(false);
  });
});

describe("watchConsoleLock", () => {
  it("registers for the notify before it reads, so a lock between the two is not missed", async () => {
    const u = unit(0);
    const watch = await watchConsoleLock(MODEL, () => {}, u.io);
    expect(u.log).toEqual(["subscribe 895:0:0", "get 895:0:0"]);
    expect(watch.lockedAtStart).toBe(false);
    expect(deviceWritesHeld()).toBe(false);
    watch.stop();
    expect(u.log.at(-1)).toBe("unsubscribe");
  });

  it("says a unit locked at the start is locked, and holds writes until it is let go", async () => {
    const u = unit(1);
    const onLock = vi.fn();
    const watch = await watchConsoleLock(MODEL, onLock, u.io);
    expect(watch.lockedAtStart).toBe(true);
    expect(watch.tripped()).toBe(true);
    expect(deviceWritesHeld()).toBe(true);
    expect(onLock, "the caller refuses on lockedAtStart; there is no run to stop").not.toHaveBeenCalled();
    watch.stop();
    expect(deviceWritesHeld()).toBe(false);
  });

  // The guard's one fresh read is strict: a value that says neither locked nor unlocked is no answer, and a write
  // that cannot tell whether the unit is locked does not start.
  it.each([2, -1])("does not start on a lock value it reads as neither locked nor unlocked (%s)", async (raw) => {
    const u = unit(raw);
    await expect(watchConsoleLock(MODEL, () => {}, u.io)).rejects.toThrow("broker-bad-response: 895:0:0");
    expect(u.log).toEqual(["subscribe 895:0:0", "get 895:0:0", "unsubscribe"]);
    expect(deviceWritesHeld()).toBe(false);
  });

  it("stops the run once on a lock announced while it goes, and ignores the unlock after it", async () => {
    const u = unit(0);
    const onLock = vi.fn();
    const watch = await watchConsoleLock(MODEL, onLock, u.io);
    u.notify(0);
    u.notify(1, [896, 0, 0]);
    expect(onLock, "an unlocked value, and another address, stop nothing").not.toHaveBeenCalled();
    u.notify(1);
    u.notify(1);
    expect(onLock).toHaveBeenCalledTimes(1);
    expect(String(onLock.mock.calls[0]?.[0])).toBe(String(consoleLockAbort()));
    expect(deviceWritesHeld()).toBe(true);
    u.notify(0);
    expect(watch.tripped(), "a run stopped by the lock stays stopped").toBe(true);
    expect(deviceWritesHeld()).toBe(true);
    watch.stop();
    expect(deviceWritesHeld()).toBe(false);
    u.notify(1);
    expect(onLock).toHaveBeenCalledTimes(1);
  });

  // The guard latches its stop on any announced value but unlocked: one it reads as neither stops the run as a lock
  // does, since the app cannot tell whether the unit is locked.
  it.each([2, "x"])("stops the run once on a lock value announced as neither locked nor unlocked (%s)", async (raw) => {
    const u = unit(0);
    const onLock = vi.fn();
    const watch = await watchConsoleLock(MODEL, onLock, u.io);
    u.notify(raw);
    u.notify(1);
    expect(onLock).toHaveBeenCalledTimes(1);
    const reason = onLock.mock.calls[0]?.[0] as Error;
    expect(String(reason)).toBe(String(consoleLockUnreadAbort()));
    expect(stoppedByConsoleLock(reason)).toBe(true);
    expect(deviceWritesHeld()).toBe(true);
    u.notify(0);
    expect(watch.tripped(), "the guard's stop never clears").toBe(true);
    watch.stop();
    expect(deviceWritesHeld()).toBe(false);
  });

  // The registration's verdict comes after a notify it already let through: the guard that heard it is released
  // with the failed registration, before the watch has a guard to ask, so the start rejects with the registration's
  // failure, holds nothing, and hears nothing after it.
  it("leaves writes let through when the registration fails after a lock was announced", async () => {
    const u = unit(0);
    u.hooks.during = (phase) => {
      if (phase !== "registration") return;
      u.notify(1);
      throw new Error("broker-rejected: 895:0:0 response_code 400");
    };
    const onLock = vi.fn();
    const err = await watchConsoleLock(MODEL, onLock, u.io).catch((e: unknown) => e);
    expect(String(err)).toContain("broker-rejected: 895:0:0");
    expect(deviceWritesHeld()).toBe(false);
    u.notify(1);
    expect(deviceWritesHeld(), "a notify after the failed start holds nothing").toBe(false);
    expect(onLock).not.toHaveBeenCalled();
  });

  it("leaves nothing registered or held when the read fails", async () => {
    const u = unit(0, true);
    await expect(watchConsoleLock(MODEL, () => {}, u.io)).rejects.toThrow("not-connected");
    expect(u.log).toEqual(["subscribe 895:0:0", "get 895:0:0", "unsubscribe"]);
    expect(deviceWritesHeld()).toBe(false);
  });
});

describe("watchConsoleLock and a loss of the notifications", () => {
  it("stops the run once when the connection's notifications are lost, and listens no more once let go", async () => {
    const u = unit(0);
    const onLost = vi.fn();
    const watch = await watchConsoleLock(MODEL, vi.fn(), u.io, onLost);
    u.lose();
    u.lose();
    expect(onLost).toHaveBeenCalledOnce();
    watch.stop();
    expect(u.log).toContain("stop listening for a loss");
  });

  it("stops listening for a loss when the registration fails, and reads nothing", async () => {
    const u = unit(0);
    u.hooks.during = (phase) => {
      if (phase === "registration") throw new Error("refused");
    };
    await expect(watchConsoleLock(MODEL, vi.fn(), u.io, vi.fn())).rejects.toThrow("refused");
    expect(u.log).toEqual(["listen for a loss", "subscribe 895:0:0", "unsubscribe", "stop listening for a loss"]);
  });
  // The registration took, and the unit refused the lock's read: that read's refusal, with the unit's code, as a read
  // through the package is worded; nothing is held, and the registration is let go.
  it.each([
    ["watchConsoleLock", (io: LockWatchIo) => watchConsoleLock(MODEL, vi.fn(), io, vi.fn())],
    ["watchRun", (io: LockWatchIo) => watchRun(MODEL, undefined, io)],
  ] as const)("words the unit refusing the lock's read as a refused read (%s)", async (_, start) => {
    const u = unit(0);
    u.hooks.during = (phase) => {
      if (phase === "read") throw new Error("broker-rejected: 895:0:0 response_code 404");
    };
    await expect(start(u.io)).rejects.toThrow(/^broker-rejected-read: 895:0:0 response_code 404$/);
    expect(u.log).toContain("unsubscribe");
    expect(deviceWritesHeld()).toBe(false);
  });
});

describe("watchRun", () => {
  it("aborts the run's signal with the lock, and with the caller's cancel", async () => {
    const locked = unit(0);
    const run = await watchRun(MODEL, undefined, locked.io);
    expect(run.signal.aborted).toBe(false);
    locked.notify(1);
    expect(stoppedByConsoleLock(run.signal)).toBe(true);
    run.stop();

    const lost = unit(0);
    const stopped = await watchRun(MODEL, undefined, lost.io);
    lost.lose();
    expect(stoppedByNotificationsLost(stopped.signal), "and with the loss of the notifications").toBe(true);
    expect(stoppedByConsoleLock(stopped.signal)).toBe(false);
    stopped.stop();

    const outer = new AbortController();
    const canceled = await watchRun(MODEL, outer.signal, unit(0).io);
    outer.abort();
    expect(canceled.signal.aborted).toBe(true);
    expect(stoppedByConsoleLock(canceled.signal)).toBe(false);
    canceled.stop();
  });

  it("rejects when the watch cannot be registered, and lets the caller's cancel go", async () => {
    const outer = new AbortController();
    const removed = vi.spyOn(outer.signal, "removeEventListener");
    const u = unit(0);
    u.hooks.during = (phase) => {
      if (phase === "registration") throw new Error("subscribe rejected");
    };
    await expect(watchRun(MODEL, outer.signal, u.io)).rejects.toThrow("subscribe rejected");
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("starts aborted for a caller that already canceled", async () => {
    const outer = new AbortController();
    outer.abort();
    const run = await watchRun(MODEL, outer.signal, unit(0).io);
    expect(run.signal.aborted).toBe(true);
    run.stop();
  });
});

// A stop the watch tells its caller of while it starts decides how the run ends, whatever the calls
// in flight then come back with: the registration or the read failing after it, or the read saying
// the unit is locked or unlocked, does not take its place. Without a stop, the failure or the read's
// value is what the start comes to (the cases above). A lock announced inside a registration that then
// fails is the one exception: the guard that heard it goes with the registration (the case above).
describe("a stop the watch told of while it started", () => {
  const CASES = (["registration", "read"] as const)
    .flatMap((phase) =>
      (["lock", "loss"] as const).flatMap((stop) =>
        (["fails", "says locked", "says unlocked"] as const).map((then) => [phase, stop, then] as const),
      ),
    )
    .filter(([phase, stop, then]) => !(phase === "registration" && stop === "lock" && then === "fails"));
  // A unit whose registration or read announces the stop, and then fails or answers.
  const startingAfter = (
    phase: "registration" | "read",
    stop: "lock" | "loss",
    then: "fails" | "says locked" | "says unlocked",
  ) => {
    const u = unit(then === "says locked" ? 1 : 0);
    u.hooks.during = (at) => {
      if (at !== phase) return;
      if (stop === "lock") u.notify(1);
      else u.lose();
      if (then === "fails") throw new Error("connection-reset");
    };
    return u;
  };
  const stoppedBy = (stop: "lock" | "loss", cause: unknown): boolean =>
    stop === "lock" ? stoppedByConsoleLock(cause) : stoppedByNotificationsLost(cause);

  it.each(CASES)(
    "watchConsoleLock rejects with the stop on a %s after a %s that then %s",
    async (phase, stop, then) => {
      const u = startingAfter(phase, stop, then);
      const err = await watchConsoleLock(MODEL, vi.fn(), u.io, vi.fn()).catch((e: unknown) => e);
      expect(stoppedBy(stop, err), String(err)).toBe(true);
      expect(String(err)).not.toContain("connection-reset");
      expect(deviceWritesHeld(), "nothing is left held").toBe(false);
      expect(u.log).toContain("stop listening for a loss");
      expect(u.log, "the registration is let go").toContain("unsubscribe");
    },
  );

  it.each(CASES)("watchRun hands the run back stopped on a %s after a %s that then %s", async (phase, stop, then) => {
    const outer = new AbortController();
    const removed = vi.spyOn(outer.signal, "removeEventListener");
    const run = await watchRun(MODEL, outer.signal, startingAfter(phase, stop, then).io);
    expect(stoppedBy(stop, run.signal)).toBe(true);
    expect(run.lockedAtStart, "a stop is not a lock at the start").toBe(false);
    expect(removed, "the caller's cancel is let go").toHaveBeenCalledWith("abort", expect.any(Function));
    run.stop();
    expect(deviceWritesHeld()).toBe(false);
  });
});

describe("sameDeviceWrites", () => {
  const model = getModel("URX44V");

  it("is true for an edit that writes nothing to the unit, and false for one that does", () => {
    const before = defaultPlan("URX44V");
    const moved = structuredClone(before);
    moved.positions["ch1"] = { x: 999, y: 999 };
    moved.notes["ch1"] = "a note";
    expect(sameDeviceWrites(model, before, moved, "all")).toBe(true);

    const renamed = structuredClone(before);
    renamed.nodeNames["ch1"] = "Vox";
    expect(sameDeviceWrites(model, before, renamed, "all"), "a name is written to the unit").toBe(false);

    const rate = structuredClone(before);
    rate.sampleRate = before.sampleRate === 48000 ? 44100 : 48000;
    expect(sameDeviceWrites(model, before, rate, "all")).toBe(false);
    expect(sameDeviceWrites(model, before, rate, "scene"), "the Scene only scope writes no rate").toBe(true);
  });
});

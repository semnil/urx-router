import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// DeviceFollow registers for device-side param notifies through
// platform.vdParamsSubscribe and classifies each via the live address index
// (lookup): a direct param applies straight into the plan, a scoped one re-reads
// its owner node after the burst settles, and an unknown / over-concentrated
// burst escalates to a full read. Mock the transport so a test can capture the
// notify callback and drive notifies directly.
const h = vi.hoisted(() => ({
  // The payload the bridge actually delivers, `valueStr` included — see ParamUpdate in
  // core/platform.ts. Hand-rolling it without the string field meant the one place the
  // name-notify contract is pinned was the one place the compiler could not check it.
  onUpdate: null as null | ((p: { paramId: number; x: number; y: number; value: number; valueStr?: string }) => void),
  addrs: null as null | Array<[number, number, number]>,
  unsub: vi.fn(),
  subscribeCalls: 0,
  failNext: false,
}));

// Every write and package read lands on the mocked platform (device-io.test-util.ts).
vi.mock("./device-write", async (importOriginal) =>
  (await import("./device-io.test-util")).writeThroughVdSet(await importOriginal()),
);
vi.mock("./device-read", async (importOriginal) =>
  (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
);
vi.mock("../platform", () => ({
  // Awaited by DeviceFollow, so a failed registration stops the session rather
  // than leaving it blind to device-side edits.
  vdParamsSubscribe: vi.fn(async (addrs: Array<[number, number, number]>, onUpdate: typeof h.onUpdate) => {
    h.addrs = addrs;
    h.onUpdate = onUpdate;
    h.subscribeCalls++;
    if (h.failNext) {
      h.failNext = false;
      throw new Error("subscribe rejected");
    }
    return h.unsub;
  }),
}));

import { DeviceFollow, type DeviceFollowHooks } from "./follow";
import { SETTLE_TIMEOUT_MS, writeSettle } from "./settle";
import { addrKey } from "./translate";
import type { FollowAddr } from "./live";

const ADDR: [number, number, number] = [139, 0, 0];
// A scoped owner for ADDR by default, so the reconcile-path tests exercise the
// node-scoped read; direct/escalation tests override lookup.
const SCOPED: FollowAddr = { name: "CH_FADER", node: "ch1", direct: false };

// Every session a case starts, ended after it: `writeSettle` is module state, and a sink a
// case leaves armed is one the next case's settle reports are delivered to.
const made: DeviceFollow[] = [];

function followFor(overrides: Partial<DeviceFollowHooks> = {}): DeviceFollow {
  const follow = new DeviceFollow({
    addrs: () => [ADDR],
    isEcho: () => false,
    lookup: () => SCOPED,
    applyDirect: () => true,
    noteDirect: () => {},
    flushDirect: () => {},
    reconcileNodes: async () => {},
    reconcileAll: async () => {},
    onFollow: () => {},
    onError: () => {},
    ...overrides,
  });
  made.push(follow);
  return follow;
}

function notify(value: number): void {
  h.onUpdate?.({ paramId: ADDR[0], x: ADDR[1], y: ADDR[2], value });
}

function notifyAddr(paramId: number, value: number): void {
  h.onUpdate?.({ paramId, x: 0, y: 0, value });
}

// A name notify, as the bridge delivers one: the text in `valueStr`, the numeric
// `value` a placeholder 0 (src-tauri/src/vd.rs decodes whichever the frame carries).
function notifyName(paramId: number, valueStr: string): void {
  h.onUpdate?.({ paramId, x: 0, y: 0, value: 0, valueStr });
}

beforeEach(() => {
  h.onUpdate = null;
  h.addrs = null;
  h.unsub.mockReset();
  h.subscribeCalls = 0;
  h.failNext = false;
  vi.useFakeTimers();
});

afterEach(() => {
  for (const follow of made.splice(0)) follow.end();
  vi.useRealTimers();
});

describe("DeviceFollow", () => {
  it("registers the follow address set on begin", async () => {
    const follow = followFor();
    await follow.begin();
    expect(h.subscribeCalls).toBe(1);
    expect(h.addrs).toEqual([ADDR]);
  });

  // Without the notify stream the app cannot see device-side edits, and the next
  // converge writes the plan back over them — so a failed registration has to
  // reach the caller instead of leaving a session that looks started.
  it("rejects from begin when the registration fails", async () => {
    h.failNext = true;
    const follow = followFor();
    await expect(follow.begin()).rejects.toThrow("subscribe rejected");
  });

  // A reconcile taken inside a converge reads a unit the app is part-way through
  // rewriting, and its reads interleave with the converge's own on the one link
  // (invariant 4 in the race harness). What the deferral must NOT do is spend the window:
  // the nodes the burst named are still owed a read.
  it("holds a scoped reconcile while a converge is running, then takes it", async () => {
    const reconcileNodes = vi.fn(async () => {});
    let converging = true;
    const follow = followFor({ reconcileNodes, deferReconcile: () => converging });
    await follow.begin();
    notify(1);
    // Past the settle window, so the pass this burst armed has already been refused once
    // and re-armed. Kept short of the idle threshold: past it the deferred pass is the
    // full sweep, which is the case below.
    await vi.advanceTimersByTimeAsync(400);
    expect(reconcileNodes, "held while the converge runs").not.toHaveBeenCalled();

    converging = false;
    await vi.advanceTimersByTimeAsync(400);
    expect(reconcileNodes, "the window was kept, not spent").toHaveBeenCalledTimes(1);
    expect(reconcileNodes).toHaveBeenCalledWith(new Set(["ch1"]));
  });

  // The idle safety net is the FULL pass, and the retry runs on the settle timer — which
  // on its own would take the window as a scoped one and read a fraction of the device.
  it("keeps a deferred idle reconcile a full one", async () => {
    const reconcileAll = vi.fn(async () => {});
    const reconcileNodes = vi.fn(async () => {});
    let converging = true;
    const follow = followFor({ reconcileAll, reconcileNodes, deferReconcile: () => converging });
    await follow.begin();
    notify(1);
    // Past the idle threshold, so the deferred pass is the idle one.
    await vi.advanceTimersByTimeAsync(1200);
    expect(reconcileAll).not.toHaveBeenCalled();

    converging = false;
    await vi.advanceTimersByTimeAsync(400);
    expect(reconcileAll, "still the full sweep").toHaveBeenCalledTimes(1);
    expect(reconcileNodes, "and not downgraded to the scoped one").not.toHaveBeenCalled();
  });

  // …and it belongs to the session that deferred it. The converge held an idle sweep, the
  // link went down before the retry could run, and the flag stayed set: the NEXT session's
  // first single-control notify then read the whole device instead of that one node — a
  // reconnect answering a knob with hundreds of round trips.
  it("does not carry a deferred full sweep into the next session", async () => {
    const reconcileAll = vi.fn(async () => {});
    const reconcileNodes = vi.fn(async () => {});
    let converging = true;
    const follow = followFor({ reconcileAll, reconcileNodes, deferReconcile: () => converging });
    await follow.begin();
    notify(1);
    // Past the idle threshold, so what is deferred is the full sweep.
    await vi.advanceTimersByTimeAsync(1200);
    expect(reconcileAll, "the premise: the sweep was deferred rather than run").not.toHaveBeenCalled();

    follow.end();
    converging = false;
    await follow.begin();
    notify(2);
    await vi.advanceTimersByTimeAsync(400);

    expect(reconcileNodes, "the new session's own scoped pass").toHaveBeenCalledTimes(1);
    expect(reconcileNodes).toHaveBeenCalledWith(new Set(["ch1"]));
    expect(reconcileAll, "and not the previous session's sweep").not.toHaveBeenCalled();
  });

  it("re-reads the owner node once after a scoped burst settles", async () => {
    const reconcileNodes = vi.fn(async () => {});
    const follow = followFor({ reconcileNodes });
    await follow.begin();
    // A knob sweep: several non-echo notifies inside the debounce window.
    for (let i = 1; i <= 6; i++) {
      notify(-i * 100);
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(reconcileNodes).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).toHaveBeenCalledTimes(1);
    expect(reconcileNodes).toHaveBeenCalledWith(new Set(["ch1"]));
  });

  it("applies a direct change straight to the plan with no read-back", async () => {
    const applyDirect = vi.fn(() => true);
    const noteDirect = vi.fn();
    const flushDirect = vi.fn();
    const reconcileNodes = vi.fn(async () => {});
    const reconcileAll = vi.fn(async () => {});
    const follow = followFor({
      lookup: () => ({ name: "CH_FADER", node: "ch1", direct: true }),
      applyDirect,
      noteDirect,
      flushDirect,
      reconcileNodes,
      reconcileAll,
    });
    await follow.begin();
    notify(-600);
    // Applied synchronously; the host coalesces the render via flushDirect.
    expect(applyDirect).toHaveBeenCalledWith("ch1", "CH_FADER", -600, ADDR[2]);
    // The snapshot is patched with the notify's address + value (no full re-translate).
    expect(noteDirect).toHaveBeenCalledWith(ADDR[0], ADDR[1], ADDR[2], -600);
    expect(flushDirect).toHaveBeenCalled();
    // Settle window passes without any read-back (direct-only window).
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).not.toHaveBeenCalled();
    expect(reconcileAll).not.toHaveBeenCalled();
  });

  // The instance names which of an owner's addresses moved: a MIC/LINE node owns two jacks.
  it("hands the direct apply the instance the notify came from", async () => {
    const applyDirect = vi.fn(() => true);
    const follow = followFor({
      addrs: () => [[1, 0, 3]],
      lookup: () => ({ name: "HA_GAIN", node: "in.micline_3_4", direct: true }),
      applyDirect,
    });
    await follow.begin();
    h.onUpdate?.({ paramId: 1, x: 0, y: 3, value: 2000 });
    expect(applyDirect).toHaveBeenCalledWith("in.micline_3_4", "HA_GAIN", 2000, 3);
  });

  it("routes a value one of our unannounced writes replaces to a scoped read, held until the write is announced", async () => {
    const applyDirect = vi.fn(() => true);
    const noteDirect = vi.fn();
    const reconcileNodes = vi.fn(async () => {});
    let unannounced = true;
    const follow = followFor({
      lookup: () => ({ name: "CH_FADER", node: "ch1", direct: true }),
      isSuperseded: () => unannounced,
      applyDirect,
      noteDirect,
      reconcileNodes,
    });
    await follow.begin();
    notify(-600);
    expect(applyDirect).not.toHaveBeenCalled();
    expect(noteDirect).not.toHaveBeenCalled();
    // The settle passes while the write still has no announcement: the node is not read yet.
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).not.toHaveBeenCalled();
    unannounced = false;
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).toHaveBeenCalledWith(new Set(["ch1"]));
  });

  it("holds a rename one of our unannounced renames replaces out of the plan, and re-reads its node", async () => {
    const applyName = vi.fn(() => "ch1");
    const reconcileNodes = vi.fn(async () => {});
    const reconcileAll = vi.fn(async () => {});
    let unannounced = true;
    const follow = followFor({
      isSuperseded: (p) => p.valueStr !== undefined && unannounced,
      nameOwner: (paramId) => (paramId === 18 ? "ch1" : undefined),
      applyName,
      reconcileNodes,
      reconcileAll,
    });
    await follow.begin();
    notifyName(18, "Panel");
    expect(applyName).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).not.toHaveBeenCalled();
    unannounced = false;
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).toHaveBeenCalledWith(new Set(["ch1"]));
    expect(reconcileAll).not.toHaveBeenCalled();
    // A rename nothing of ours replaces is still placed at once.
    notifyName(18, "Later");
    expect(applyName).toHaveBeenCalledWith(18, 0, 0, "Later");
  });

  it("still applies a direct change the host does not report as replaced", async () => {
    const applyDirect = vi.fn(() => true);
    const follow = followFor({
      lookup: () => ({ name: "CH_FADER", node: "ch1", direct: true }),
      isSuperseded: () => false,
      applyDirect,
    });
    await follow.begin();
    notify(-600);
    expect(applyDirect).toHaveBeenCalledWith("ch1", "CH_FADER", -600, ADDR[2]);
  });

  it("does not patch the snapshot when a direct apply reports unplaceable", async () => {
    const noteDirect = vi.fn();
    const follow = followFor({
      lookup: () => ({ name: "CH_FADER", node: "ch1", direct: true }),
      applyDirect: () => false,
      noteDirect,
    });
    await follow.begin();
    notify(-600);
    // Falls back to a scoped read, so the snapshot must not be pre-patched.
    expect(noteDirect).not.toHaveBeenCalled();
  });

  it("falls back to a scoped read when a direct apply reports it is unplaceable", async () => {
    const reconcileNodes = vi.fn(async () => {});
    const follow = followFor({
      lookup: () => ({ name: "CH_FADER", node: "ch1", direct: true }),
      applyDirect: () => false,
      reconcileNodes,
    });
    await follow.begin();
    notify(-600);
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).toHaveBeenCalledWith(new Set(["ch1"]));
  });

  it("ignores echoes of our own writes (no apply, no read-back)", async () => {
    const applyDirect = vi.fn();
    const reconcileNodes = vi.fn(async () => {});
    const follow = followFor({ isEcho: () => true, applyDirect, reconcileNodes });
    await follow.begin();
    notify(-600);
    await vi.advanceTimersByTimeAsync(500);
    expect(applyDirect).not.toHaveBeenCalled();
    expect(reconcileNodes).not.toHaveBeenCalled();
  });

  it("escalates an unknown address to a full read", async () => {
    const reconcileAll = vi.fn(async () => {});
    const reconcileNodes = vi.fn(async () => {});
    const follow = followFor({ lookup: () => undefined, reconcileAll, reconcileNodes });
    await follow.begin();
    notify(-600);
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileAll).toHaveBeenCalledTimes(1);
    expect(reconcileNodes).not.toHaveBeenCalled();
  });

  it("escalates the bulk-change sentinel (scene recall) to a full read", async () => {
    // A scene recall emits a single address-less namespace notify, which vd.rs
    // forwards as the 0:-1:-1 sentinel (negative coordinates cannot exist in the
    // catalog, so the live index never resolves them).
    const reconcileAll = vi.fn(async () => {});
    const reconcileNodes = vi.fn(async () => {});
    const follow = followFor({
      lookup: (_id, x) => (x < 0 ? undefined : SCOPED),
      reconcileAll,
      reconcileNodes,
    });
    await follow.begin();
    h.onUpdate!({ paramId: 0, x: -1, y: -1, value: 0 });
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileAll).toHaveBeenCalledTimes(1);
    expect(reconcileNodes).not.toHaveBeenCalled();
  });

  it("escalates to a full read when more than three controls change at once", async () => {
    const reconcileAll = vi.fn(async () => {});
    const reconcileNodes = vi.fn(async () => {});
    const follow = followFor({
      lookup: (paramId) => ({ name: "CH_FADER", node: `n${paramId}`, direct: false }),
      reconcileAll,
      reconcileNodes,
    });
    await follow.begin();
    for (const id of [10, 11, 12, 13]) notifyAddr(id, -100);
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileAll).toHaveBeenCalledTimes(1);
    expect(reconcileNodes).not.toHaveBeenCalled();
  });

  it("runs a full read as an idle safety net after the device goes quiet", async () => {
    const reconcileNodes = vi.fn(async () => {});
    const reconcileAll = vi.fn(async () => {});
    const follow = followFor({ reconcileNodes, reconcileAll });
    await follow.begin();
    notify(-600);
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).toHaveBeenCalledTimes(1);
    expect(reconcileAll).not.toHaveBeenCalled();
    // 900 ms total since the notify → the idle full reconcile fires once.
    await vi.advanceTimersByTimeAsync(600);
    expect(reconcileAll).toHaveBeenCalledTimes(1);
  });

  // A rename made on the unit: applied straight into the plan, one repaint, and the
  // idle net armed like any other followed change.
  it("follows a rename directly and arms the idle net for it", async () => {
    const applyName = vi.fn(() => "ch1");
    const flushDirect = vi.fn();
    const reconcileAll = vi.fn(async () => {});
    const reconcileNodes = vi.fn(async () => {});
    const follow = followFor({ applyName, flushDirect, reconcileAll, reconcileNodes });
    await follow.begin();
    notifyName(18, "FromTheLCD");
    expect(applyName).toHaveBeenCalledWith(18, 0, 0, "FromTheLCD");
    expect(flushDirect).toHaveBeenCalledTimes(1);
    // No scoped read — a name has no catalog entry to re-read — but the net still runs.
    await vi.advanceTimersByTimeAsync(900);
    expect(reconcileNodes).not.toHaveBeenCalled();
    expect(reconcileAll).toHaveBeenCalledTimes(1);
  });

  // The app's own rename echoed back, stopped by the SAME gate a numeric echo is. The
  // unit announces one for every name write it takes, so this is
  // not an edge case: it is what EVERY rename made in the app produces, four times over
  // for one typed name. Letting it past the gate armed the idle net each time, and that
  // net is a full reconcile whose reflect calls planHistory.reset() — so a rename during
  // Live sync swept the whole device 900 ms later and erased its own undo entry.
  //
  // `applyName` must not even be consulted: the echo test is one hook for both paths
  // (the host dispatches it on valueStr), and a second gate inside the apply is what
  // this pins against.
  it("does not repaint or arm the net for the app's own rename coming back", async () => {
    const applyName = vi.fn(() => "ch1");
    const flushDirect = vi.fn();
    const reconcileAll = vi.fn(async () => {});
    const reconcileNodes = vi.fn(async () => {});
    const onFollow = vi.fn();
    const follow = followFor({ isEcho: () => true, applyName, flushDirect, reconcileAll, reconcileNodes, onFollow });
    await follow.begin();
    notifyName(18, "TypedInTheApp");
    expect(applyName).not.toHaveBeenCalled();
    expect(flushDirect).not.toHaveBeenCalled();
    expect(onFollow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(reconcileAll).not.toHaveBeenCalled();
    expect(reconcileNodes).not.toHaveBeenCalled();
  });

  // A string notify on an address no name owns is a shape no URX sends; it must not be
  // swallowed by the name branch but fall through to the unknown-address escalation.
  it("escalates a string notify on an address that is not a name", async () => {
    const applyName = vi.fn(() => undefined);
    const reconcileAll = vi.fn(async () => {});
    const follow = followFor({ applyName, lookup: () => undefined, reconcileAll });
    await follow.begin();
    notifyName(777, "not-a-name");
    // The hook ran and declined — without this the case would also pass with no hook
    // installed at all, which is a different code path.
    expect(applyName).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileAll).toHaveBeenCalledTimes(1);
  });

  it("replays a scoped notification that settles during an in-flight read without escalating it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const reconcileNodes = vi.fn(async () => {}).mockImplementationOnce(() => held);
    const reconcileAll = vi.fn(async () => {});
    const follow = followFor({ reconcileNodes, reconcileAll });
    await follow.begin();
    notify(-600);
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).toHaveBeenCalledTimes(1);
    try {
      notify(-500);
      await vi.advanceTimersByTimeAsync(300);
      expect(reconcileNodes).toHaveBeenCalledTimes(1);
      expect(reconcileAll).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcileNodes).toHaveBeenCalledTimes(2);
    expect(reconcileNodes.mock.calls[1]).toEqual([new Set(["ch1"])]);
    expect(reconcileAll).not.toHaveBeenCalled();
  });

  it("keeps the idle full reconcile when it fires during an in-flight scoped read", async () => {
    // A scoped node readback is dozens of sequential round-trips, so the idle
    // timer routinely fires while it is still in flight. Hold the scoped read
    // open with a manually resolved promise to reproduce that overlap.
    let release: () => void = () => {};
    const reconcileNodes = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const reconcileAll = vi.fn(async () => {});
    const follow = followFor({ reconcileNodes, reconcileAll });
    await follow.begin();
    notify(-600);
    // The settle fires and starts the scoped read, which stays in flight.
    await vi.advanceTimersByTimeAsync(300);
    expect(reconcileNodes).toHaveBeenCalledTimes(1);
    // The idle timer fires at 900 ms while still reconciling: deferred, not run.
    await vi.advanceTimersByTimeAsync(600);
    expect(reconcileAll).not.toHaveBeenCalled();
    // The scoped read completes → the replay must run the promised full read.
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcileAll).toHaveBeenCalledTimes(1);
  });

  it("does not re-register after a reconcile that left the address set unchanged", async () => {
    const follow = followFor();
    await follow.begin();
    expect(h.subscribeCalls).toBe(1);
    notify(-600);
    await vi.advanceTimersByTimeAsync(300);
    // The set is identical, so the post-reconcile subscribe is a no-op — no
    // re-posting of every address to the broker.
    expect(h.subscribeCalls).toBe(1);
  });

  it("re-registers only when the follow address set changed", async () => {
    let addrs: Array<[number, number, number]> = [ADDR];
    const follow = followFor({
      addrs: () => addrs,
      reconcileNodes: async () => {
        addrs = [ADDR, [140, 0, 0]];
      },
    });
    await follow.begin();
    expect(h.subscribeCalls).toBe(1);
    notify(-600);
    await vi.advanceTimersByTimeAsync(300);
    // The reconcile grew the set, so the post-reconcile subscribe re-registers.
    expect(h.subscribeCalls).toBe(2);
    expect(h.addrs).toEqual([ADDR, [140, 0, 0]]);
    // A replacement, not an unsubscribe and a subscribe: the shell switches to the new set
    // before it lets the old one go, and unsubscribing first would leave the unit unheard
    // from until the new registrations were in.
    expect(h.unsub).not.toHaveBeenCalled();
  });

  // `refresh()` is what a flush calls at its end when its capture moved the address set
  // (live.ts), fire-and-forget: `void follow?.refresh()`. Three things separate it from
  // `begin()`, and none of the cases above can see any of them.
  it("refreshes an ended session into nothing, rather than restarting it", async () => {
    const follow = followFor();
    await follow.begin();
    const before = h.subscribeCalls;
    follow.end();
    await follow.refresh();
    // `begin()` sets `active` back to true, so a refresh spelled that way registers a
    // stream for a session that is over — and the flush that asks cannot know it ended.
    expect(h.subscribeCalls).toBe(before);
    expect(follow.isActive()).toBe(false);
  });

  it("waits for a registration already on the wire instead of starting a second", async () => {
    // The identity check reads `this.unsub`, which is nulled before the await — so a
    // refresh entering while begin()'s registration is in flight cannot short-circuit,
    // and an unserialized one issues a second registration for the SAME set. Both then
    // install: the later handle and settle source overwrite the earlier without
    // releasing it, and the earlier is unreachable for the life of the page.
    let release!: (v: () => void) => void;
    const stalled = new Promise<() => void>((r) => (release = r));
    const firstUnsub = vi.fn();
    const mod = await import("../platform");
    const real = vi.mocked(mod.vdParamsSubscribe).getMockImplementation()!;
    vi.mocked(mod.vdParamsSubscribe).mockImplementationOnce(async (addrs, onUpdate) => {
      void real(addrs, onUpdate);
      return stalled;
    });

    const follow = followFor();
    const first = follow.begin();
    const refreshed = follow.refresh(); // queued behind it, not issued alongside
    release(firstUnsub);
    await first;
    await refreshed;
    // One registration, because by the time the refresh runs the set has not moved.
    expect(h.subscribeCalls).toBe(1);
    // …and the handle the session holds is the one that was issued, released once.
    follow.end();
    expect(firstUnsub).toHaveBeenCalledTimes(1);
  });

  it("refreshes against the set as it stands when its turn comes, not when it was asked", async () => {
    // The other half of serializing: a refresh queued behind a stalled registration must
    // register what the plan holds by the time it runs. The set moves while it waits.
    let release!: (v: () => void) => void;
    const stalled = new Promise<() => void>((r) => (release = r));
    let addrs: Array<[number, number, number]> = [ADDR];
    const mod = await import("../platform");
    const real = vi.mocked(mod.vdParamsSubscribe).getMockImplementation()!;
    vi.mocked(mod.vdParamsSubscribe).mockImplementationOnce(async (a, onUpdate) => {
      void real(a, onUpdate);
      return stalled;
    });

    const follow = followFor({ addrs: () => addrs });
    const first = follow.begin(); // stalled at the broker
    addrs = [ADDR, [140, 0, 0]]; // …and the set moves while it waits
    const refreshed = follow.refresh();
    await Promise.resolve(); // give an unqueued call the chance to issue
    // It waited: an unserialized refresh reaches its own await in this tick.
    expect(h.subscribeCalls).toBe(1);
    release(() => {});
    await first;
    await refreshed;
    // …and when its turn came it registered the set as it stands, not as it was asked.
    expect(h.subscribeCalls).toBe(2);
    expect(h.addrs).toEqual([ADDR, [140, 0, 0]]);
  });

  it("drops a queued re-registration whose session ended before its turn came", async () => {
    // A queued call waits for the registration in front of it, and that wait can outlive
    // the session that queued it. Reading the generation when its turn comes rather than
    // when it was asked makes it register as the NEW session's — a third registration,
    // concurrent with the one that session issued, which is the double-registration this
    // queue exists to prevent.
    let releaseA!: (v: () => void) => void;
    let releaseB!: (v: () => void) => void;
    const stalledA = new Promise<() => void>((r) => (releaseA = r));
    const stalledB = new Promise<() => void>((r) => (releaseB = r));
    let addrs: Array<[number, number, number]> = [ADDR];
    const mod = await import("../platform");
    const real = vi.mocked(mod.vdParamsSubscribe).getMockImplementation()!;
    const held = (p: Promise<() => void>) =>
      vi.mocked(mod.vdParamsSubscribe).mockImplementationOnce(async (a, onUpdate) => {
        void real(a, onUpdate);
        return p;
      });

    held(stalledA);
    const follow = followFor({ addrs: () => addrs });
    const first = follow.begin(); // session A, stalled at the broker
    addrs = [ADDR, [140, 0, 0]]; // moved, so the refresh cannot short-circuit
    const refreshed = follow.refresh(); // queued behind A's registration
    follow.end();

    held(stalledB);
    const second = follow.begin(); // session B, also on the wire: it must not wait on a stall
    expect(h.subscribeCalls).toBe(2);

    // A's registration lands, so the call queued behind it takes its turn — under B, and
    // with B's own registration still unresolved, so nothing short-circuits it.
    releaseA(() => {});
    await first;
    await refreshed;
    // A's refresh is A's. Its turn came under B, and it registers nothing: a third
    // registration here runs alongside B's, which is what the queue exists to prevent.
    expect(h.subscribeCalls).toBe(2);
    releaseB(() => {});
    await second;
  });

  it("does not stop the session that FOLLOWED the one a failed re-registration belonged to", async () => {
    // The rejection travels out of `subscribeOne` rather than through its post-await
    // generation guard, so the catch is the only thing that can tell whose failure it is.
    // Held until after this session has ended and another has registered: without the
    // generation check the late refusal reads as the NEW session's, stopping a follow that
    // is registered and working — and nothing restarts it.
    let reject!: (e: Error) => void;
    const stalled = new Promise<() => void>((_, r) => (reject = r));
    let addrs: Array<[number, number, number]> = [ADDR];
    const onError = vi.fn();
    const mod = await import("../platform");
    const real = vi.mocked(mod.vdParamsSubscribe).getMockImplementation()!;

    const follow = followFor({ addrs: () => addrs, onError });
    await follow.begin();
    vi.mocked(mod.vdParamsSubscribe).mockImplementationOnce(async () => stalled);
    addrs = [ADDR, [140, 0, 0]]; // moved, so the refresh does not short-circuit
    const refreshed = follow.refresh();

    follow.end();
    addrs = [ADDR];
    vi.mocked(mod.vdParamsSubscribe).mockImplementationOnce(real);
    await follow.begin(); // a second session, registered and live
    expect(follow.isActive()).toBe(true);

    reject(new Error("subscribe rejected"));
    await refreshed;
    expect(onError).not.toHaveBeenCalled();
    expect(follow.isActive()).toBe(true);
  });

  // The reconcile half of the same rule. A reconcile still running when its session ends
  // holds back nothing in the next one, and its late failure stops nothing there.
  it("does not stop, or hold back, the session that FOLLOWED the one a failed reconcile belonged to", async () => {
    let reject!: (e: Error) => void;
    const stalled = new Promise<void>((_, r) => (reject = r));
    const reconcileNodes = vi.fn<DeviceFollowHooks["reconcileNodes"]>(async () => {});
    reconcileNodes.mockImplementationOnce(() => stalled);
    const onError = vi.fn();
    const follow = followFor({ reconcileNodes, onError });
    await follow.begin();
    notify(5);
    await vi.advanceTimersByTimeAsync(400);
    expect(reconcileNodes).toHaveBeenCalledTimes(1); // A's, held open

    follow.end();
    await follow.begin(); // B
    notify(6);
    await vi.advanceTimersByTimeAsync(400);
    // B's own reconcile ran rather than waiting behind A's.
    expect(reconcileNodes).toHaveBeenCalledTimes(2);

    reject(new Error("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).not.toHaveBeenCalled();
    expect(follow.isActive()).toBe(true);
    follow.end();
  });

  it("stops and reports when a re-registration fails", async () => {
    // The rule a failed reconcile takes, on the path a structural edit now reaches every
    // time. `subscribe` releases the old handle BEFORE it awaits, so a throw leaves the
    // object with none: a session that stayed active here would be deaf for the rest of
    // its life with nothing said about it.
    let addrs: Array<[number, number, number]> = [ADDR];
    const onError = vi.fn();
    const follow = followFor({ addrs: () => addrs, onError });
    await follow.begin();
    addrs = [ADDR, [140, 0, 0]]; // moved, so the identity check does not short-circuit
    h.failNext = true;
    await follow.refresh(); // resolves rather than rejecting: its caller has returned
    expect(onError).toHaveBeenCalledWith(new Error("subscribe rejected"));
    expect(follow.isActive()).toBe(false);
  });

  it("stops and reports when a reconcile fails", async () => {
    const onError = vi.fn();
    const follow = followFor({
      reconcileNodes: async () => {
        throw new Error("readback failed");
      },
      onError,
    });
    await follow.begin();
    notify(-600);
    await vi.advanceTimersByTimeAsync(300);
    expect(onError).toHaveBeenCalledWith(new Error("readback failed"));
    expect(follow.isActive()).toBe(false);
  });

  it("is inert after end(): unsubscribes and drops pending work", async () => {
    const reconcileNodes = vi.fn(async () => {});
    const reconcileAll = vi.fn(async () => {});
    const follow = followFor({ reconcileNodes, reconcileAll });
    await follow.begin();
    notify(-600); // schedules a reconcile + idle full
    follow.end();
    expect(h.unsub).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reconcileNodes).not.toHaveBeenCalled();
    expect(reconcileAll).not.toHaveBeenCalled();
  });

  // A notify that reaches the registered callback after end() changes nothing — not even a
  // direct one, which would otherwise be applied on the spot.
  it("drops a notify delivered after end()", async () => {
    const applyDirect = vi.fn(() => true);
    const reconcileNodes = vi.fn(async () => {});
    const reconcileAll = vi.fn(async () => {});
    const follow = followFor({
      lookup: () => ({ name: "CH_FADER", node: "ch1", direct: true }),
      applyDirect,
      reconcileNodes,
      reconcileAll,
    });
    await follow.begin();
    follow.end();
    notify(-600);
    await vi.advanceTimersByTimeAsync(1000);
    expect(applyDirect).not.toHaveBeenCalled();
    expect(reconcileNodes).not.toHaveBeenCalled();
    expect(reconcileAll).not.toHaveBeenCalled();
  });

  // The subscription this class owns is the app's only notify stream, so it is also
  // what a write can be settled against (settle.ts). Two obligations come with that.
  it("feeds the settle before the echo filter drops our own write's answer", async () => {
    // The answer to a write of ours IS an echo. A settle told only about what survives
    // this method would never see the one notify it is waiting for.
    const follow = followFor({ isEcho: () => true });
    await follow.begin();
    const before = writeSettle.mark();
    notify(-600);
    expect(writeSettle.mark()).toBeGreaterThan(before);
    follow.end();
  });

  it("arms the idle full reconcile for a write the unit never announced", async () => {
    // The settle's report: a value-changing write on an address outside the scoped read
    // that would have repaired it, and the unit said nothing about it inside the bound.
    // Nothing else can repair that — the settle knows a write went silent and nothing
    // about how to re-read — so it comes back here, and the missed-notify safety net is
    // exactly the response.
    const reconcileAll = vi.fn(async () => {});
    const follow = followFor({ reconcileAll });
    await follow.begin();
    const k = addrKey(9001, 0, 0);
    await writeSettle.settle(new Map([[k, writeSettle.mark()]]), {
      mustSettle: new Set(),
      mustAnnounce: new Set([k]),
    });
    expect(reconcileAll).not.toHaveBeenCalled();
    // The report lands at the bound, not at the settle's return.
    await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS);
    expect(reconcileAll).not.toHaveBeenCalled();
    // …and it arms the idle timer rather than sweeping at once, so a burst of these
    // during a drag costs one sweep after the drag rather than one each.
    await vi.advanceTimersByTimeAsync(900);
    expect(reconcileAll).toHaveBeenCalledTimes(1);
    follow.end();
  });

  // A registration stalled at the broker outlives the session that issued it. The
  // post-await guard used to ask `this.active`, which is a boolean and is `true`
  // again for a DIFFERENT session — so the stale handle was installed over the live
  // one, leaving the real subscription with nobody to unsubscribe it (a registration
  // pile-up at the broker is the failure link-stats.ts was built to investigate),
  // notifies delivered twice while both lived, and a settle sink arming reconciles
  // across later sessions.
  it("drops a registration that resolved after its session ended and another began", async () => {
    let release!: (v: () => void) => void;
    const stalled = new Promise<() => void>((r) => (release = r));
    const staleUnsub = vi.fn();
    const mod = await import("../platform");
    const real = vi.mocked(mod.vdParamsSubscribe).getMockImplementation()!;
    vi.mocked(mod.vdParamsSubscribe).mockImplementationOnce(async (addrs, onUpdate) => {
      void real(addrs, onUpdate);
      return stalled;
    });

    const follow = followFor({});
    const first = follow.begin();
    follow.end();
    await follow.begin(); // the second session registers for real
    const liveUnsub = h.unsub;

    release(staleUnsub);
    await first;
    // Dropped WITHOUT unsubscribing. The handle is not per-subscription — the command
    // takes no argument and acts on the current connection — so calling it here would
    // have torn down the new session's stream while Live stayed on.
    expect(staleUnsub).not.toHaveBeenCalled();
    expect(liveUnsub).not.toHaveBeenCalled();

    // …and the live session is still the one that gets torn down, by its own handle.
    follow.end();
    expect(liveUnsub).toHaveBeenCalledTimes(1);
    expect(staleUnsub).not.toHaveBeenCalled();
  });

  // The other half of the same guard: with NOTHING running, the stalled registration is
  // the only thing holding the stream and this is the call that releases it. `end()`
  // does not touch the connection, so it can still be up.
  it("releases a registration that resolved after its session ended and none followed", async () => {
    let release!: (v: () => void) => void;
    const stalled = new Promise<() => void>((r) => (release = r));
    const staleUnsub = vi.fn();
    const mod = await import("../platform");
    const real = vi.mocked(mod.vdParamsSubscribe).getMockImplementation()!;
    vi.mocked(mod.vdParamsSubscribe).mockImplementationOnce(async (addrs, onUpdate) => {
      void real(addrs, onUpdate);
      return stalled;
    });

    const follow = followFor({});
    const first = follow.begin();
    follow.end();
    release(staleUnsub);
    await first;
    expect(staleUnsub).toHaveBeenCalledTimes(1);
  });

  // From the settle, a re-registration and a new session are both a release followed by an
  // arm; what tells them apart is the sink, which is one function per session. So a watch
  // armed under the old session does not fire into the new one's sink and arm a sweep that
  // session has no reason for.
  it("ignores a settle report armed under a session that has since ended", async () => {
    const reconcileAll = vi.fn(async () => {});
    const follow = followFor({ reconcileAll });
    await follow.begin();
    const k = addrKey(9002, 0, 0);
    const settled = writeSettle.settle(new Map([[k, writeSettle.mark()]]), {
      mustSettle: new Set(),
      mustAnnounce: new Set([k]),
    });
    follow.end();
    await follow.begin(); // a new session arms its own sink
    await settled;
    await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS + 900);
    expect(reconcileAll).not.toHaveBeenCalled();
    follow.end();
  });

  // …but a re-registration inside ONE session is the same listener coming back. A refresh
  // that moves the address set releases the sink before its await and arms again after, so
  // a watch armed in between has to reach the same session's idle net — or a write the unit
  // acked and discarded before a set-moving flush ended is reported to nobody.
  it("delivers a settle report armed before a same-session re-registration", async () => {
    const reconcileAll = vi.fn(async () => {});
    let addrs: Array<[number, number, number]> = [ADDR];
    const follow = followFor({ reconcileAll, addrs: () => addrs });
    await follow.begin();
    const k = addrKey(9002, 0, 0);
    const settled = writeSettle.settle(new Map([[k, writeSettle.mark()]]), {
      mustSettle: new Set(),
      mustAnnounce: new Set([k]),
    });
    addrs = [ADDR, [9002, 0, 0]];
    await follow.refresh();
    expect(h.subscribeCalls, "the premise: the set moved, so the sink was armed again").toBe(2);
    await settled;
    await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS + 900);
    expect(reconcileAll).toHaveBeenCalledTimes(1);
    follow.end();
  });

  // The gap itself: while the refresh's registration is at the broker, no sink is armed at
  // all, and a flush landing then watches its writes with nobody listening. The sink armed
  // once the registration lands is the one the report reaches.
  it("delivers a settle report armed while a re-registration is at the broker", async () => {
    const reconcileAll = vi.fn(async () => {});
    let addrs: Array<[number, number, number]> = [ADDR];
    const follow = followFor({ reconcileAll, addrs: () => addrs });
    await follow.begin();
    let release!: (v: () => void) => void;
    const stalled = new Promise<() => void>((r) => (release = r));
    const mod = await import("../platform");
    const real = vi.mocked(mod.vdParamsSubscribe).getMockImplementation()!;
    vi.mocked(mod.vdParamsSubscribe).mockImplementationOnce(async (a, onUpdate) => {
      void real(a, onUpdate);
      return stalled;
    });
    addrs = [ADDR, [9003, 0, 0]];
    const refreshed = follow.refresh();
    expect(h.subscribeCalls, "the premise: the registration is at the broker").toBe(2);
    const k = addrKey(9003, 0, 0);
    writeSettle.watch(new Map([[k, writeSettle.mark()]]), new Set([k]));
    release(() => {});
    await refreshed;
    await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS + 900);
    expect(reconcileAll).toHaveBeenCalledTimes(1);
    follow.end();
  });

  it("does nothing on a notify before begin", async () => {
    const reconcileNodes = vi.fn(async () => {});
    followFor({ reconcileNodes });
    // No begin(): nothing subscribed, so there is no callback to fire.
    expect(h.onUpdate).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(reconcileNodes).not.toHaveBeenCalled();
  });
});

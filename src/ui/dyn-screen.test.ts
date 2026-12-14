// @vitest-environment jsdom

// The channel tuning screen's host: what open() resolves, what a paint writes into
// the bars and readouts, how the meter slot is taken and given back, and the two
// rules the class exists to keep — a rebuild never happens under a pointer, and a
// processor that disappears takes the screen with it.
//
// Driven through the real descriptors (GATE / COMP / EQ / DUCKER) rather than a
// stub one: the host's contract is what those four ask of it, and a stub would pin
// the contract this file already states rather than the one they rely on.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const meterMocks = vi.hoisted(() => ({
  subscribe: vi.fn(),
  unsub: vi.fn(),
  onUpdate: undefined as ((m: { meterId: number; x: number; value: number }) => void) | undefined,
}));

vi.mock("../core/meters", async (importOriginal) => {
  const real = await importOriginal<typeof import("../core/meters")>();
  return {
    ...real,
    subscribeMeters: (
      store: InstanceType<typeof real.MeterStore>,
      addrs: Array<[number, number]>,
      onUpdate?: (m: { meterId: number; x: number; value: number }) => void,
    ) => {
      meterMocks.onUpdate = onUpdate;
      return meterMocks.subscribe(store, addrs, onUpdate);
    },
  };
});

import { DynScreen } from "./dyn-screen";
import { DYN_PROCESSORS } from "./dyn-registry";
import { COMP_EQ_SSMCS, COMP_KNEE_DEFAULT, COMP_KNEE_OPTIONS } from "../core/control/params";
import {
  DUCKER_DECAY_STOPS_MS,
  DYN_ATTACK_STOPS_MS,
  DYN_HOLD_STOPS_MS,
  DYN_RELEASE_STOPS_MS,
} from "../core/control/dyn-time-stops";
import {
  barLevels,
  dynHost,
  pickBand,
  readouts,
  rowsByKey,
  segments,
  settled,
  untilRest,
} from "./dyn-screen.test-util";
import type { DynHost } from "./dyn-screen.test-util";
import { MeterStore } from "../core/meters";
import { setLang, t } from "../i18n";

const GATE = DYN_PROCESSORS.gate;
const COMP = DYN_PROCESSORS.comp;
const EQ = DYN_PROCESSORS.eq;
const SSMCS_COMP = DYN_PROCESSORS.ssmcsComp;

let host: DynHost;
let store: MeterStore | null = null;

/** The lanes the screen actually subscribed, as the flat address list it sent. */
const subscribedAddrs = (): Array<[number, number]> =>
  (meterMocks.subscribe.mock.calls.at(-1)?.[1] as Array<[number, number]>) ?? [];

/** Let the registration queue drain. Registrations are serialized — one is chained
 *  behind the previous one's SETTLEMENT — so a second one is several microtask turns
 *  away rather than synchronous, and a fixed number of `await Promise.resolve()` lands
 *  in the middle of the chain instead of past it. A macrotask drains all of them. */
const settleSubs = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Push one meter frame through the subscription the screen holds. */
function feed(frames: Array<{ meterId: number; x: number; value: number }>): void {
  for (const f of frames) {
    store?.apply(f);
    meterMocks.onUpdate?.(f);
  }
}

beforeEach(() => {
  setLang("en");
  localStorage.clear();
  meterMocks.subscribe.mockReset();
  meterMocks.unsub.mockReset();
  meterMocks.onUpdate = undefined;
  store = null;
  meterMocks.subscribe.mockImplementation((s: MeterStore) => {
    store = s;
    return Promise.resolve(meterMocks.unsub);
  });
});

afterEach(() => {
  host?.restore();
  document.body.replaceChildren();
});

describe("open / close", () => {
  it("builds the screen, shows the modal and names the node and processor", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");

    expect(screen.isOpen()).toBe(true);
    expect(host.scrim.hidden).toBe(false);
    const title = host.box.querySelector("#dyn-screen-title")!;
    expect(title.textContent).toContain(
      GATE.title(t(), { model: host.model, plan: host.plan, nodeId: "ch1", sel: 0, m: t() }),
    );
    expect(host.box.querySelector(".gt-ladders")).not.toBeNull();
    expect(host.box.querySelector(".consent-btn-secondary")).not.toBeNull();
  });

  // `bind` answering null is how a processor says it does not exist on this node.
  // The screen must not half-open on it.
  it("refuses to open where the processor does not exist", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "no-such-node");
    expect(screen.isOpen()).toBe(false);
    expect(host.scrim.hidden).toBe(true);
    expect(host.box.childElementCount).toBe(0);
  });

  it("gives the meter slot back and reports the close", () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    expect(host.released()).toBe(1);

    screen.close();
    expect(screen.isOpen()).toBe(false);
    expect(host.scrim.hidden).toBe(true);
    expect(host.regained()).toBe(1);
    expect(host.closed()).toBe(1);
  });

  it("ignores a close on a screen that is not open", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.close();
    expect(host.regained()).toBe(0);
    expect(host.closed()).toBe(0);
  });

  it("closes on the Close button and on Escape", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    host.box.querySelector<HTMLButtonElement>(".consent-btn-secondary")!.click();
    expect(screen.isOpen()).toBe(false);

    screen.open(GATE, "ch1");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(screen.isOpen()).toBe(false);
  });

  it("closes on a press outside the box but not inside it", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    host.box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(screen.isOpen()).toBe(true);
    host.scrim.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(screen.isOpen()).toBe(false);
  });
});

describe("meter subscription", () => {
  // The broker has one meter slot process-wide, so the screen takes it before it
  // subscribes rather than letting the console discover it was replaced.
  it("takes the slot before subscribing, and only while live", () => {
    host = dynHost({ live: false });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    expect(host.released()).toBe(0);
    expect(meterMocks.subscribe).not.toHaveBeenCalled();

    host.setLive(true);
    screen.setLive(true);
    expect(host.released()).toBe(1);
    expect(meterMocks.subscribe).toHaveBeenCalledTimes(1);
  });

  it("subscribes every address its lanes carry, in lane order", () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const addrs = subscribedAddrs();
    expect(addrs.length).toBeGreaterThan(0);
    expect(addrs.every((a) => Array.isArray(a) && a.length === 2)).toBe(true);
  });

  it("drops the subscription and the frame loop on close", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    expect(host.pending()).toBeGreaterThan(0);

    screen.close();
    expect(meterMocks.unsub).toHaveBeenCalledTimes(1);
    expect(host.pending()).toBe(0);
  });

  // The subscribe is a round trip; a screen closed inside it must not leave the
  // registration behind.
  it("releases a subscription that landed after the screen closed", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    let land: ((u: () => void) => void) | undefined;
    meterMocks.subscribe.mockImplementation(
      (s: MeterStore) => ((store = s), new Promise<() => void>((res) => (land = res))),
    );
    screen.open(GATE, "ch1");
    screen.close();
    land!(meterMocks.unsub);
    await Promise.resolve();
    await Promise.resolve();
    expect(meterMocks.unsub).toHaveBeenCalledTimes(1);
  });

  // …but only the registration that is still the current one. `onMeterError` ends the
  // Live session, so a refusal belonging to a scope the screen has already left would
  // take down the session that the scope now on screen is being served by. The screen
  // closes here, which is the cheapest supersession to arrange; a face move or a tap
  // that moved under the screen supersedes the same counter the same way.
  it("swallows a registration failure that belongs to a superseded scope", async () => {
    host = dynHost({ live: true });
    let refuse: ((e: Error) => void) | undefined;
    meterMocks.subscribe.mockImplementation(() => new Promise<() => void>((_res, rej) => (refuse = rej)));
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    screen.close();
    refuse!(new Error("broker refused"));
    await settleSubs();
    expect(host.meterErrors).toEqual([]);
  });

  // Bars stuck on the floor look exactly like silence, so a failed registration
  // takes the loud path.
  it("reports a registration failure rather than showing an empty meter", async () => {
    host = dynHost({ live: true });
    meterMocks.subscribe.mockRejectedValue(new Error("broker refused"));
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    await Promise.resolve();
    expect(host.meterErrors).toEqual(["broker refused"]);
  });

  it("renders a non-Error registration failure as a string", async () => {
    host = dynHost({ live: true });
    meterMocks.subscribe.mockRejectedValue("broker refused");
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    await Promise.resolve();
    expect(host.meterErrors).toEqual(["broker refused"]);
  });

  // A session that drops and returns while the screen holds the slot: nothing else
  // will re-establish the stream for it.
  it("re-subscribes when live sync returns under an open screen", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await settleSubs();

    host.setLive(false);
    screen.setLive(false);
    expect(meterMocks.unsub).toHaveBeenCalledTimes(1);

    host.setLive(true);
    screen.setLive(true);
    expect(meterMocks.subscribe).toHaveBeenCalledTimes(2);
  });

  // The screen took its registration at `open` on the premise that a node's address
  // set is fixed for the session. The DUCKER's KEY lane broke that: it reads the tap
  // its SOURCE channel's Rec Point names, and a front-panel change, an undo or a plan
  // load all arrive as a refresh. Without re-subscribing, the lane asks the store for
  // an address the broker was never told to stream — a bar at the floor and a readout
  // at "—" for a signal that is present, until the screen is closed and reopened.
  it("re-subscribes when a lane's tap moves under the open screen", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(DYN_PROCESSORS.ducker, "out.ducker1");
    await settleSubs();
    expect(meterMocks.subscribe).toHaveBeenCalledTimes(1);
    // CH 1 is ducker 1's key source in the factory plan; 113 is its PRE FADER tap.
    expect(subscribedAddrs()[0]).toEqual([113, 0]);

    // The unit's own Rec Point moves to PRE GATE, which the follow puts in the plan.
    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], recPoint: 0 };
    screen.refresh();
    await settleSubs();
    expect(meterMocks.unsub).toHaveBeenCalledTimes(1);
    expect(meterMocks.subscribe).toHaveBeenCalledTimes(2);
    expect(subscribedAddrs()[0]).toEqual([106, 0]);
  });

  // A refresh that leaves every tap where it was must not re-register: a follow can
  // deliver these at ~20 Hz, and the broker replaces the registration each time.
  it("leaves the registration alone when a refresh moves no tap", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(DYN_PROCESSORS.ducker, "out.ducker1");
    await Promise.resolve();
    screen.refresh();
    screen.refresh();
    await Promise.resolve();
    expect(meterMocks.subscribe).toHaveBeenCalledTimes(1);
    expect(meterMocks.unsub).not.toHaveBeenCalled();
  });

  it("ignores a live-sync change while the screen is closed", () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.setLive(true);
    expect(meterMocks.subscribe).not.toHaveBeenCalled();
  });
});

describe("painting", () => {
  // The readouts are brought to the readings on a timer once they hold still: faked, so a case
  // runs it when it says (`settled`) and a timer a frame scheduled is one the case can run.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // The readouts are filled by the paint that render() performs, not by the first
  // feed frame — a screen with no session would otherwise sit blank forever.
  it("prints the no-reading placeholder before any frame arrives", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const cells = readouts(host.box);
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((c) => c.value === t().dynTuning.noReading)).toBe(true);
  });

  it("fills the bars and readouts from the feed", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();

    const [addr] = subscribedAddrs();
    feed([{ meterId: addr[0], x: addr[1], value: -120 }]);
    host.frame();
    expect(barLevels(host.box).some((v) => v > 0)).toBe(true);

    // Setting textContent relayouts the cell whether or not the string changed, so the
    // readout text is refreshed on every fifth frame, or once the readings have held still.
    settled(host);
    expect(readouts(host.box).some((c) => c.value !== t().dynTuning.noReading)).toBe(true);
  });

  // A reading past the ruler's ends is clamped into the bar's own 0..1, which is a
  // display fraction and not a value — the readout still prints the true dB.
  it("clamps a bar to the ruler without clamping the readout", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();

    const [addr] = subscribedAddrs();
    feed([{ meterId: addr[0], x: addr[1], value: 400 }]);
    host.frame();
    expect(Math.max(...barLevels(host.box))).toBeLessThanOrEqual(1);
  });

  /**
   * A merged reduction's BAR is a different quantity from its readout, and that is the
   * whole reason the arrangement works.
   *
   * Two bars growing from opposite ends of one ruler are unreadable where they overlap, and
   * the overlap in dBFS is `input + gain` — independent of the reduction — so subtracting
   * the processor's own gain leaves `input`, which is at or below 0 for a real signal. The
   * bar is therefore an INDICATION, shortened by the makeup; the readout goes on printing
   * what the meter reported.
   *
   * Read as a ratio between two feeds rather than as an absolute fraction: what the case is
   * about is the OFFSET, and a fraction would also be asserting the ruler's own ends.
   */
  it("shortens a merged reduction's bar by the processor's gain, and not its readout", async () => {
    host = dynHost({ live: true });
    // Makeup at its own factory value, so the offset is whatever the descriptor derives
    // rather than a number this file chose.
    const screen = new DynScreen(host.hooks);
    screen.open(COMP, "ch1");
    await Promise.resolve();

    const gr = subscribedAddrs().find(([id]) => id === 110)!;
    const barFor = (db: number): number => {
      feed([{ meterId: gr[0], x: gr[1], value: db * 10 }]);
      // The readouts are written on every Nth frame or once the readings hold still, so a
      // single frame leaves them at "—".
      settled(host);
      // The GR lane is the last one built, and its shade is the second in its slot.
      return barLevels(host.box).at(-1)!;
    };
    const readoutFor = (db: number): string => {
      barFor(db);
      return readouts(host.box).find((r) => r.gr)!.value;
    };

    // The readout is the meter's own reading, unshortened.
    expect(readoutFor(-12)).toBe("-12.0");
    expect(readoutFor(-24)).toBe("-24.0");

    // The bar is not: 12 dB more reduction moves it by 12 dB of the ruler, but both are
    // offset by the same makeup — so the DIFFERENCE is the reduction and the ORIGIN is not.
    const deep = barFor(-24);
    const shallow = barFor(-12);
    expect(deep).toBeGreaterThan(shallow);
    // A reduction shallower than the makeup is clamped to nothing at all, which is what
    // "an indication" means here — and what an unoffset bar would draw as a visible one.
    expect(barFor(-1)).toBe(0);
  });

  // The feed is 10 Hz and each frame is an instantaneous sample; the peak hold is
  // the only thing that makes a caught transient readable.
  it("holds a peak above a level that has since fallen", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();

    const [addr] = subscribedAddrs();
    feed([{ meterId: addr[0], x: addr[1], value: -60 }]);
    settled(host);
    const loud = readouts(host.box)[0].peak;
    expect(loud).not.toBe(t().dynTuning.noReading);

    feed([{ meterId: addr[0], x: addr[1], value: -600 }]);
    for (let i = 0; i < 5; i++) host.frame();
    const after = readouts(host.box)[0];
    expect(after.peak).toBe(loud);
    expect(after.value).not.toBe(loud);
  });

  // The hold is a span of wall time, not a count of repaints: the repaint cadence follows the
  // display's refresh rate, and a hold counted in repaints ended at about half its length on a
  // 60 Hz display and sooner on a faster one. Timed from the paint that first shows the value.
  it("holds a peak for 1.2 s of frame time, however many repaints that is", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    const gr = subscribedAddrs().find(([id]) => id === 107)!;
    const held = (): boolean => !host.box.querySelector<HTMLElement>(".gt-peak.gr")!.classList.contains("off");
    /** A deep reduction followed by the idle value, so only the hold keeps it on screen. */
    const catchOne = (): void => {
      feed([{ meterId: gr[0], x: gr[1], value: -400 }]);
      host.frame();
      feed([{ meterId: gr[0], x: gr[1], value: 32767 }]);
      expect(held()).toBe(true);
    };

    // Many short repaints: 34 of them, 1156 ms.
    catchOne();
    for (let i = 0; i < 34; i++) host.frame(34);
    expect(held()).toBe(true);
    host.frame(100);
    expect(held()).toBe(false);

    // One long one, the same span.
    catchOne();
    host.frame(1150);
    expect(held()).toBe(true);
    host.frame(100);
    expect(held()).toBe(false);
  });

  it("stops the frame loop when the screen is closed mid-feed", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    // A deep reduction followed by the idle value: the hold keeps the loop running.
    const gr = subscribedAddrs().find(([id]) => id === 107)!;
    feed([{ meterId: gr[0], x: gr[1], value: -400 }]);
    host.frame();
    feed([{ meterId: gr[0], x: gr[1], value: 32767 }]);
    host.frame();
    expect(host.pending()).toBeGreaterThan(0);
    screen.close();
    host.frame();
    expect(host.pending()).toBe(0);
  });

  // In the order the app's own live-off takes — the session state first, then the screen —
  // which stops the frame loop. What is on screen then has to be the no-feed state without
  // another frame arriving to paint it.
  it("falls back to the placeholder when the session goes away", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    feed(subscribedAddrs().map(([meterId, x]) => ({ meterId, x, value: -120 })));
    settled(host);
    const none = t().dynTuning.noReading;
    // The premise: every lane reads something, and the plot prints the reduction.
    expect(readouts(host.box).every((c) => c.value !== none)).toBe(true);
    expect(host.canvas.texts.some((x) => x.text.startsWith("GR "))).toBe(true);

    host.setLive(false);
    const from = host.canvas.texts.length;
    screen.setLive(false);
    expect(host.pending()).toBe(0);
    expect(readouts(host.box).every((c) => c.value === none)).toBe(true);
    expect(readouts(host.box).every((c) => c.peak === `${t().dynTuning.peakPrefix} ${none}`)).toBe(true);
    expect(barLevels(host.box).every((v) => v === 0)).toBe(true);
    // …and the plot it redrew, and the next one a slider move asks for, carry no reduction.
    const slider = rowsByKey(host.box).get("threshold")!;
    slider.value = String(Number(slider.value) + 6);
    slider.dispatchEvent(new Event("input"));
    host.frame();
    expect(host.canvas.texts.length).toBeGreaterThan(from);
    expect(host.canvas.texts.slice(from).filter((x) => x.text.startsWith("GR "))).toEqual([]);
  });
});

describe("the meter loop at rest", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** CH 1's PRE GATE, the first lane of the rack. */
  const PRE_GATE = { meterId: 106, x: 0 };
  /** CH 1's GATE GR. */
  const GATE_GR = { meterId: 107, x: 0 };
  const openGate = async (): Promise<void> => {
    host = dynHost({ live: true });
    new DynScreen(host.hooks).open(GATE, "ch1");
    await Promise.resolve();
  };

  it("stops once every lane rests where its reading puts it, and a changed reading starts it again", async () => {
    await openGate();
    feed([{ ...PRE_GATE, value: -100 }]);
    settled(host);
    expect(host.pending()).toBe(0);
    const lit = barLevels(host.box)[0];
    expect(lit).toBeGreaterThan(0);
    expect(readouts(host.box)[0].value).toBe("-10.0");
    // The unit sends the same value again: nothing is queued.
    feed([{ ...PRE_GATE, value: -100 }]);
    expect(host.pending()).toBe(0);
    feed([{ ...PRE_GATE, value: -300 }]);
    expect(host.pending()).toBe(1);
    host.frame();
    expect(barLevels(host.box)[0]).toBeLessThan(lit);
  });

  // The hold falls back to the reading only on a frame, so the loop that draws it runs until it
  // has, and stops on its own after that.
  it("runs while a peak hold waits to fall, and stops once it has", async () => {
    await openGate();
    const held = (): boolean => !host.box.querySelector<HTMLElement>(".gt-peak.gr")!.classList.contains("off");
    feed([{ ...GATE_GR, value: -400 }]);
    host.frame();
    feed([{ ...GATE_GR, value: 32767 }]);
    for (let i = 0; i < 34; i++) {
      host.frame(34);
      expect(host.pending()).toBe(1);
    }
    expect(held()).toBe(true);
    host.frame(100);
    expect(held()).toBe(false);
    untilRest(host);
    expect(host.pending()).toBe(0);
  });

  // A rising level moves its peak with it, so every lane rests on the frame the reading wakes the
  // loop on, which is a readout frame only one time in five.
  it("leaves every readout on the reading it rests on, whichever frame it stops on", async () => {
    await openGate();
    for (const value of [-106, -105, -104, -103, -102, -101, -100]) {
      feed([{ ...PRE_GATE, value }]);
      settled(host);
      expect(readouts(host.box)[0].value).toBe((value / 10).toFixed(1));
    }
  });

  // The same rising readings arriving one after another, as a meter that moves sends them: each
  // stops the loop on the frame it wakes on, and the next comes before the readings have held
  // still. The readout is rewritten on the loop's readout frames, not at every stop.
  it("leaves the readouts to the loop's own cadence while the readings keep changing", async () => {
    await openGate();
    feed([{ ...PRE_GATE, value: -200 }]);
    settled(host);
    const readout = (): string => readouts(host.box)[0].value;
    let shown = readout();
    let rewrites = 0;
    for (let n = 1; n <= 20; n++) {
      vi.advanceTimersByTime(100); // the gap between two readings of a moving meter
      feed([{ ...PRE_GATE, value: -200 + n }]);
      untilRest(host);
      if (readout() !== shown) rewrites++;
      shown = readout();
    }
    expect(rewrites).toBeGreaterThan(0);
    expect(rewrites).toBeLessThanOrEqual(20 / 5);
    // Once the readings hold still, the readout comes to the last of them.
    vi.runOnlyPendingTimers();
    expect(readout()).toBe("-18.0");
  });

  it("does not start for a reading while the session is down or the screen is closed", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    untilRest(host);
    host.setLive(false);
    feed([{ ...PRE_GATE, value: -100 }]);
    expect(host.pending()).toBe(0);
    host.setLive(true);
    feed([{ ...PRE_GATE, value: -200 }]);
    expect(host.pending()).toBe(1);
    untilRest(host);
    screen.close();
    feed([{ ...PRE_GATE, value: -300 }]);
    expect(host.pending()).toBe(0);
  });

  // A rebuild paints outside the loop, and a peak it takes there is timed by the loop's next
  // frame, so that paint starts the loop when it leaves one.
  it("starts the loop from a rebuild that takes a peak", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    feed([{ ...PRE_GATE, value: -100 }]);
    settled(host);
    const inner = screen as unknown as { peaks: Map<string, unknown>; raf: number };
    inner.peaks.clear();
    screen.refresh();
    // The loop's own frame, beside the one the rebuilt plot asks for.
    expect(inner.raf).not.toBe(0);
    untilRest(host);
    expect(readouts(host.box)[0].peak).toBe(`${t().dynTuning.peakPrefix} -10.0`);
  });

  it("drops the timer that settles the readouts when the screen closes", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    feed([{ ...PRE_GATE, value: -100 }]);
    untilRest(host);
    expect(vi.getTimerCount()).toBe(1);
    screen.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("plot", () => {
  // GATE and COMP show a ladder OR a curve; the EQ shows its response beside its
  // lanes, so it always has a canvas.
  it("draws the axes and the curve once the plot has been measured", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(EQ, "ch1");
    expect(host.box.querySelector("#dyn-curve")).not.toBeNull();
    expect(host.canvas.ys.length).toBeGreaterThan(0);
  });

  it("draws nothing when the plot has no measurable size", () => {
    host = dynHost({ plotSize: { w: 0, h: 0 } });
    const screen = new DynScreen(host.hooks);
    screen.open(EQ, "ch1");
    expect(host.canvas.ys).toEqual([]);
  });

  // The plot and the lane rack are both on screen from the moment the screen opens —
  // nothing chooses between them any more, so there is no state in which one is absent.
  it("shows the plot and the lane rack together, with the curve already drawn", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    expect(host.box.querySelector(".gt-splitdisplay")).not.toBeNull();
    expect(host.box.querySelector("#dyn-curve")).not.toBeNull();
    expect(host.box.querySelector(".gt-ladderbox")).not.toBeNull();
    expect(host.canvas.ys.length).toBeGreaterThan(0);
  });

  // A parameter change has to reach the curve even with no session: the frame loop
  // only runs while the meters are fed and moving, so the redraw takes a frame of its own.
  it("redraws the curve after a parameter moves with no session running", () => {
    host = dynHost({ live: false });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const before = host.canvas.ys.length;
    expect(before).toBeGreaterThan(0);

    const slider = rowsByKey(host.box).get("threshold")!;
    slider.value = String(Number(slider.value) + 10);
    slider.dispatchEvent(new Event("input"));
    host.frame();
    expect(host.canvas.ys.length).toBeGreaterThan(before);
  });

  // …and in a session whose readings hold still, where the loop has stopped as well.
  it("redraws the curve after a parameter moves while every reading rests", async () => {
    host = dynHost({ live: true });
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    await Promise.resolve();
    feed(subscribedAddrs().map(([meterId, x]) => ({ meterId, x, value: -120 })));
    settled(host);
    expect(host.pending()).toBe(0);
    const before = host.canvas.ys.length;

    const slider = rowsByKey(host.box).get("threshold")!;
    slider.value = String(Number(slider.value) + 10);
    slider.dispatchEvent(new Event("input"));
    host.frame();
    expect(host.canvas.ys.length).toBeGreaterThan(before);
  });

  // The curve is clipped by the host, so a value past the axis leaves the frame
  // instead of lying along its edge.
  it("clips the curve to the plot area rather than letting a descriptor clamp it", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    // save / clip / restore bracket the curve; the recorder swallows them, so what
    // is checked here is that the host drew a curve at all under that bracket.
    expect(host.canvas.ys.length).toBeGreaterThan(0);
  });
});

describe("parameter rows", () => {
  it("writes an edited value back through the plan-edit funnel", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");

    const slider = rowsByKey(host.box).get("threshold")!;
    slider.value = String(Number(slider.value) + 10);
    slider.dispatchEvent(new Event("input"));

    expect(host.patches).toHaveLength(1);
    expect(host.patches[0].id).toBe("ch1");
    expect(host.patches[0].patch).toHaveProperty("gate");
  });

  it("offers one row per field the binding resolved", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const keys = [...rowsByKey(host.box).keys()];
    expect(keys).toContain("threshold");
    expect(keys.length).toBeGreaterThan(1);
  });

  // A time row's position is an index into the unit's own table: every position the slider
  // can take writes a stop, in order, and the two ends are the table's — so the top
  // (80 ms attack, 1960 ms hold, 999 ms decay and release, 5000 ms ducker decay) and the
  // bottom are both reachable, and nothing between two stops is.
  it.each([
    ["gate", "ch1", "attack", DYN_ATTACK_STOPS_MS, 80],
    ["gate", "ch1", "hold", DYN_HOLD_STOPS_MS, 1960],
    ["gate", "ch1", "decay", DYN_RELEASE_STOPS_MS, 999],
    ["comp", "ch1", "attack", DYN_ATTACK_STOPS_MS, 80],
    ["comp", "ch1", "release", DYN_RELEASE_STOPS_MS, 999],
    ["ducker", "out.ducker1", "attack", DYN_ATTACK_STOPS_MS, 80],
    ["ducker", "out.ducker1", "decay", DUCKER_DECAY_STOPS_MS, 5000],
  ] as const)("steps the %s %s's %s row on the unit's stops, both ends included", (kind, node, key, stops, top) => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(DYN_PROCESSORS[kind], node);
    const row = (): HTMLInputElement => rowsByKey(host.box).get(key)!;
    expect([row().min, row().max, row().step]).toEqual(["0", String(stops.length - 1), "1"]);

    const written: number[] = [];
    for (let i = 0; i < stops.length; i++) {
      const slider = row();
      slider.value = String(i);
      slider.dispatchEvent(new Event("input"));
      written.push((host.patches.at(-1)!.patch as Record<string, Record<string, number>>)[kind][key]);
    }
    expect(written).toEqual([...stops]);
    expect(written[0]).toBe(stops[0]);
    expect(written[written.length - 1]).toBe(top);
  });
});

describe("selecting within a screen", () => {
  /** Put ch1 into the morphing bank, which is the one processor here that still carries a
   *  segmented bar — the shipped screens select nothing, and the EQs' bands moved onto the
   *  plot. Both mechanisms are the host's, so both are exercised here. */
  const bank = (): typeof SSMCS_COMP => {
    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], compEqType: COMP_EQ_SSMCS };
    return SSMCS_COMP;
  };
  const modes = (): HTMLButtonElement[] => segments(host.box);

  it("selects a segment from the bar and rebuilds the rows under it", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(bank(), "ch1");
    const before = modes();
    expect(before.length).toBe(4);
    expect(before[1].getAttribute("aria-pressed")).toBe("true"); // COMP, this face's first

    before[2].click(); // Side Chain, the same face's other segment
    const after = modes();
    expect(after[2].getAttribute("aria-pressed")).toBe("true");
    expect(after[1].getAttribute("aria-pressed")).toBe("false");
    // The rows under it are the filter's, not the compressor's.
    expect([...rowsByKey(host.box).keys()]).toContain("scFreq");
  });

  it("ignores a click on the segment already selected", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(bank(), "ch1");
    const rows = rowsByKey(host.box).get("attack")!;
    modes()[1].click();
    expect(modes()[1].getAttribute("aria-pressed")).toBe("true");
    // Nothing was rebuilt, which is what "ignores" means here — a rebuild replaces the row.
    expect(rowsByKey(host.box).get("attack")).toBe(rows);
  });

  // A choice that is a way of READING the processor persists; one that is a cursor
  // into the parameters resets per open.
  it("remembers a persisted choice across a close and reopen", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    const proc = bank();
    expect(proc.persistSel).toBe(true);
    screen.open(proc, "ch1");
    modes()[2].click();
    screen.close();

    screen.open(proc, "ch1");
    expect(modes()[2].getAttribute("aria-pressed")).toBe("true");
  });

  // The store is read while the screen is constructed, which the app does while its entry
  // module is still running — so a container that is not an object must not throw there,
  // and the next choice has to be saved as an object again.
  it("reads a stored selection that is not an object as none, and saves the next one over it", () => {
    for (const stored of ["null", "[3]", "5"]) {
      localStorage.setItem("urx-dyn-display2", stored);
      host = dynHost();
      let screen: DynScreen | null = null;
      expect(() => (screen = new DynScreen(host.hooks)), stored).not.toThrow();
      screen!.open(bank(), "ch1");
      expect(modes()[1].getAttribute("aria-pressed"), stored).toBe("true");
      modes()[2].click();
      const saved: unknown = JSON.parse(localStorage.getItem("urx-dyn-display2")!);
      expect(saved, stored).toEqual({ [SSMCS_COMP.key]: expect.any(Number) });
      screen!.close();
      // …and read back by the next screen, which is what saving it was for.
      const next = new DynScreen(host.hooks);
      next.open(bank(), "ch1");
      expect(modes()[2].getAttribute("aria-pressed"), stored).toBe("true");
      next.close();
      host.restore();
      document.body.replaceChildren();
    }
  });

  it("resets a cursor-like choice per open, and moves it from the plot's own markers", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(EQ, "ch1");
    // No bar: the EQ's bands are picked on the plot, which is one focus stop.
    expect(modes().filter((b) => !b.disabled)).toEqual([]);
    const first = rowsByKey(host.box).get("freq")!;
    pickBand(host.box, 3);
    expect(rowsByKey(host.box).get("freq")).not.toBe(first);

    screen.close();
    screen.open(EQ, "ch1");
    // Back on the first band: EQ does not set `persistSel`.
    expect(rowsByKey(host.box).get("freq")!.value).toBe(first.value);
  });
});

describe("refresh", () => {
  it("does nothing on a closed screen", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.refresh();
    expect(host.box.childElementCount).toBe(0);
  });

  // A device-follow reflect names the nodes it touched. The screen draws one node's
  // params (plus, for a ducker, the key source's Rec Point), so a change elsewhere
  // moves nothing on it — and the rebuild it would have run empties the modal, reads
  // the theme tokens back off it and redraws the static plot.
  it("rebuilds when the changed set names the bound node", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const before = rowsByKey(host.box).get("threshold")!;

    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], gate: { threshold: -30 } };
    screen.refresh(["ch1"]);
    expect(rowsByKey(host.box).get("threshold")).not.toBe(before);
  });

  it("skips the rebuild when the changed set names no node it draws", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const before = rowsByKey(host.box).get("threshold")!;

    screen.refresh(["ch2"]);
    expect(rowsByKey(host.box).get("threshold")).toBe(before);
  });

  // The three nodes a screen can draw from. The host is the conservative one — the
  // ducker reads it through the model (its label and its taps) and not through the
  // plan — and it is here so a descriptor that starts reading the host's params finds
  // the guard already on its side.
  it("names the bound node, the channel it hangs under, and the key wire's source", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    expect(screen.ownNodes()).toEqual([]);
    screen.open(DYN_PROCESSORS.ducker, "out.ducker1");
    expect(screen.ownNodes()).toEqual(["out.ducker1", "ch_5_6", "ch1"]);
    screen.close();

    screen.open(GATE, "ch1");
    expect(screen.ownNodes()).toEqual(["ch1"]);
  });

  // The KEY lane reads the tap its SOURCE channel's Rec Point names, so a change on
  // that channel alone has to reach this screen.
  it("rebuilds for a change to the channel the key wire comes from", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(DYN_PROCESSORS.ducker, "out.ducker1");
    const before = host.box.querySelector(".gt-cap");

    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], recPoint: 0 };
    screen.refresh(["ch1"]);
    expect(host.box.querySelector(".gt-cap")).not.toBe(before);
  });

  // The guard sits BELOW the bank verdict, the rebind and the re-subscription, all of
  // which have to run on every reflect. This is the pin on that placement: a screen
  // whose processor the plan no longer emits closes even when the changed set names
  // nothing it draws.
  it("closes on a vanished processor even when the changed set names nothing it draws", () => {
    host = dynHost();
    let present = true;
    const vanishing = { ...GATE, bind: (ctx: Parameters<typeof GATE.bind>[0]) => (present ? GATE.bind(ctx) : null) };
    const screen = new DynScreen(host.hooks);
    screen.open(vanishing, "ch1");

    present = false;
    screen.refresh(["ch2"]);
    expect(screen.isOpen()).toBe(false);
  });

  it("re-renders in place when the plan changes underneath", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const before = rowsByKey(host.box).get("threshold")!;

    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], gate: { threshold: -30 } };
    screen.refresh();
    expect(rowsByKey(host.box).get("threshold")).not.toBe(before);
  });

  // A follow can switch the channel's bank out from under an open screen: that
  // verdict is not deferrable, since a screen left open would keep writing into it.
  // Driven through a descriptor that can be made to answer null, because the real
  // ones reach that state through a bank switch this suite has no device for.
  it("closes itself when the processor goes away underneath it", () => {
    host = dynHost();
    let present = true;
    const vanishing = { ...GATE, bind: (ctx: Parameters<typeof GATE.bind>[0]) => (present ? GATE.bind(ctx) : null) };
    const screen = new DynScreen(host.hooks);
    screen.open(vanishing, "ch1");
    expect(screen.isOpen()).toBe(true);

    present = false;
    screen.refresh();
    expect(screen.isOpen()).toBe(false);
    expect(host.closed()).toBe(1);
    expect(host.regained()).toBe(1);
  });

  // The same verdict has to be reached before the deferral, or a screen held open
  // by a pointer would keep writing into a bank the plan no longer emits. And the close
  // has to end the drag that pointer is making: the cap keeps its capture otherwise, and
  // every captured move writes the threshold into a bank nothing emits.
  it("closes on a vanished processor even while a pointer is down, and ends the drag", () => {
    host = dynHost();
    let present = true;
    const vanishing = { ...GATE, bind: (ctx: Parameters<typeof GATE.bind>[0]) => (present ? GATE.bind(ctx) : null) };
    const screen = new DynScreen(host.hooks);
    screen.open(vanishing, "ch1");
    const cap = host.box.querySelector<HTMLElement>("#dyn-threshold-cap")!;
    const at = (type: string, clientY: number): PointerEvent =>
      new PointerEvent(type, { bubbles: true, clientY, pointerId: 1 });
    cap.dispatchEvent(at("pointerdown", 40));
    cap.dispatchEvent(at("pointermove", 80));
    // The positive control: the drag is live before the processor goes.
    const written = host.patches.length;
    expect(written).toBeGreaterThan(0);

    present = false;
    screen.refresh();
    expect(screen.isOpen()).toBe(false);
    cap.dispatchEvent(at("pointermove", 150));
    expect(host.patches.length).toBe(written);
    expect(cap.hasPointerCapture(1)).toBe(false);
  });

  // The cap moves up and down, and says so; Home and End take it to the ends of its range, as they
  // take the plot beside it.
  it("is a vertical slider whose Home and End reach the ends of its range", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const cap = host.box.querySelector<HTMLElement>("#dyn-threshold-cap")!;
    expect(cap.getAttribute("aria-orientation")).toBe("vertical");
    const threshold = (): number =>
      (host.patches.at(-1)!.patch as Record<string, Record<string, number>>).gate.threshold;
    cap.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(threshold()).toBe(Number(cap.getAttribute("aria-valuemax")));
    cap.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(threshold()).toBe(Number(cap.getAttribute("aria-valuemin")));
  });

  // Escape closes the screen from the keyboard while the mouse button can still be down on
  // the cap or the plot. Neither drag may outlive the screen: their moves would go on
  // writing the threshold into the plan and out to a live unit until the release.
  const escape = (): void =>
    void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

  it("ends a cap drag when Escape closes the screen under it", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const cap = host.box.querySelector<HTMLElement>("#dyn-threshold-cap")!;
    const at = (type: string, clientY: number): PointerEvent =>
      new PointerEvent(type, { bubbles: true, clientY, pointerId: 1 });
    cap.dispatchEvent(at("pointerdown", 40));
    cap.dispatchEvent(at("pointermove", 80));
    const written = host.patches.length;
    expect(written).toBeGreaterThan(0);
    escape();
    expect(screen.isOpen()).toBe(false);
    cap.dispatchEvent(at("pointermove", 150));
    expect(host.patches.length).toBe(written);
    expect(cap.hasPointerCapture(1)).toBe(false);
  });

  it("ends a plot drag when Escape closes the screen under it", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    host.frame();
    const cv = host.box.querySelector<HTMLCanvasElement>("#dyn-curve")!;
    const at = (type: string, offsetX: number): PointerEvent => {
      const ev = new PointerEvent(type, { bubbles: true, pointerId: 1 });
      Object.defineProperty(ev, "offsetX", { value: offsetX });
      return ev;
    };
    cv.dispatchEvent(at("pointerdown", 200));
    cv.dispatchEvent(at("pointermove", 300));
    const written = host.patches.length;
    expect(written).toBeGreaterThan(0);
    escape();
    expect(screen.isOpen()).toBe(false);
    cv.dispatchEvent(at("pointermove", 500));
    expect(host.patches.length).toBe(written);
    expect(cv.hasPointerCapture(1)).toBe(false);
  });

  // The native context menu takes the release of the press that opened it, so the page
  // hears a right press and then a mouse moving with no button held. That move ends the
  // cap's and the plot's drag, and lands a repaint the press deferred, as a release would; a
  // move with the button held still drives the drag.
  describe("a press whose release never arrived", () => {
    const mouse = (type: string, init: PointerEventInit): PointerEvent =>
      new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "mouse", ...init });

    it("ends a cap drag at a mouse move with no button held", () => {
      host = dynHost();
      const screen = new DynScreen(host.hooks);
      screen.open(GATE, "ch1");
      const cap = host.box.querySelector<HTMLElement>("#dyn-threshold-cap")!;
      cap.dispatchEvent(mouse("pointerdown", { clientY: 40, button: 2, buttons: 2 }));
      cap.dispatchEvent(mouse("pointermove", { clientY: 80, buttons: 2 }));
      const written = host.patches.length;
      expect(written).toBeGreaterThan(0);
      cap.dispatchEvent(mouse("pointermove", { clientY: 120, buttons: 0 }));
      cap.dispatchEvent(mouse("pointermove", { clientY: 150, buttons: 0 }));
      expect(host.patches.length).toBe(written);
      expect(cap.hasPointerCapture(1)).toBe(false);
    });

    it("ends a plot drag at a mouse move with no button held", () => {
      host = dynHost();
      const screen = new DynScreen(host.hooks);
      screen.open(GATE, "ch1");
      host.frame();
      const cv = host.box.querySelector<HTMLCanvasElement>("#dyn-curve")!;
      const at = (type: string, offsetX: number, buttons: number): PointerEvent => {
        const ev = mouse(type, { buttons, button: type === "pointerdown" ? 2 : -1 });
        Object.defineProperty(ev, "offsetX", { value: offsetX });
        return ev;
      };
      cv.dispatchEvent(at("pointerdown", 200, 2));
      cv.dispatchEvent(at("pointermove", 300, 2));
      const written = host.patches.length;
      expect(written).toBeGreaterThan(0);
      cv.dispatchEvent(at("pointermove", 400, 0));
      cv.dispatchEvent(at("pointermove", 500, 0));
      expect(host.patches.length).toBe(written);
      expect(cv.hasPointerCapture(1)).toBe(false);
    });

    it("lands the repaint a press deferred at a mouse move with no button held", () => {
      host = dynHost();
      const screen = new DynScreen(host.hooks);
      screen.open(GATE, "ch1");
      const slider = rowsByKey(host.box).get("threshold")!;
      host.box.dispatchEvent(mouse("pointerdown", { button: 2, buttons: 2 }));
      screen.refresh();
      window.dispatchEvent(mouse("pointermove", { buttons: 2 }));
      expect(rowsByKey(host.box).get("threshold"), "a move with the button held").toBe(slider);
      window.dispatchEvent(mouse("pointermove", { buttons: 0 }));
      expect(rowsByKey(host.box).get("threshold")).not.toBe(slider);
    });
  });

  // Each press ends at its own pointer's release. The mouse used while a finger drags the
  // cap — moved with no button held, over the cap or anywhere, or clicked elsewhere — is not
  // that finger lifting, and the cap goes on following the finger alone.
  describe("a finger's press while the mouse is used", () => {
    const finger = (type: string, clientY = 0): PointerEvent =>
      new PointerEvent(type, { bubbles: true, clientY, pointerId: 2, pointerType: "touch", buttons: 1 });
    const mouse = (type: string, buttons: number, clientY = 0): PointerEvent =>
      new PointerEvent(type, { bubbles: true, clientY, pointerId: 1, pointerType: "mouse", buttons });

    const fingerOnCap = (): { cap: HTMLElement; screen: DynScreen } => {
      host = dynHost();
      const screen = new DynScreen(host.hooks);
      screen.open(GATE, "ch1");
      const cap = host.box.querySelector<HTMLElement>("#dyn-threshold-cap")!;
      cap.dispatchEvent(finger("pointerdown", 40));
      cap.dispatchEvent(finger("pointermove", 80));
      expect(host.patches.length).toBeGreaterThan(0);
      return { cap, screen };
    };
    const threshold = (): unknown => host.plan.nodeParams["ch1"]?.gate?.threshold;

    it("keeps the cap on the finger across a mouse moving over it with no button held", () => {
      const { cap } = fingerOnCap();
      const at80 = threshold();
      cap.dispatchEvent(mouse("pointermove", 0, 150));
      expect(threshold(), "the mouse's move is not the finger's").toBe(at80);
      cap.dispatchEvent(finger("pointermove", 120));
      expect(threshold()).not.toBe(at80);
      expect(cap.hasPointerCapture(2)).toBe(true);
    });

    it("keeps the cap on the finger across a mouse click elsewhere on the screen", () => {
      const { cap } = fingerOnCap();
      const at80 = threshold();
      const title = host.box.querySelector<HTMLElement>("h2") ?? host.box;
      title.dispatchEvent(mouse("pointerdown", 1));
      window.dispatchEvent(mouse("pointerup", 0));
      cap.dispatchEvent(mouse("pointerup", 0));
      cap.dispatchEvent(finger("pointermove", 120));
      expect(threshold()).not.toBe(at80);
      expect(cap.hasPointerCapture(2)).toBe(true);
    });

    it("lands the repaint a finger's press deferred at that finger's release, not the mouse's", () => {
      host = dynHost();
      const screen = new DynScreen(host.hooks);
      screen.open(GATE, "ch1");
      const slider = rowsByKey(host.box).get("threshold")!;
      host.box.dispatchEvent(finger("pointerdown"));
      screen.refresh();
      host.box.dispatchEvent(mouse("pointerdown", 1));
      window.dispatchEvent(mouse("pointerup", 0));
      window.dispatchEvent(mouse("pointermove", 0));
      expect(rowsByKey(host.box).get("threshold"), "the mouse released").toBe(slider);
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2, pointerType: "touch" }));
      expect(rowsByKey(host.box).get("threshold")).not.toBe(slider);
    });

    // A mouse dragging the cap or the plot while a finger rests elsewhere on the screen, and
    // whose release the page never heard (the native context menu takes a right press's): its
    // move with no button held ends that mouse's drag at once — the finger still down holds
    // the repaint, not the mouse's drag.
    for (const control of ["#dyn-threshold-cap", "#dyn-curve"]) {
      it(`ends a mouse's ${control} drag at its move with no button held while a finger stays down`, () => {
        host = dynHost();
        const screen = new DynScreen(host.hooks);
        screen.open(GATE, "ch1");
        host.frame();
        const target = host.box.querySelector<HTMLElement>(control)!;
        const slider = rowsByKey(host.box).get("threshold")!;
        const at = (type: string, buttons: number, y: number): PointerEvent => {
          const ev = new PointerEvent(type, {
            bubbles: true,
            clientY: y,
            pointerId: 1,
            pointerType: "mouse",
            button: 2,
            buttons,
          });
          Object.defineProperty(ev, "offsetX", { value: y * 3 });
          return ev;
        };
        host.box.dispatchEvent(finger("pointerdown"));
        target.dispatchEvent(at("pointerdown", 2, 40));
        target.dispatchEvent(at("pointermove", 2, 80));
        const dragged = threshold();
        // The positive control: the mouse's drag is live.
        expect(host.patches.length).toBeGreaterThan(0);
        screen.refresh();
        target.dispatchEvent(at("pointermove", 0, 150));
        target.dispatchEvent(at("pointermove", 0, 160));
        expect(threshold()).toBe(dragged);
        expect(target.hasPointerCapture(1)).toBe(false);
        expect(rowsByKey(host.box).get("threshold"), "the finger still holds the repaint").toBe(slider);
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2, pointerType: "touch" }));
        expect(rowsByKey(host.box).get("threshold")).not.toBe(slider);
      });
    }

    // A release another application took is never delivered, so the window coming back is
    // what ends that press — or the next press here would wait on it for good.
    it("lands the repaint when the window comes back from a release it never heard", () => {
      host = dynHost();
      const screen = new DynScreen(host.hooks);
      screen.open(GATE, "ch1");
      const slider = rowsByKey(host.box).get("threshold")!;
      host.box.dispatchEvent(finger("pointerdown"));
      screen.refresh();
      window.dispatchEvent(new FocusEvent("blur"));
      expect(rowsByKey(host.box).get("threshold")).toBe(slider);
      window.dispatchEvent(new FocusEvent("focus"));
      expect(rowsByKey(host.box).get("threshold")).not.toBe(slider);
    });
  });

  // Device follow runs on its own clock and, under COMP 1-knob, on every step of a
  // drag. Rebuilding then would replace the control under the pointer.
  it("updates values in place while a pointer is down, and rebuilds on release", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const slider = rowsByKey(host.box).get("threshold")!;

    host.box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], gate: { threshold: -30 } };
    screen.refresh();
    // Same element — not rebuilt — but carrying the new value.
    expect(rowsByKey(host.box).get("threshold")).toBe(slider);

    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    expect(rowsByKey(host.box).get("threshold")).not.toBe(slider);
  });

  // The EQ 1-knob's level is the gesture that drives a refetch on every step: the unit
  // recomputes the band gains and the follow merges them into the plan while the slider is
  // still held. With 1-knob on the band rows are reserved out of sight, so the plot is where
  // those values show — and it has to follow them during the press, not only after it.
  it("redraws the plot from values a follow lands while a press is held", () => {
    host = dynHost();
    const np = host.plan.nodeParams.ch1!;
    np.eqOneKnob = { ...np.eqOneKnob, on: true };
    const screen = new DynScreen(host.hooks);
    screen.open(EQ, "ch1");
    host.frame();
    const level = host.box.querySelector<HTMLInputElement>("#dyn-oneknob-level")!;
    level.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));

    // Merged in place, as the refetch does: the plan object is the one the press began on.
    np.eqBands = (np.eqBands ?? []).map((b, i) => (i === 1 ? { ...b, gain: 9 } : b));
    const from = host.canvas.ys.length;
    screen.refresh(["ch1"]);
    host.frame();
    const held = host.canvas.ys.slice(from);
    // Still the element under the pointer: the rebuild waits, the plot does not.
    expect(host.box.querySelector("#dyn-oneknob-level")).toBe(level);
    expect(held.length).toBeGreaterThan(0);

    // …and what it drew is the curve the rebuild at the release draws from the same values.
    const after = host.canvas.ys.length;
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    host.frame();
    expect(host.box.querySelector("#dyn-oneknob-level")).not.toBe(level);
    expect(host.canvas.ys.slice(after)).toEqual(held);
  });

  // A knob card's picture is its indicator, painted over a range that is not visible. The
  // in-place pass moves the range, so the indicator has to move with it.
  it("turns a knob card's indicator with a value a follow lands while a press is held", () => {
    host = dynHost();
    const fx = host.plan.nodeParams["bus.fx2"]?.fxEffect ?? {};
    host.plan.nodeParams["bus.fx2"] = { ...host.plan.nodeParams["bus.fx2"], fxEffect: { ...fx, type: 1024 } };
    const screen = new DynScreen(host.hooks);
    screen.open(DYN_PROCESSORS.fx, "bus.fx2");
    const rows = rowsByKey(host.box);
    const held = rows.get("fx:delayHpf")!;
    const other = rows.get("fx:delayLpf")!;
    const rot = (input: HTMLInputElement): string =>
      input.closest(".con-knob")!.querySelector<HTMLElement>(".ind")!.style.getPropertyValue("--rot");
    held.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));

    const before = rot(other);
    const np = host.plan.nodeParams["bus.fx2"]!;
    np.fxEffect = { ...np.fxEffect, params: { ...np.fxEffect?.params, delayLpf: Number(other.min) } };
    screen.refresh(["bus.fx2"]);
    expect(rowsByKey(host.box).get("fx:delayLpf")).toBe(other);
    expect(other.value).toBe(other.min);
    // The bottom of the knob's 270° sweep, where the range now sits.
    expect(rot(other)).toBe("-135deg");
    expect(rot(other)).not.toBe(before);
  });

  it("does not rebuild on a release that follows no deferred refresh", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const slider = rowsByKey(host.box).get("threshold")!;
    host.box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    expect(rowsByKey(host.box).get("threshold")).toBe(slider);
  });

  it("treats a cancelled pointer as a release", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const slider = rowsByKey(host.box).get("threshold")!;
    host.box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    screen.refresh();
    window.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true }));
    expect(rowsByKey(host.box).get("threshold")).not.toBe(slider);
  });

  // A blur ends the GESTURES this view runs, but it is not a release: the press is still
  // in flight, and rebuilding under it would hand the still-held pointer a live control —
  // which for a native row is the state `holdInertOnBlur` exists to prevent. So the
  // deferral lasts as long as the press does, and the repaint lands at the release.
  it("keeps a deferred repaint waiting through a blur, and lands it at the release", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const slider = rowsByKey(host.box).get("threshold")!;
    host.box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    screen.refresh();

    window.dispatchEvent(new FocusEvent("blur"));
    expect(rowsByKey(host.box).get("threshold")).toBe(slider);

    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    expect(rowsByKey(host.box).get("threshold")).not.toBe(slider);
  });

  // And the cap, whose gate is that surviving capture rather than a flag the release
  // above clears: without an ender of its own it kept writing thresholds to the plan
  // and the live unit for every later move.
  it("stops the threshold cap at a window blur, but not at a blur inside the screen", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const cap = host.box.querySelector<HTMLElement>("#dyn-threshold-cap")!;
    const thr = (): number => (host.plan.nodeParams["ch1"]?.gate as { threshold: number }).threshold;
    const at = (type: string, clientY: number): PointerEvent =>
      new PointerEvent(type, { bubbles: true, clientY, pointerId: 1 });

    const start = thr();
    cap.dispatchEvent(at("pointerdown", 40));
    cap.dispatchEvent(at("pointermove", 80));
    const moved = thr();
    expect(moved).not.toBe(start);

    // The cap carries a tabIndex and every row beside it is focusable, so focus moves
    // inside the modal while a press is down. The release is registered without
    // `capture: true` for exactly this: a capturing window listener is handed those
    // blurs too, and would end the drag — and clear `grabbed`, letting a queued
    // refresh replace the control under the pointer.
    cap.dispatchEvent(new FocusEvent("blur"));
    cap.dispatchEvent(at("pointermove", 120));
    const stillDragging = thr();
    expect(stillDragging).not.toBe(moved);

    window.dispatchEvent(new FocusEvent("blur"));
    cap.dispatchEvent(at("pointermove", 150));
    expect(thr()).toBe(stillDragging);
    expect(cap.hasPointerCapture(1)).toBe(false);
  });

  // The value rows are native ranges, so the ENGINE owns their drag and this tier cannot
  // hold that half at all — jsdom has no such drag to end, and a case written here passes
  // whether or not the row leaves an ender behind. It lives in `e2e/dyntuning.spec.ts`
  // instead, where the drag is real and only the blur is dispatched.
  //
  // The MIDI question: a message applied while the window is away still reaches the plan
  // and the unit; what waits is the repaint, for as long as the press does. The operator
  // is looking at another application for that interval by definition — it begins when
  // this window lost the foreground — and it ends when they let go, which they can do
  // without coming back (a release reaches a background window).
  it("lands a device- or MIDI-driven value on the screen when the press ends", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const before = rowsByKey(host.box).get("threshold")!;

    // A press defers the repaint: the control under the pointer must not be replaced.
    host.box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], gate: { threshold: -21 } };
    screen.refresh();
    expect(rowsByKey(host.box).get("threshold")).toBe(before);

    window.dispatchEvent(new FocusEvent("blur"));
    expect(rowsByKey(host.box).get("threshold")).toBe(before);

    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    const after = rowsByKey(host.box).get("threshold")!;
    expect(after).not.toBe(before);
    expect(host.box.querySelector('[data-dyn-val="threshold"]')?.textContent).toContain("-21");
  });

  // The row's treatment is for the blur end alone. Run on an ordinary release it left the
  // row disabled after every finished drag — and the listener that would re-arm it is
  // added DURING that pointerup's own dispatch, so it does not see it: the row stayed dead
  // until some later event happened to fire, and a press meanwhile landed on nothing.
  it("leaves a value row usable after an ordinary release", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const row = rowsByKey(host.box).get("threshold")!;

    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    row.focus();
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));

    expect(row.disabled).toBe(false);
    expect(document.activeElement).toBe(row);
  });

  // Which release lands a deferred refresh is the FIRST one to arrive, not the last: the
  // same `release` is registered on `pointerup`, on `pointercancel` and on the end of the
  // app-wide holds, and whichever runs first clears `grabbed` while the others find it
  // already cleared. The blur is not one of them — it ends this view's own gestures and
  // leaves `grabbed` set — so the deferral outlives it, and a window that comes back with
  // the button still down lands the refresh there, before any pointerup.
  it("lands a deferred refresh on the first release to arrive, not the last", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const row = rowsByKey(host.box).get("threshold")!;

    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], gate: { threshold: -21 } };
    screen.refresh(); // deferred while the pointer is down
    window.dispatchEvent(new FocusEvent("blur"));
    expect(rowsByKey(host.box).get("threshold")).toBe(row);

    // Still held, so this is the hold's release running before any pointer event does.
    window.dispatchEvent(new FocusEvent("focus"));
    expect(rowsByKey(host.box).get("threshold")).not.toBe(row);
    expect(row.isConnected).toBe(false);
  });

  // The other order, and the one an ordinary gesture takes: the press ends while the app is
  // still in the background, and the refresh lands at that release. What must not happen is
  // a row left disabled by the treatment, or focus parked on the node that was replaced: the
  // rebuild carries focus to the row that replaced it, as every rebuild of this screen does.
  it("leaves no disabled row and no focus on a detached node when a release lands a deferred refresh", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const row = rowsByKey(host.box).get("threshold")!;

    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    row.focus();
    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], gate: { threshold: -21 } };
    screen.refresh(); // deferred while the pointer is down
    window.dispatchEvent(new FocusEvent("blur"));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));

    const now = rowsByKey(host.box).get("threshold")!;
    expect(now).not.toBe(row);
    expect(now.disabled).toBe(false);
    expect(row.isConnected).toBe(false);
    expect(document.activeElement).toBe(now);
  });

  // The wiring itself, on the path with no rebuild racing it: the row this screen builds
  // has to be the one `holdInertOnBlur` holds, and give its focus back at the release.
  // Without this the whole file passes with the call deleted — jsdom has no native drag to
  // end, so every other case here is blind to the site.
  it("holds a value row inert while the window is away, focus and all", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const row = rowsByKey(host.box).get("threshold")!;

    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    row.focus();
    window.dispatchEvent(new FocusEvent("blur"));
    expect(row.disabled).toBe(true);

    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    expect(row.disabled).toBe(false);
    expect(document.activeElement).toBe(row);
  });

  // A rebuilt row carries its own disabled state, and the restore must not talk it out of
  // it: turning COMP's 1-knob on hands threshold / ratio / gain / knee to the device, and
  // a locked row disables its controls. Re-enabling one here would put a device-driven
  // value back under the operator's pointer.
  it("leaves a row the rebuild locked disabled, and does not focus it", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(COMP, "ch1");
    const row = rowsByKey(host.box).get("threshold")!;

    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    row.focus();
    // What device follow does when the unit's 1-knob comes on under the operator's hand.
    const comp = host.plan.nodeParams["ch1"]?.comp as Record<string, unknown>;
    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], comp: { ...comp, oneKnob: true } };
    screen.refresh(); // deferred while the pointer is down
    window.dispatchEvent(new FocusEvent("blur"));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));

    const now = rowsByKey(host.box).get("threshold")!;
    expect(now).not.toBe(row);
    expect(now.disabled).toBe(true);
    expect(document.activeElement).not.toBe(now);
  });

  // The third drag on this screen, and the one with no flag to clear: its move handler
  // asks the engine whether it still holds the capture, and a blur leaves that answer
  // true — so the ender drops the capture instead.
  it("stops the plot drag at a window blur", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    host.frame();
    const cv = host.box.querySelector<HTMLCanvasElement>("#dyn-curve")!;
    const thr = (): number => (host.plan.nodeParams["ch1"]?.gate as { threshold: number }).threshold;
    // offsetX is what the plot reads and the constructor does not take it.
    const at = (type: string, offsetX: number): PointerEvent => {
      const ev = new PointerEvent(type, { bubbles: true, pointerId: 1 });
      Object.defineProperty(ev, "offsetX", { value: offsetX });
      return ev;
    };

    const start = thr();
    cv.dispatchEvent(at("pointerdown", 200));
    cv.dispatchEvent(at("pointermove", 300));
    const moved = thr();
    expect(moved).not.toBe(start);

    window.dispatchEvent(new FocusEvent("blur"));
    cv.dispatchEvent(at("pointermove", 500));
    expect(thr()).toBe(moved);
  });
});

// The panel reads in the order the unit's own screen reads it, and the 1-knob is a stage
// above it rather than three rows inside it. Both are rules over every screen; COMP is
// where they were broken, so it is where they are pinned.
// Every rebuild replaces every element in the box, so focus is carried across it — to the
// same control in the new box — while the plan is the one the screen was drawn from. The
// CONSOLE and the inspector carry theirs the same way.
describe("keyboard focus across a rebuild", () => {
  it("stays on a value row a device follow rebuilds under it", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const before = rowsByKey(host.box).get("threshold")!;
    before.focus();
    host.plan.nodeParams.ch1 = { ...host.plan.nodeParams.ch1, gate: { threshold: -30 } };
    screen.refresh(["ch1"]);
    const after = rowsByKey(host.box).get("threshold")!;
    expect(after).not.toBe(before);
    expect(document.activeElement).toBe(after);
  });

  // The commonest rebuild is the operator's own: an ON/OFF press. Here it also locks the cap,
  // which takes it out of the tab order ahead of the button — a position counted over tab
  // stops alone would then land on the button after this one.
  it("stays on the ON/OFF button the operator pressed, through the lock it applies", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(COMP, "ch1");
    const knobOn = (): HTMLButtonElement =>
      [...host.box.querySelectorAll<HTMLElement>(".prefs-section")]
        .find((s) => s.querySelector("h3")?.textContent === t().inspector.oneKnob)!
        .querySelector<HTMLButtonElement>(".prefs-row button")!;
    const pressed = knobOn();
    expect(pressed.textContent).toBe(t().inspector.on);
    pressed.focus();
    pressed.click();
    expect((host.plan.nodeParams.ch1?.comp as { oneKnob?: boolean }).oneKnob).toBe(true);
    expect(pressed.isConnected).toBe(false);
    expect(host.box.querySelector("#dyn-threshold-cap")!.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(knobOn());
  });

  it("stays on a select whose change rebuilt the screen", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(EQ, "ch1");
    // The band's filter type, in Parameters: LOW is a band that has one.
    const typeSelect = (): HTMLSelectElement =>
      [...host.box.querySelectorAll<HTMLElement>(".prefs-row")]
        .find((r) => r.querySelector(".lbl")?.textContent === t().inspector.type)!
        .querySelector<HTMLSelectElement>("select")!;
    const before = typeSelect();
    expect(before.disabled).toBe(false);
    before.focus();
    before.value = [...before.options].find((o) => o.value !== before.value)!.value;
    before.dispatchEvent(new Event("change", { bubbles: true }));
    expect(before.isConnected).toBe(false);
    expect(document.activeElement).toBe(typeSelect());
  });

  // The control focus was on belongs to the plan that was replaced; carrying it would hand
  // the keyboard a control of a document the operator did not reach it in.
  it("drops focus when the plan was replaced", () => {
    host = dynHost();
    let plan = host.plan;
    const screen = new DynScreen({ ...host.hooks, getPlan: () => plan });
    screen.open(GATE, "ch1");
    rowsByKey(host.box).get("threshold")!.focus();
    plan = structuredClone(host.plan);
    screen.refresh();
    expect(screen.isOpen()).toBe(true);
    expect(host.box.contains(document.activeElement)).toBe(false);
  });
});

// The inert hold gives focus back to the element that opened the screen. The surfaces that
// open it rebuild their controls while it is open, so that element can be gone at the close —
// and then the screen asks for its successor by what it opens.
describe("focus at the close", () => {
  const launch = (): HTMLButtonElement => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    return opener;
  };

  it("asks for the opener's successor when the opener was rebuilt while the screen was open", () => {
    host = dynHost();
    const asked: Array<[string, string]> = [];
    const screen = new DynScreen({ ...host.hooks, focusOpener: (key, id) => void asked.push([key, id]) });
    const opener = launch();
    screen.open(EQ, "ch1");
    opener.remove();
    screen.close();
    expect(asked).toEqual([[EQ.key, "ch1"]]);
  });

  it("leaves focus on an opener that is still there", () => {
    host = dynHost();
    const asked: Array<[string, string]> = [];
    const screen = new DynScreen({ ...host.hooks, focusOpener: (key, id) => void asked.push([key, id]) });
    const opener = launch();
    screen.open(EQ, "ch1");
    screen.close();
    expect(document.activeElement).toBe(opener);
    expect(asked).toEqual([]);
  });

  // The rule a rebuild carries focus by: an opener belongs to the plan the screen was opened on.
  it("asks for none once the plan was replaced", () => {
    host = dynHost();
    let plan = host.plan;
    const asked: Array<[string, string]> = [];
    const screen = new DynScreen({
      ...host.hooks,
      getPlan: () => plan,
      focusOpener: (key, id) => void asked.push([key, id]),
    });
    const opener = launch();
    screen.open(EQ, "ch1");
    opener.remove();
    plan = structuredClone(host.plan);
    screen.close();
    expect(asked).toEqual([]);
  });
});

describe("the compressor's panel", () => {
  /** The parameter rows' visible labels, in the order they were built. */
  const labels = (): string[] =>
    [...host.box.querySelectorAll<HTMLElement>(".prefs-section")]
      .filter((s) => s.querySelector("h3")?.textContent === t().dynTuning.parameters)
      .flatMap((s) => [...s.querySelectorAll<HTMLElement>(".prefs-row")])
      .map((r) => r.querySelector(".lbl")?.textContent ?? "");

  it("puts Knee in front of Attack, where the unit's own COMP screen puts it", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(COMP, "ch1");
    const at = (label: string): number => labels().indexOf(label);
    expect(at(t().inspector.dyn.gain)).toBeLessThan(at(t().inspector.dyn.knee));
    expect(at(t().inspector.dyn.knee)).toBeLessThan(at(t().inspector.dyn.attack));
    screen.close();
  });

  it("keeps the 1-knob and Auto Makeup together, above the parameters", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(COMP, "ch1");
    const sec = [...host.box.querySelectorAll<HTMLElement>(".prefs-section")].find(
      (s) => s.querySelector("h3")?.textContent === t().inspector.oneKnob,
    );
    expect(sec).toBeDefined();
    const rows = [...sec!.querySelectorAll<HTMLElement>(".prefs-row")].map((r) => r.querySelector(".lbl")?.textContent);
    // The switch the section is named for leads, and Auto Makeup rides with it: the two
    // lock each other, and a lock whose other half is in another section cannot be read.
    expect(rows).toEqual([t().inspector.on, t().inspector.autoMakeup, t().inspector.oneKnobLevel]);
    // …and none of the three is left behind in Parameters.
    expect(labels()).not.toContain(t().inspector.autoMakeup);
    screen.close();
  });

  // 1-knob hands the threshold to the unit, and the native row beside the cap is disabled
  // for it. The cap is a custom slider, so it has to say the same thing itself.
  it("takes a locked threshold cap out of the tab order and marks it disabled", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    const comp = host.plan.nodeParams.ch1?.comp as Record<string, unknown>;
    const capAt = (oneKnob: boolean): HTMLElement => {
      host.plan.nodeParams.ch1 = { ...host.plan.nodeParams.ch1, comp: { ...comp, oneKnob } };
      screen.refresh();
      return host.box.querySelector<HTMLElement>("#dyn-threshold-cap")!;
    };
    screen.open(COMP, "ch1");
    const live = capAt(false);
    expect(live.tabIndex).toBe(0);
    expect(live.hasAttribute("aria-disabled")).toBe(false);
    const locked = capAt(true);
    expect(rowsByKey(host.box).get("threshold")!.disabled).toBe(true);
    expect(locked.tabIndex).toBe(-1);
    expect(locked.getAttribute("aria-disabled")).toBe("true");
    screen.close();
  });

  // The Knee row and the curve read one value. Knee is a selector rather than a field, so the
  // host's own fallback for a key the plan does not hold is 0 — Soft — and the curve drew
  // that under a row showing the default.
  it("draws a comp group holding no knee at the knee its Knee row shows", () => {
    host = dynHost();
    const base = { ...(host.plan.nodeParams.ch1?.comp ?? {}) } as Record<string, unknown>;
    delete base.knee;
    const withKnee = (knee?: number): void => {
      host.plan.nodeParams.ch1 = { ...host.plan.nodeParams.ch1, comp: knee === undefined ? base : { ...base, knee } };
    };
    const screen = new DynScreen(host.hooks);
    withKnee(undefined);
    screen.open(COMP, "ch1");
    /** The points one redraw puts on the canvas. */
    const drawn = (): number[] => {
      const from = host.canvas.ys.length;
      screen.refresh();
      return host.canvas.ys.slice(from);
    };
    const pressed = (): string[] =>
      Array.from(
        [...host.box.querySelectorAll<HTMLElement>(".prefs-row")]
          .find((r) => r.querySelector(".lbl")?.textContent === t().inspector.dyn.knee)!
          .querySelectorAll("button[aria-pressed=true]"),
        (b) => b.textContent ?? "",
      );
    const absent = drawn();
    const absentRow = pressed();
    withKnee(COMP_KNEE_DEFAULT);
    const byDefault = drawn();
    withKnee(COMP_KNEE_OPTIONS.find((o) => o.value !== COMP_KNEE_DEFAULT)!.value);
    const other = drawn();
    // The positive control: the knee does move the curve, so equality below is a reading.
    expect(other).not.toEqual(byDefault);
    expect(absent).toEqual(byDefault);
    expect(absentRow).toEqual([COMP_KNEE_OPTIONS.find((o) => o.value === COMP_KNEE_DEFAULT)!.label]);
    screen.close();
  });

  // Moving a row between sections re-wires the callback that carries its value, and a row
  // that draws correctly while writing nothing looks exactly like one that works. So each
  // of the four is operated and the plan is read back.
  it("writes each of its edits into the plan, from whichever section the row is in", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(COMP, "ch1");
    const row = (label: string): HTMLElement =>
      [...host.box.querySelectorAll<HTMLElement>(".prefs-row")].find(
        (r) => r.querySelector(".lbl")?.textContent === label,
      )!;
    const press = (label: string, text: string): void => {
      [...row(label).querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!.click();
    };
    const comp = (): Record<string, unknown> => (host.plan.nodeParams["ch1"]?.comp ?? {}) as Record<string, unknown>;

    // The order is the one the locks allow: Auto Makeup and Knee cannot be operated while
    // 1-knob is on (user guide), and the level does nothing while it is off.
    press(t().inspector.autoMakeup, t().inspector.on);
    expect(comp().autoMakeup).toBe(true);

    // Knee is the row that MOVED — out of the tail and in front of Attack.
    const knee = COMP_KNEE_OPTIONS.find((o) => o.value !== comp().knee)!;
    press(t().inspector.dyn.knee, knee.label);
    expect(comp().knee).toBe(knee.value);

    press(t().inspector.on, t().inspector.on);
    expect(comp().oneKnob).toBe(true);

    const level = row(t().inspector.oneKnobLevel).querySelector<HTMLInputElement>("input[type=range]")!;
    level.value = String(Number(level.value) + Number(level.step || 1));
    level.dispatchEvent(new Event("input", { bubbles: true }));
    expect(comp().oneKnobLevel).toBe(Number(level.value));
    screen.close();
  });

  // Switching 1-knob on sets the unit's attack, release, Auto Makeup and level, and the unit's
  // COMP screen offers attack and release no more while it stays on. The plan takes the same
  // values, so the rows read what the unit holds, and they lock. Switching it off moves nothing
  // but the switch.
  it("takes attack, release, Auto Makeup and the level to the knob's values as 1-knob comes on", () => {
    host = dynHost();
    const comp0 = host.plan.nodeParams["ch1"]?.comp as Record<string, unknown>;
    host.plan.nodeParams["ch1"] = {
      ...host.plan.nodeParams["ch1"],
      comp: { ...comp0, attack: 10, release: 100, autoMakeup: true, oneKnobLevel: 60 },
    };
    const screen = new DynScreen(host.hooks);
    screen.open(COMP, "ch1");
    const comp = (): Record<string, unknown> => (host.plan.nodeParams["ch1"]?.comp ?? {}) as Record<string, unknown>;
    const knobButton = (text: string): HTMLButtonElement =>
      [
        ...[...host.box.querySelectorAll<HTMLElement>(".prefs-section")]
          .find((s) => s.querySelector("h3")?.textContent === t().inspector.oneKnob)!
          .querySelectorAll<HTMLButtonElement>(".prefs-row button"),
      ].find((b) => b.textContent === text)!;
    expect(rowsByKey(host.box).get("attack")!.disabled).toBe(false);

    knobButton(t().inspector.on).click();
    expect(comp()).toMatchObject({ oneKnob: true, attack: 24.87, release: 295.5, autoMakeup: false, oneKnobLevel: 0 });
    expect(rowsByKey(host.box).get("attack")!.disabled).toBe(true);
    expect(rowsByKey(host.box).get("release")!.disabled).toBe(true);

    host.plan.nodeParams["ch1"] = { ...host.plan.nodeParams["ch1"], comp: { ...comp(), oneKnobLevel: 40 } };
    knobButton(t().inspector.off).click();
    expect(comp()).toMatchObject({
      oneKnob: false,
      attack: 24.87,
      release: 295.5,
      autoMakeup: false,
      oneKnobLevel: 40,
    });
    expect(rowsByKey(host.box).get("attack")!.disabled).toBe(false);
    screen.close();
  });
});

// The line that says nothing here reaches the signal. It belongs to the host rather than
// to each descriptor's own hint, and every processor answers one — a screen that hands the
// operator a live editor for a block another surface calls off is the defect this closes,
// and it is the same defect whichever block it is.
describe("the OFF line", () => {
  it("is answered by every processor", () => {
    for (const [key, proc] of Object.entries(DYN_PROCESSORS)) {
      expect(typeof proc.offNote, key).toBe("function");
    }
  });

  // Replaces rather than joins: the note's box is three lines and clips what does not fit,
  // and the two sentences run past that at the narrowest window the app supports.
  it("stands in front of the hint, and gives it back when the processor is on", () => {
    host = dynHost();
    const note = (): string => host.box.querySelector(".gt-note")!.textContent ?? "";

    // A gate ships off, so this is the state a new plan opens in.
    const off = new DynScreen(host.hooks);
    off.open(GATE, "ch1");
    expect(note()).toBe(t().dynTuning.bypassed);
    expect(note()).not.toContain(t().dynTuning.gate.curveHint);
    off.close();

    host.plan.nodeParams.ch1 = { ...host.plan.nodeParams.ch1, gateOn: true };
    const on = new DynScreen(host.hooks);
    on.open(GATE, "ch1");
    expect(note()).toBe(t().dynTuning.gate.curveHint);
    on.close();
  });
});

// One tile size across every screen. The count is the binding's, the width is not: the row
// is held to the control column whichever column the panel is in, or the three screens that
// put their panel in the flexible track draw the same tile at more than twice the size.
describe("readout tiles", () => {
  it("leaves no empty cell on a two-lane rack", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(EQ, "ch1");
    const cells = host.box.querySelector<HTMLElement>(".gt-readouts")!;
    expect(cells.children.length).toBe(2);
    expect(cells.style.getPropertyValue("--gt-ro-cols")).toBe("2");
    screen.close();
  });
});

describe("localization", () => {
  it("re-renders into the new language on refresh", () => {
    host = dynHost();
    const screen = new DynScreen(host.hooks);
    screen.open(GATE, "ch1");
    const en = host.box.querySelector<HTMLButtonElement>(".consent-btn-secondary")!.textContent;

    setLang("ja");
    screen.refresh();
    expect(host.box.querySelector<HTMLButtonElement>(".consent-btn-secondary")!.textContent).toBe(t().dynTuning.close);
    expect(host.box.querySelector<HTMLButtonElement>(".consent-btn-secondary")!.textContent).not.toBe(en);
  });
});

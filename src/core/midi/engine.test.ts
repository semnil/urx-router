import { describe, it, expect, beforeEach } from "vitest";
import { getModel } from "../../models";
import { defaultPlan } from "../../models/initial-state";
import { ensureFixedConnections } from "../plan";
import { bindControl, type ControlRefusal } from "./controls";
import { MidiEngine } from "./engine";
import type { MidiAddr, MidiMapping } from "./mapping";
import { encodeCc, encodeNote, encodePitchBend } from "./message";
import { fake, type Fake } from "./fake-control.test-util";

let controls: Map<string, Fake>;
let applied: string[];
/** What applying one control does to OTHERS. The real funnel mirrors an edit onto a linked
 *  partner, and that partner may itself be a member of the same gang — which is the state a
 *  later member would read if targets were decided one at a time. Null unless a case sets it. */
let onApplied: ((id: string) => void) | null;
let sent: number[][];
let learned: MidiAddr[];
let pendingCount: number;
let clock: number;
let gateReason: string | null;
let refusals: string[];
let engine: MidiEngine;

beforeEach(() => {
  controls = new Map();
  applied = [];
  onApplied = null;
  sent = [];
  learned = [];
  pendingCount = 0;
  clock = 0;
  gateReason = null;
  refusals = [];
  engine = new MidiEngine({
    resolve: (id) => controls.get(id) ?? null,
    applied: (c) => {
      applied.push(c.id);
      onApplied?.(c.id);
    },
    gate: () => gateReason,
    refused: (reason) => refusals.push(reason),
    send: (bytes) => sent.push(bytes),
    learned: (addr) => learned.push(addr),
    learnPending: () => pendingCount++,
    now: () => clock,
  });
});

const map = (control: string, addr: MidiAddr, mode: MidiMapping["mode"] = "absolute"): void => {
  engine.setMappings([...engine.getMappings(), { control, addr, mode }]);
};

describe("incoming application", () => {
  it("applies an absolute CC normalized onto the control", () => {
    const c = fake("ch1/level", "continuous");
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 });
    engine.onMessage(encodeCc(0, 7, 127));
    expect(c.value).toBe(1);
    expect(applied).toEqual(["ch1/level"]);
    // snapped no-op: same detent again → no second applied
    engine.onMessage(encodeCc(0, 7, 127));
    expect(applied).toEqual(["ch1/level"]);
  });

  it("ignores unmapped addresses and stale mappings", () => {
    map("gone/level", { type: "cc", channel: 0, controller: 7 });
    engine.onMessage(encodeCc(0, 7, 64)); // resolves to null — must not throw
    engine.onMessage(encodeCc(0, 8, 64)); // unmapped controller
    expect(applied).toEqual([]);
  });

  it("swallows edits on a device-locked control", () => {
    const c = fake("ch1/level", "continuous");
    c.locked = true;
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 });
    engine.onMessage(encodeCc(0, 7, 127));
    expect(c.value).toBe(0);
    expect(applied).toEqual([]);
  });

  it("edge mode flips on each on-value; the release is ignored", () => {
    const c = fake("ch1/mute", "toggle");
    controls.set(c.id, c);
    map(c.id, { type: "note", channel: 0, note: 60 });
    engine.onMessage(encodeNote(0, 60, true));
    expect(c.value).toBe(1);
    engine.onMessage(encodeNote(0, 60, false)); // release: ignored, no re-toggle
    expect(c.value).toBe(1);
    engine.onMessage(encodeNote(0, 60, true));
    expect(c.value).toBe(0);

    const d = fake("ch2/mute", "toggle");
    controls.set(d.id, d);
    map(d.id, { type: "cc", channel: 0, controller: 20 });
    engine.onMessage(encodeCc(0, 20, 127)); // on → toggle
    expect(d.value).toBe(1);
    // A button that sends a fixed on-value per press with no release-to-0 between
    // (e.g. a Stream Deck "Push" set to 127 only) must flip on every press, not
    // just the first — no rising-edge requirement.
    engine.onMessage(encodeCc(0, 20, 127)); // on again → toggle back
    expect(d.value).toBe(0);
    engine.onMessage(encodeCc(0, 20, 127)); // and again
    expect(d.value).toBe(1);
    engine.onMessage(encodeCc(0, 20, 0)); // release (< 64) → ignored
    expect(d.value).toBe(1);
  });

  it("state-mode toggles follow an alternating one-message-per-press sender (Stream Deck style)", () => {
    // Regression for the Stream Deck MIDI plugin's toggle buttons: one CC per
    // press, alternating 127 / 0 — edge mode misses every second press, so a
    // per-mapping "state" behavior applies the value as the state instead.
    const c = fake("ch1/mute", "toggle");
    controls.set(c.id, c);
    engine.setMappings([
      { control: c.id, addr: { type: "cc", channel: 0, controller: 20 }, mode: "absolute", button: "state" },
    ]);
    const seen: number[] = [];
    for (const value of [127, 0, 127, 0, 127]) {
      engine.onMessage(encodeCc(0, 20, value));
      seen.push(c.value);
    }
    seen.forEach((v, i) => expect(v).toBe(i % 2 === 0 ? 1 : 0)); // every press responds
    expect(applied.length).toBe(5);
    engine.onMessage(encodeCc(0, 20, 127)); // same state again → no-op, not dirty
    expect(applied.length).toBe(5);

    // A note binding in state mode acts as "on while held".
    const n = fake("ch2/mute", "toggle");
    controls.set(n.id, n);
    engine.setMappings([
      { control: n.id, addr: { type: "note", channel: 0, note: 60 }, mode: "absolute", button: "state" },
    ]);
    engine.onMessage(encodeNote(0, 60, true));
    expect(n.value).toBe(1);
    engine.onMessage(encodeNote(0, 60, false));
    expect(n.value).toBe(0);
  });

  // A held pass (the output side shut until a Live-sync readback settles) still owes the
  // receive side its bookkeeping: the plan value moved, so a non-motorized fader no
  // longer matches it and has to pick it up again. Skipping the pass entirely left the
  // engagement standing, and the next twitch of the physical control tracked from
  // wherever it stood and pulled the plan with it.
  it("un-engages pickup on a held pass, with nothing on the wire", () => {
    const c = fake("ch1/level", "continuous", 0.5);
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 }, "pickup");
    engine.onMessage(encodeCc(0, 7, 64)); // within the window of 0.5 → engaged
    engine.onMessage(encodeCc(0, 7, 127)); // tracks
    expect(c.value).toBe(1);

    c.value = 0.2; // the plan moves from somewhere else (a console edit, device follow)
    sent.length = 0;
    clock += 400; // past RECENT_MS: an address still being swept defers its whole pass
    engine.feedback(false, false);
    expect(sent).toEqual([]);

    // Not engaged any more: a value neither near nor crossing 0.2 is swallowed.
    engine.onMessage(encodeCc(0, 7, 120));
    expect(c.value).toBe(0.2);
  });

  // The other half of the same rule: a held pass must not touch a binding whose plan
  // value did NOT move. Deciding that from the sent cache — which a held pass never
  // writes — deleted every address on every pass, and with it the crossing state a
  // pickup binding seeds on its first swallowed message: the operator's sweep then
  // reached the plan value and was swallowed as though it had never started.
  it("leaves an unmoved address' pickup state alone on a held pass", () => {
    const c = fake("ch1/level", "continuous", 0.5);
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 }, "pickup");
    engine.onMessage(encodeCc(0, 7, 10)); // 0.079: swallowed, seeds the crossing state
    expect(c.value).toBe(0.5);

    clock += 400; // past RECENT_MS, so the pass runs rather than deferring
    engine.feedback(false, false); // a plan edit elsewhere, with the wire held
    expect(sent).toEqual([]);

    engine.onMessage(encodeCc(0, 7, 120)); // 0.945: crosses 0.5 → engages and applies
    expect(c.value).toBeGreaterThan(0.9);
  });

  // The echo guard says "the next equal value on this address is my own feedback coming
  // back". A held pass sent nothing, so there is no echo to expect — arming it there
  // would eat the operator's next press instead.
  it("does not arm the echo guard on a held pass", () => {
    const c = fake("ch1/mute", "toggle", 0);
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 20 });
    c.value = 1; // a delivered pass would send 127 here, and arm on it
    engine.feedback(false, false);
    expect(sent).toEqual([]);

    engine.onMessage(encodeCc(0, 20, 127)); // a real press carrying that same value
    expect(c.value).toBe(0); // flipped: not swallowed as the echo of a message never sent
  });

  it("assembles a 14-bit CC pair from both halves", () => {
    const c = fake("ch1/level", "continuous", 0, 1 / 16383);
    controls.set(c.id, c);
    map(c.id, { type: "cc14", channel: 0, controller: 7 });
    engine.onMessage(encodeCc(0, 7, 64)); // MSB alone: coarse value
    expect(c.value).toBeCloseTo((64 << 7) / 16383, 6);
    engine.onMessage(encodeCc(0, 39, 32)); // LSB refines
    expect(c.value).toBeCloseTo(((64 << 7) | 32) / 16383, 6);
  });

  it("assembles a 14-bit CC pair regardless of arrival order (LSB before MSB)", () => {
    const c = fake("ch1/level", "continuous", 0.5, 1 / 16383);
    controls.set(c.id, c);
    map(c.id, { type: "cc14", channel: 0, controller: 7 });
    engine.onMessage(encodeCc(0, 39, 32)); // LSB first: no MSB yet, so nothing is edited
    expect(c.value).toBe(0.5);
    expect(applied).toEqual([]);
    engine.onMessage(encodeCc(0, 7, 64)); // MSB completes the pair with the LSB it kept
    expect(c.value).toBeCloseTo(((64 << 7) | 32) / 16383, 6);
    expect(applied).toEqual([c.id]);
  });

  // A sender may move the LSB alone on a fine move. With no MSB received since the engine
  // came up, there is nothing to assemble it against: it edits nothing, rather than taking
  // an MSB of 0 and putting the control at the bottom of its range.
  it("edits nothing on an LSB alone before any MSB has arrived", () => {
    const c = fake("ch1/level", "continuous", 0.75, 1 / 16383);
    controls.set(c.id, c);
    map(c.id, { type: "cc14", channel: 0, controller: 7 });
    engine.onMessage(encodeCc(0, 39, 41));
    expect(c.value).toBe(0.75);
    expect(applied).toEqual([]);
    // …and once an MSB arrives, an LSB alone refines it.
    engine.onMessage(encodeCc(0, 7, 100));
    engine.onMessage(encodeCc(0, 39, 42));
    expect(c.value).toBeCloseTo(((100 << 7) | 42) / 16383, 6);
  });

  it("drives a continuous control from a note as a momentary full / zero switch", () => {
    const c = fake("ch1/level", "continuous", 0.3);
    controls.set(c.id, c);
    map(c.id, { type: "note", channel: 0, note: 60 });
    engine.onMessage(encodeNote(0, 60, true)); // press → full
    expect(c.value).toBe(1);
    engine.onMessage(encodeNote(0, 60, false)); // release → zero
    expect(c.value).toBe(0);
  });

  it("a pitch bend bound to a toggle does nothing", () => {
    const t = fake("ch1/mute", "toggle", 0);
    controls.set(t.id, t);
    map(t.id, { type: "pitchbend", channel: 0 });
    engine.onMessage([0xe0, 0x7f, 0x7f]); // full-scale bend
    expect(t.value).toBe(0);
    expect(applied).toEqual([]);
  });

  it("clears half-assembled 14-bit pair state and engaged pickup on a mapping replace", () => {
    // A remap must not carry a stale MSB half or a still-engaged pickup into the
    // next set (setMappings resets pair / pickup / echo-guard state).
    const c = fake("ch1/level", "continuous", 0, 1 / 16383);
    controls.set(c.id, c);
    map(c.id, { type: "cc14", channel: 0, controller: 7 });
    engine.onMessage(encodeCc(0, 7, 127)); // MSB only → coarse-high
    expect(c.value).toBeCloseTo((127 << 7) / 16383, 6);
    // Replace the mappings (same address): the retained MSB must not survive.
    engine.setMappings([{ control: c.id, addr: { type: "cc14", channel: 0, controller: 7 }, mode: "absolute" }]);
    engine.onMessage(encodeCc(0, 39, 64)); // LSB only: the MSB is unknown again, so no edit
    expect(c.value).toBeCloseTo((127 << 7) / 16383, 6);
    engine.onMessage(encodeCc(0, 7, 3)); // a fresh MSB assembles with the LSB it kept
    expect(c.value).toBeCloseTo(((3 << 7) | 64) / 16383, 6);
  });
});

describe("learn", () => {
  it("binds a note / pitch bend immediately", () => {
    engine.startLearn();
    engine.onMessage(encodeNote(2, 61, true));
    expect(learned).toEqual([{ type: "note", channel: 2, note: 61 }]);
    expect(engine.isLearning()).toBe(false);
    engine.startLearn();
    engine.onMessage([0xe3, 0, 64]);
    expect(learned[1]).toEqual({ type: "pitchbend", channel: 3 });
  });

  it("binds a CC on its second message, upgrading a pair to cc14", () => {
    engine.startLearn();
    engine.onMessage(encodeCc(0, 7, 10));
    expect(pendingCount).toBe(1);
    engine.onMessage(encodeCc(0, 7, 11));
    expect(learned).toEqual([{ type: "cc", channel: 0, controller: 7 }]);

    engine.startLearn();
    engine.onMessage(encodeCc(0, 7, 10)); // MSB
    engine.onMessage(encodeCc(0, 39, 3)); // LSB partner → 14-bit control
    expect(learned[1]).toEqual({ type: "cc14", channel: 0, controller: 7 });

    engine.startLearn();
    engine.onMessage(encodeCc(0, 41, 3)); // LSB first
    engine.onMessage(encodeCc(0, 9, 10)); // then MSB
    expect(learned[2]).toEqual({ type: "cc14", channel: 0, controller: 9 });
  });

  it("commits a lone CC via flushLearn and replaces a switched candidate", () => {
    engine.startLearn();
    engine.onMessage(encodeCc(0, 30, 127)); // a button that sends one message
    engine.flushLearn();
    expect(learned).toEqual([{ type: "cc", channel: 0, controller: 30 }]);

    engine.startLearn();
    engine.onMessage(encodeCc(0, 7, 1));
    engine.onMessage(encodeCc(0, 20, 1)); // user moved a different knob
    expect(engine.isLearning()).toBe(true);
    engine.onMessage(encodeCc(0, 20, 2));
    expect(learned[1]).toEqual({ type: "cc", channel: 0, controller: 20 });
  });

  it("does not edit controls while learning", () => {
    const c = fake("ch1/level", "continuous");
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 });
    engine.startLearn();
    engine.onMessage(encodeCc(0, 7, 127));
    expect(c.value).toBe(0);
    engine.cancelLearn();
    expect(engine.isLearning()).toBe(false);
  });

  it("ignores a note release while learning (a lifted pad must not bind)", () => {
    engine.startLearn();
    engine.onMessage(encodeNote(0, 60, false)); // release only: no candidate, still learning
    expect(learned).toEqual([]);
    expect(engine.isLearning()).toBe(true);
    engine.onMessage(encodeNote(0, 60, true)); // the actual press binds
    expect(learned).toEqual([{ type: "note", channel: 0, note: 60 }]);
    expect(engine.isLearning()).toBe(false);
  });

  it("cancel drops a pending CC candidate, and flushLearn is a no-op when idle", () => {
    engine.flushLearn(); // idle: nothing pending, must not bind or throw
    expect(learned).toEqual([]);
    engine.startLearn();
    engine.onMessage(encodeCc(0, 30, 100)); // one CC: a pending candidate
    expect(pendingCount).toBe(1);
    engine.cancelLearn();
    expect(engine.isLearning()).toBe(false);
    engine.flushLearn(); // the cancelled candidate must not resurrect
    expect(learned).toEqual([]);
  });
});

describe("feedback", () => {
  it("sends changed values once and encodes per address kind", () => {
    const c = fake("ch1/level", "continuous", 0.5);
    const m = fake("ch1/mute", "toggle", 1);
    controls.set(c.id, c);
    controls.set(m.id, m);
    map(c.id, { type: "cc", channel: 0, controller: 7 });
    map(m.id, { type: "note", channel: 0, note: 60 });
    expect(engine.feedback()).toBe(false);
    expect(sent).toEqual([encodeCc(0, 7, 64), encodeNote(0, 60, true)]);
    sent.length = 0;
    expect(engine.feedback()).toBe(false); // unchanged → nothing re-sent
    expect(sent).toEqual([]);
    m.value = 0;
    engine.feedback();
    expect(sent).toEqual([encodeNote(0, 60, false)]);
  });

  // A send that failed never reached the controller, so the cache must not claim
  // it did — otherwise the LED or fader keeps showing the wrong state until that
  // value happens to change again on its own.
  it("re-sends everything after forgetFeedback", () => {
    const m = fake("ch1/mute", "toggle", 1);
    controls.set(m.id, m);
    map(m.id, { type: "note", channel: 0, note: 60 });
    engine.feedback();
    expect(sent).toEqual([encodeNote(0, 60, true)]);
    sent.length = 0;
    engine.feedback(); // unchanged → nothing goes out
    expect(sent).toEqual([]);
    engine.forgetFeedback();
    engine.feedback();
    expect(sent).toEqual([encodeNote(0, 60, true)]);
  });

  it("sends a 14-bit value as an MSB/LSB pair", () => {
    const c = fake("ch1/level", "continuous", 1, 1 / 16383);
    controls.set(c.id, c);
    map(c.id, { type: "cc14", channel: 0, controller: 7 });
    engine.feedback();
    expect(sent).toEqual([encodeCc(0, 7, 127), encodeCc(0, 39, 127)]);
  });

  it("defers feedback to an address that is still sending, then settles", () => {
    const c = fake("ch1/level", "continuous");
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 });
    clock = 1000;
    engine.onMessage(encodeCc(0, 7, 100));
    // The controller already shows 100-ish: the applied value is remembered as
    // sent, so an immediate pass has nothing to say for this address.
    expect(engine.feedback()).toBe(false);
    expect(sent).toEqual([]);
    // An external edit while the knob is still hot: deferred, not fought over.
    c.value = 0.25;
    clock = 1100;
    expect(engine.feedback()).toBe(true);
    expect(sent).toEqual([]);
    clock = 1500; // quiet gap passed → the settle pass emits
    expect(engine.feedback()).toBe(false);
    expect(sent).toEqual([encodeCc(0, 7, 32)]);
  });

  it("confirms an incoming toggle back to the controller LED promptly", () => {
    const m = fake("ch1/mute", "toggle", 0);
    controls.set(m.id, m);
    map(m.id, { type: "note", channel: 0, note: 60 });
    engine.feedback(); // baseline: off
    sent.length = 0;
    clock = 1000;
    engine.onMessage(encodeNote(0, 60, true)); // press toggles to muted
    expect(m.value).toBe(1);
    // A momentary button cannot know the new state: the very next feedback pass
    // must light the LED — no quiet-gap deferral, no sent-cache suppression.
    expect(engine.feedback()).toBe(false);
    expect(sent).toEqual([encodeNote(0, 60, true)]);
  });

  it("drops an echo of just-sent toggle feedback instead of flipping back", () => {
    // A controller that mirrors feedback (a shared virtual MIDI bus, or a
    // plugin that re-sends its state when feedback changes it) returns the
    // just-sent value; an edge-mode toggle must not flip straight back.
    const mute = fake("ch1/mute", "toggle", 0);
    controls.set("ch1/mute", mute);
    map("ch1/mute", { type: "cc", channel: 0, controller: 20 });
    mute.value = 1; // muted via the UI
    engine.feedback();
    expect(sent).toEqual([encodeCc(0, 20, 127)]);
    clock += 5; // inside the window: the echo latency is 0.13-5 ms
    engine.onMessage(encodeCc(0, 20, 127)); // the echo
    expect(mute.value).toBe(1);
    expect(applied).toEqual([]);
    // A real press lands after the echo window and still flips.
    clock += 400;
    engine.onMessage(encodeCc(0, 20, 127));
    expect(mute.value).toBe(0);
    expect(applied).toEqual(["ch1/mute"]);
  });

  it("consumes the echo one-shot — an equal real press right after still applies", () => {
    // The transports deliver exactly one echo per sent message, so the guard
    // must disarm on the first match: a same-value press following the echo is
    // a real press (edge-mode presses are always 127) and must flip.
    const mute = fake("ch1/mute", "toggle", 0);
    controls.set("ch1/mute", mute);
    map("ch1/mute", { type: "cc", channel: 0, controller: 20 });
    mute.value = 1;
    engine.feedback(); // confirm 127
    clock += 10;
    engine.onMessage(encodeCc(0, 20, 127)); // the echo — dropped
    expect(mute.value).toBe(1);
    clock += 20; // still inside the window (ECHO_WINDOW below)
    engine.onMessage(encodeCc(0, 20, 127)); // a real press
    expect(mute.value).toBe(0);
    expect(applied).toEqual(["ch1/mute"]);
  });

  // The one-shot consumption above is asked of edge mode, where a same-value message
  // is a press and the flip is the observable. State mode has neither: the incoming
  // value IS the state, so a same-state message is a no-op whether the guard ate it or
  // the mode did — which is exactly why `e2e/race/t4b-midi.spec.ts` skips its variant
  // as not falsifiable through any observable that harness has.
  //
  // Here it is falsifiable, but only with care: the guard matches on the value last
  // SENT, so a follow-up carrying the other state gets through whether or not the echo
  // disarmed it, and a case written that way passes for the wrong reason. The
  // discriminator has to repeat the SAME bytes after moving the control elsewhere by
  // another route — the app's own edit, which sends no feedback and so leaves both the
  // armed flag and lastSent as they were.
  it("consumes the echo one-shot in state mode too, where the message itself cannot show it", () => {
    const mute = fake("ch1/mute", "toggle", 0);
    controls.set("ch1/mute", mute);
    engine.setMappings([
      { control: "ch1/mute", addr: { type: "cc", channel: 0, controller: 20 }, mode: "absolute", button: "state" },
    ]);
    mute.value = 1;
    engine.feedback(); // confirm 127, arming the guard for this address
    clock += 10;

    engine.onMessage(encodeCc(0, 20, 127)); // the echo: same state, indistinguishable on its own
    expect(mute.value).toBe(1);
    expect(applied).toEqual([]);

    // Something else clears it — an app-side edit, which does not re-arm the guard.
    mute.value = 0;
    clock += 20; // still inside the window (ECHO_WINDOW below)

    engine.onMessage(encodeCc(0, 20, 127)); // the same bytes again: a real press this time
    expect(mute.value).toBe(1); // …which lands only because the echo disarmed the guard
    expect(applied).toEqual(["ch1/mute"]);
  });

  it("drops a note feedback echo the same way", () => {
    const mute = fake("ch1/mute", "toggle", 0);
    controls.set("ch1/mute", mute);
    map("ch1/mute", { type: "note", channel: 0, note: 60 });
    mute.value = 1;
    engine.feedback();
    expect(sent).toEqual([encodeNote(0, 60, true)]);
    clock += 5; // inside the window: the echo latency is 0.13-5 ms
    engine.onMessage(encodeNote(0, 60, true)); // the echo
    expect(mute.value).toBe(1);
    clock += 400;
    engine.onMessage(encodeNote(0, 60, true));
    expect(mute.value).toBe(0);
  });

  it("only guards echoes within the echo window; a later equal message flips the toggle", () => {
    // The receive-side echo guard spans ECHO_MS. A same-value message that arrives
    // after the window is treated as a genuine press, not an echo — which is what the
    // window has to be short enough to allow: on a controller that never echoes, every
    // physical press arms the guard through its own LED confirm, so a window far wider
    // than the 0.13-5 ms echo latency swallows the operator's next press.
    const mute = fake("ch1/mute", "toggle", 0);
    controls.set("ch1/mute", mute);
    map("ch1/mute", { type: "cc", channel: 0, controller: 20 });
    mute.value = 1;
    engine.feedback(); // sends 127, arms the guard at clock 0
    expect(sent).toEqual([encodeCc(0, 20, 127)]);
    clock = ECHO_WINDOW; // exactly at the window edge → guard expired
    engine.onMessage(encodeCc(0, 20, 127)); // no longer treated as an echo → edge flips
    expect(mute.value).toBe(0);
    expect(applied).toEqual(["ch1/mute"]);
  });

  // The window's size is the property, not merely that one exists. A plain controller
  // with no loopback never sends an echo to consume the guard, and every physical edge
  // press re-arms it through its own LED confirm — so a double-tap lands inside it and
  // the second press is dropped as "the echo". Echo latency on the transports this
  // guard is for is 0.13-5 ms; a double-tap is 200 ms and up.
  it("lets a double-tap through, which is what keeps the window near the measured echo", () => {
    const mute = fake("ch1/mute", "toggle", 0);
    controls.set("ch1/mute", mute);
    map("ch1/mute", { type: "cc", channel: 0, controller: 20 });

    clock = 0;
    engine.onMessage(encodeCc(0, 20, 127)); // first press
    expect(mute.value).toBe(1);
    clock = 120;
    engine.feedback(); // the LED confirm, which arms the guard with 127
    clock = 200; // the second tap of a double-tap
    engine.onMessage(encodeCc(0, 20, 127));
    expect(mute.value).toBe(0);
  });

  // Finer than the 7 bits a plain CC carries, and a power of two so the fake's own
  // snapping is exact — the tuning screens' grids in the shape that matters here.
  const FINE = 1 / 256;
  const ECHO_WINDOW = 50; // ECHO_MS in engine.ts, which does not export it

  it("drops a continuous control's feedback echo, which a fine grid would take as an edit", () => {
    // The case the guard is for: a plan grid finer than the 7 bits the value crossed
    // on decodes to a NEIGHBOURING detent, so applying the echo moves the value — and
    // under Live sync that reaches the unit, once per feedback pass.
    const c = fake("ch1/attack@gate", "continuous", 0, FINE);
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 40 });
    c.set(0.01);
    const before = c.value; // 3/256
    engine.feedback();
    const echo = Math.round(before * 127); // 1
    expect(sent).toEqual([encodeCc(0, 40, echo)]);
    clock += 5; // the loopback latency of a real bus
    engine.onMessage(encodeCc(0, 40, echo));
    expect(c.value).toBe(before);
    expect(applied).toEqual([]);
    // The guard is what prevented that, not the value being harmless: the identical
    // message past the window IS applied, and lands a detent away.
    clock += ECHO_WINDOW;
    engine.onMessage(encodeCc(0, 40, echo));
    expect(c.value).not.toBe(before);
    expect(applied).toEqual([c.id]);
  });

  it("drops the echo of a continuous control bound to a note, which applies full-scale", () => {
    // A note address carries on/off and nothing else, so the echo of a fader at 0.6
    // comes back as note-on and `continuousTarget` reads it as 1.0 — a full-scale move
    // rather than one detent, which makes it the worst of the family. It is recognised
    // because the sent cache holds the WIRE value (wireRaw) rather than the position;
    // a cache holding 76 against a wire carrying 127 missed this echo entirely.
    const c = fake("ch1/level", "continuous", 0.6);
    controls.set(c.id, c);
    map(c.id, { type: "note", channel: 0, note: 60 });
    engine.feedback();
    expect(sent).toEqual([encodeNote(0, 60, true)]);
    clock += 5;
    engine.onMessage(encodeNote(0, 60, true)); // the echo
    expect(c.value).toBe(0.6);
    expect(applied).toEqual([]);
    clock += ECHO_WINDOW; // past the window it is a genuine press, and slams to full
    engine.onMessage(encodeNote(0, 60, true));
    expect(c.value).toBe(1);
    expect(applied).toEqual([c.id]);
  });

  // A plan holds values its codec's grid does not: a factory or device-read value, a
  // fine-mode step. 0.3 is one here (off the 1/256 grid), and its 14-bit position carries a
  // non-zero LSB, so an MSB half assembled against an LSB of 0 would apply an intermediate
  // value and the full pair would land on the grid — a move nobody made, twice reported.
  const OFF_GRID = 0.3;

  it("edits nothing on a cc14 echo of the position the plan already holds", () => {
    const c = fake("ch1/level", "continuous", OFF_GRID, FINE);
    controls.set(c.id, c);
    map(c.id, { type: "cc14", channel: 0, controller: 7 });
    engine.feedback();
    const raw = Math.round(OFF_GRID * 16383);
    expect(raw & 0x7f, "the case needs a non-zero LSB").not.toBe(0);
    expect(sent).toEqual([encodeCc(0, 7, (raw >> 7) & 0x7f), encodeCc(0, 39, raw & 0x7f)]);
    clock += 5;
    engine.onMessage(encodeCc(0, 7, (raw >> 7) & 0x7f));
    engine.onMessage(encodeCc(0, 39, raw & 0x7f));
    expect(c.value).toBe(OFF_GRID);
    expect(applied).toEqual([]);
    // The refusal is about the position, not about the message having been an echo: one
    // position away is an edit, and lands on the grid.
    engine.onMessage(encodeCc(0, 39, (raw + 1) & 0x7f));
    expect(c.value).not.toBe(OFF_GRID);
    expect(applied).toEqual([c.id]);
  });

  it("edits nothing on a pitch-bend echo of the position the plan already holds", () => {
    const c = fake("ch1/level", "continuous", OFF_GRID, FINE);
    controls.set(c.id, c);
    map(c.id, { type: "pitchbend", channel: 0 });
    engine.feedback();
    expect(sent).toHaveLength(1);
    clock += 5;
    engine.onMessage(sent[0]);
    expect(c.value).toBe(OFF_GRID);
    expect(applied).toEqual([]);
  });

  // The pair state a send records is a claim about what the controller was TOLD. A pass
  // that delivers nothing (no output port, or no settled readback) tells it nothing, so an
  // LSB the controller moves alone afterwards still has no MSB to assemble against.
  it("records a cc14 pair's halves on a send, and not on a pass that delivers nothing", () => {
    const c = fake("ch1/level", "continuous", OFF_GRID, FINE);
    controls.set(c.id, c);
    map(c.id, { type: "cc14", channel: 0, controller: 7 });
    engine.feedback(false, false);
    expect(sent).toEqual([]);
    engine.onMessage(encodeCc(0, 39, 1)); // an LSB alone, with no MSB sent or received
    expect(c.value).toBe(OFF_GRID);
    expect(applied).toEqual([]);

    clock += 400; // past RECENT_MS: the LSB above deferred this address' next pass
    engine.feedback(true, true);
    const raw = Math.round(OFF_GRID * 16383);
    expect(sent).toEqual([encodeCc(0, 7, (raw >> 7) & 0x7f), encodeCc(0, 39, raw & 0x7f)]);
    engine.onMessage(encodeCc(0, 39, 1)); // the same LSB, against the MSB just sent
    expect(c.value).toBeCloseTo(Math.round((((raw >> 7) << 7) | 1) / 16383 / FINE) * FINE, 9);
    expect(applied).toEqual([c.id]);
  });

  it("resync forgets the sent cache and re-emits everything", () => {
    const c = fake("ch1/level", "continuous", 0.5);
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 });
    engine.feedback();
    sent.length = 0;
    engine.feedback(true);
    expect(sent).toEqual([encodeCc(0, 7, 64)]);
  });
});

describe("plan gate", () => {
  it("reports one refusal per gated window, not per message", () => {
    const c = fake("ch1/level", "continuous");
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 });
    gateReason = "busy";
    for (const value of [10, 20, 30, 40]) engine.onMessage(encodeCc(0, 7, value));
    expect(refusals).toEqual(["busy"]); // a whole sweep, one status line
    expect(c.value).toBe(0);
  });

  it("reports a second window that raised the same reason, with no traffic in between", () => {
    const c = fake("ch1/level", "continuous");
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 });
    gateReason = "busy";
    engine.onMessage(encodeCc(0, 7, 10));
    expect(refusals).toEqual(["busy"]);
    // The window ends with the latch and no message arrives while it is down, so the
    // engine is told; both latches name themselves the same way, which is why the
    // reason string cannot decide this.
    gateReason = null;
    engine.gateReleased();
    gateReason = "busy";
    engine.onMessage(encodeCc(0, 7, 20));
    expect(refusals).toEqual(["busy", "busy"]);
  });

  it("clears the window on a message that passes the gate", () => {
    const c = fake("ch1/level", "continuous");
    controls.set(c.id, c);
    map(c.id, { type: "cc", channel: 0, controller: 7 });
    gateReason = "busy";
    engine.onMessage(encodeCc(0, 7, 10));
    gateReason = null;
    engine.onMessage(encodeCc(0, 7, 127)); // applies, and ends the reported window
    expect(c.value).toBe(1);
    gateReason = "busy";
    engine.onMessage(encodeCc(0, 7, 10));
    expect(refusals).toEqual(["busy", "busy"]);
  });

  it("stays silent for a mapping that resolves to nothing", () => {
    map("gone/level", { type: "cc", channel: 0, controller: 7 });
    gateReason = "busy";
    engine.onMessage(encodeCc(0, 7, 10));
    expect(refusals).toEqual([]);
  });
});

describe("gang (several controls on one address)", () => {
  it("drives every ganged control from one incoming message", () => {
    const a = fake("ch1/level@bus.mix1", "continuous");
    const b = fake("ch2/level@bus.mix1", "continuous");
    controls.set(a.id, a);
    controls.set(b.id, b);
    map(a.id, { type: "cc", channel: 0, controller: 7 });
    map(b.id, { type: "cc", channel: 0, controller: 7 });
    engine.onMessage(encodeCc(0, 7, 127));
    expect(a.value).toBe(1);
    expect(b.value).toBe(1);
    expect(applied).toEqual([a.id, b.id]);
  });

  it("feeds back only from the list head (the first learned)", () => {
    const a = fake("ch1/level@bus.mix1", "continuous", 0.5);
    const b = fake("ch2/level@bus.mix1", "continuous", 1);
    controls.set(a.id, a);
    controls.set(b.id, b);
    map(a.id, { type: "cc", channel: 0, controller: 7 });
    map(b.id, { type: "cc", channel: 0, controller: 7 });
    // The head (0.5 → 64) alone drives the one physical control; the member's
    // divergent value (1.0) must not emit a second, fighting message.
    engine.feedback();
    expect(sent).toEqual([encodeCc(0, 7, 64)]);
  });

  // Applying one member can move ANOTHER member's control — a linked stereo pair shares one
  // insert effect, and the apply hook mirrors the edit onto the partner. Decided one at a
  // time, the second member read the value the first had just produced and undid it: one
  // press left the pair exactly where it started, and a second press did the same.
  it("decides every ganged member from the state before the message, not after a mirror", () => {
    const a = fake("ch1/insertFxOn", "toggle");
    const b = fake("ch2/insertFxOn", "toggle");
    controls.set(a.id, a);
    controls.set(b.id, b);
    a.set(1);
    b.set(1);
    // The mirror the funnel runs: whichever member was applied, the partner takes its value.
    onApplied = (id) => {
      const src = controls.get(id)!;
      (id === a.id ? b : a).set(src.get());
    };
    const addr: MidiAddr = { type: "cc", channel: 0, controller: 7 };
    map(a.id, addr);
    map(b.id, addr);

    // Edge is the default: one press at or above 64 flips. Both members are asked to flip
    // the same pair, so the pair ends OFF — not back where it started.
    engine.onMessage(encodeCc(0, 7, 127));
    expect([a.get(), b.get()], "one press turns the pair off").toEqual([0, 0]);
    // ONCE, not once per member. The mirror had already moved the partner by the time the
    // second member wrote, so that write changed nothing — and `applied` is what schedules the
    // repaint, the dirty flag and the live-sync flush, none of which is owed twice for one edit.
    expect(applied, "one edit, reported once").toEqual([a.id]);

    // …and the next press brings it back, which is what says the first was a flip rather
    // than a value the mirror happened to settle on.
    engine.onMessage(encodeCc(0, 7, 127));
    expect([a.get(), b.get()], "the next press turns it back on").toEqual([1, 1]);
  });

  it("drops a toggle feedback echo for the whole gang, not just the head", () => {
    const a = fake("ch1/mute", "toggle", 0);
    const b = fake("ch2/mute", "toggle", 0);
    controls.set(a.id, a);
    controls.set(b.id, b);
    map(a.id, { type: "cc", channel: 0, controller: 20 });
    map(b.id, { type: "cc", channel: 0, controller: 20 });
    engine.onMessage(encodeCc(0, 20, 127)); // a real press flips both
    expect([a.value, b.value]).toEqual([1, 1]);
    engine.feedback(); // the head arms the address' echo guard
    expect(sent).toEqual([encodeCc(0, 20, 127)]);
    clock += 5; // inside the window: the echo latency is 0.13-5 ms
    engine.onMessage(encodeCc(0, 20, 127)); // the echo: neither member may flip
    expect([a.value, b.value]).toEqual([1, 1]);
    clock += 400;
    engine.onMessage(encodeCc(0, 20, 127)); // a real press past the window flips both
    expect([a.value, b.value]).toEqual([0, 0]);
  });
});

// Pickup is decided after the address kind has turned a message into a position, so each
// continuous kind has to reach it: a plain CC, a 14-bit pair (both halves) and a pitch bend.
// Positions are on the fake's 1/40 grid, so a value that is applied reads back exactly.
const PICKUP_ADDRS: Array<[string, MidiAddr, (pos: number) => number[][]]> = [
  ["CC", { type: "cc", channel: 0, controller: 7 }, (pos) => [encodeCc(0, 7, Math.round(pos * 127))]],
  [
    "14-bit CC",
    { type: "cc14", channel: 0, controller: 7 },
    (pos) => {
      const raw = Math.round(pos * 16383);
      return [encodeCc(0, 7, raw >> 7), encodeCc(0, 39, raw & 0x7f)];
    },
  ],
  ["pitch bend", { type: "pitchbend", channel: 0 }, (pos) => [encodePitchBend(0, Math.round(pos * 16383))]],
];

describe.each(PICKUP_ADDRS)("pickup on a %s address", (_kind, addr, at) => {
  const move = (pos: number): void => {
    for (const msg of at(pos)) engine.onMessage(msg);
  };

  it("swallows input until the physical value reaches or crosses the plan value", () => {
    const c = fake("ch1/level", "continuous", 0.5);
    controls.set(c.id, c);
    map(c.id, addr, "pickup");
    move(0.15); // far below → swallowed
    expect(c.value).toBe(0.5);
    move(0.3); // still below → swallowed
    expect(c.value).toBe(0.5);
    expect(applied).toEqual([]);
    move(0.55); // crossed 0.5 → engaged, applies
    expect(c.value).toBeCloseTo(0.55, 5);
    move(0.15); // engaged: tracks anywhere now
    expect(c.value).toBeCloseTo(0.15, 5);
  });

  it("engages on an exact touch of the plan value, then tracks", () => {
    const c = fake("ch1/level", "continuous", 0.5);
    controls.set(c.id, c);
    map(c.id, addr, "pickup");
    move(0.5); // within the ±2-step window → engaged
    move(1); // now tracks anywhere
    expect(c.value).toBe(1);
  });

  it("engages when the physical value crosses the plan value from above", () => {
    const c = fake("ch1/level", "continuous", 0.5);
    controls.set(c.id, c);
    map(c.id, addr, "pickup");
    move(0.7); // far above → swallowed, records the position
    expect(c.value).toBe(0.5);
    expect(applied).toEqual([]);
    move(0.15); // sweeps down through 0.5 → engaged, applies
    expect(c.value).toBeCloseTo(0.15, 5);
  });

  it("engages from a gang's head; members cross over together", () => {
    const a = fake("ch1/level@bus.mix1", "continuous", 0.5);
    const b = fake("ch2/level@bus.mix1", "continuous", 0.5);
    controls.set(a.id, a);
    controls.set(b.id, b);
    map(a.id, addr, "pickup");
    map(b.id, addr, "pickup");
    move(0.15); // below the head value → both swallowed
    expect([a.value, b.value]).toEqual([0.5, 0.5]);
    expect(applied).toEqual([]);
    move(0.55); // crosses the head value → both engage
    expect(a.value).toBeCloseTo(0.55, 5);
    expect(b.value).toBeCloseTo(0.55, 5);
  });
});

// A cc14 EMISSION lands on the plain-CC address space as well: the two bytes go out as
// CC n and CC n+32. The arming decision asks about the address being emitted, so it
// never covered them — and a knob learned as plain CC 39 beside a fader learned as
// cc14 7/39 (learn creates both) took the fader's LSB as a value edit, applied it, and
// wrote it to the unit while live. Its own corrective feedback then echoed back into
// the fader's unguarded LSB half.
describe("cc14 feedback and a plain-CC binding on the same controller", () => {
  // The knob on either half: CC 7 takes the MSB byte, CC 39 the LSB byte.
  it.each([
    [7, 64],
    [39, 32],
  ])("arms the plain-CC guards the emission actually touches (knob on CC %i)", (knobCc, echoed) => {
    const fader = fake("ch1/level", "continuous", 0, 1 / 16383);
    const knob = fake("ch2/level", "continuous", 0.2);
    controls.set(fader.id, fader);
    controls.set(knob.id, knob);
    map(fader.id, { type: "cc14", channel: 0, controller: 7 });
    map(knob.id, { type: "cc", channel: 0, controller: knobCc });

    // A first pass sends both, so each address' cache holds its own value.
    engine.feedback();
    sent.length = 0;

    // Now only the FADER moves: the pass emits the cc14 pair alone, and one of its bytes
    // goes out on the knob's address, which the knob itself did not send.
    fader.value = ((64 << 7) | 32) / 16383;
    engine.feedback();
    expect(sent).toEqual([encodeCc(0, 7, 64), encodeCc(0, 39, 32)]);

    // That byte coming back off a reflecting bus must not edit the knob.
    const before = knob.value;
    clock += 5;
    engine.onMessage(encodeCc(0, knobCc, echoed));
    expect(knob.value).toBe(before);
    expect(applied).not.toContain(knob.id);
  });

  // A held pass sends nothing, so neither half has an echo to expect: a press carrying the
  // byte the pass would have sent is the operator's.
  it.each([
    [7, 64],
    [39, 32],
  ])("does not arm them on a held pass (knob on CC %i)", (knobCc, pressed) => {
    const fader = fake("ch1/level", "continuous", 0, 1 / 16383);
    const knob = fake("ch2/level", "continuous", 0.2);
    controls.set(fader.id, fader);
    controls.set(knob.id, knob);
    map(fader.id, { type: "cc14", channel: 0, controller: 7 });
    map(knob.id, { type: "cc", channel: 0, controller: knobCc });

    fader.value = ((64 << 7) | 32) / 16383;
    engine.feedback(false, false);
    expect(sent).toEqual([]);

    clock += 5;
    engine.onMessage(encodeCc(0, knobCc, pressed));
    expect(knob.value).not.toBe(0.2);
    expect(applied).toContain(knob.id);
  });
});

// `declined` says nothing was edited, so a gang reports a refusal once its retries are done, for a
// member that never landed — once per press, and not for one another member's write let through.
describe("a gang's refusal is reported once its retries are done", () => {
  const engineOver = (plan: ReturnType<typeof defaultPlan>, declined: ControlRefusal[]): MidiEngine => {
    const model = getModel("URX44V");
    return new MidiEngine({
      resolve: (cid) => bindControl(model, plan, cid),
      gate: () => null,
      refused: () => {},
      declined: (_c, why) => void declined.push(why),
      applied: () => {},
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
  };
  const planWithHiZ = (): ReturnType<typeof defaultPlan> => {
    const plan = defaultPlan("URX44V");
    ensureFixedConnections(getModel("URX44V"), plan);
    bindControl(getModel("URX44V"), plan, "ch3/hiZ")!.set(1);
    return plan;
  };

  it("reports no refusal for +48V when the same press turned HI-Z off and +48V went on", () => {
    const model = getModel("URX44V");
    const plan = planWithHiZ();
    expect(bindControl(model, plan, "ch3/phantom")!.refuses!(1), "the premise: +48V is refused under HI-Z").toBe(
      "phantomUnderHiZ",
    );
    const declined: ControlRefusal[] = [];
    const engine = engineOver(plan, declined);
    const addr = { type: "cc", channel: 0, controller: 20 } as const;
    // One button swapping the jack from HI-Z to +48V, +48V learned first.
    engine.setMappings([
      { control: "ch3/phantom", addr, mode: "absolute" },
      { control: "ch3/hiZ", addr, mode: "absolute" },
    ]);
    engine.onMessage([0xb0, 20, 127]);
    expect(bindControl(model, plan, "ch3/hiZ")!.get(), "HI-Z went off").toBe(0);
    expect(bindControl(model, plan, "ch3/phantom")!.get(), "+48V went on, on the retry").toBe(1);
    expect(declined).toEqual([]);
  });

  it("reports a refusal that stands once per press, not once per retry pass", () => {
    const model = getModel("URX44V");
    const plan = planWithHiZ();
    const declined: ControlRefusal[] = [];
    const engine = engineOver(plan, declined);
    const addr = { type: "cc", channel: 0, controller: 21 } as const;
    engine.setMappings([
      { control: "ch3/phantom", addr, mode: "absolute" },
      { control: "ch1/chOn", addr, mode: "absolute" },
    ]);
    engine.onMessage([0xb0, 21, 127]);
    expect(bindControl(model, plan, "ch3/phantom")!.get(), "the premise: +48V stayed off").toBe(0);
    expect(declined).toEqual(["phantomUnderHiZ"]);
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { getModel } from "../../models";
import { defaultPlan } from "../../models/initial-state";
import type { Plan } from "../plan";
import {
  deserialize,
  ensureFixedConnections,
  LEVEL_OFF_DB,
  sendConnection,
  serialize,
  setExclusiveConnection,
} from "../plan";
import { ref } from "../../models/types";
import { resetDisplayedSides, setDisplayedSide } from "../stereo-side";
import {
  COMP_EQ_COMP_FIRST,
  COMP_EQ_SSMCS,
  EQ_TYPE_PASS,
  INSERT_FX_NONE,
  INSERT_FX_OPTIONS,
  PAN_BAL_BAL,
  PAN_BAL_PAN,
} from "../control/params";
import { channelDynamics, geqBandWritable, insertFxControl, planToCommands, DUCKER_FIELDS } from "../control/translate";
import { EQ_TYPE_GEQ, GEQ_BUSES, GEQ_LINK_L_TO_R, GEQ_LINK_OFF, geqSideState } from "../geq";
import type { DynField } from "../control/translate";
import {
  bindControl,
  controlId,
  listControls,
  parseControlId,
  COMP_SCOPE,
  DUCKER_SCOPE,
  EQ_SCOPE,
  eqBandScope,
  FX_SCOPE,
  GATE_SCOPE,
  INSFX_SCOPE,
  parseGeqScope,
  type ControlParam,
  type CueAccess,
} from "./controls";
import { MidiEngine } from "./engine";
import { mirrorLinkedPair, mirrorLinkedInsertFx } from "../routing";
import { planProblems } from "../plan-validate";
import { connParamContestKey } from "../plan-history";
import {
  COMPANDER_H,
  COMPANDER_S,
  GUITAR_MOD,
  MBC_BANDS,
  MBC_ONE_KNOB,
  PITCH_MIDI_ENABLE_SLOT,
  PITCH_SCALE_SLOT,
  pitchDeviceDriven,
  insertFxParamKey,
  insertFxParams,
  type InsertFxFamily,
} from "../control/insert-fx-effect";
import { type MidiAddr, wireRaw, wireSteps } from "./mapping";
import { encodeCc } from "./message";
import { FX_CHANNEL_NODE_INDEX, fxDescRawToSend, fxEffectTypes, fxParams } from "../control/fx-effect";

const model = getModel("URX44V");
let plan: Plan;

beforeEach(() => {
  // Mirror the app: every plan on screen has its fixed wires ensured (main.ts).
  plan = defaultPlan("URX44V");
  ensureFixedConnections(model, plan);
});
afterEach(() => resetDisplayedSides());

const conn = (from: string, to: string) =>
  plan.connections.find((c) => c.from === ref(from, "out") && c.to === ref(to, "in"))!;

describe("control ids", () => {
  it("round-trip through the id syntax, including send and processor scopes", () => {
    expect(parseControlId(controlId("ch1", "level"))).toEqual({ node: "ch1", param: "level" });
    expect(parseControlId(controlId("bus.fx1", "level", "bus.mix1"))).toEqual({
      node: "bus.fx1",
      param: "level",
      scope: "bus.mix1",
    });
    // A band scope carries a dot, which the id grammar has to pass through — the
    // whole point of the third component is that it names a stage, not only a bus.
    expect(parseControlId(controlId("ch1", "gain", "eq.low"))).toEqual({
      node: "ch1",
      param: "gain",
      scope: "eq.low",
    });
    expect(parseControlId("nonsense")).toBeNull();
    expect(parseControlId("a/b@c@d")).toBeNull();
  });
});

describe("control catalog", () => {
  // `arm()` refuses an id the catalog cannot bind, so an id the catalog OFFERS and
  // then declines is a control that looks assignable and silently is not. Nothing
  // asserted the two halves agree — the feedback round trip below walks the same
  // list and skips what will not bind (`if (!c) continue`), which is right for what
  // it measures and blind to this. It is also half of what keeps
  // `e2e/race/t4b-midi.spec.ts`'s refusal case unreachable from the UI; the other
  // half is that the arming surfaces only ever pass ids from this list, which is a
  // property of console.ts / dyn-screen.ts and not pinned here.
  it.each(["URX22", "URX44", "URX44V"] as const)("binds every id it lists for %s", (id) => {
    const m = getModel(id);
    const p = defaultPlan(id);
    ensureFixedConnections(m, p);
    const listed = listControls(m, p).map((c) => c.id);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.filter((cid) => !bindControl(m, p, cid))).toEqual([]);
  });

  it("lists the console controls under fixed ids", () => {
    const ids = new Set(listControls(model, plan).map((c) => c.id));
    // channel strip: main fader / MUTE / PAN, HA + processing toggles, sends
    for (const id of [
      "ch1/level",
      "ch1/mute",
      "ch1/pan",
      "ch1/gain",
      "ch1/phantom",
      "ch1/phase",
      "ch1/hpf",
      "ch1/gateOn",
      "ch1/compOn",
      "ch1/eqOn",
      "ch1/level@bus.mix1",
      "ch1/mute@bus.mix1",
      "ch1/pan@bus.mix1",
      "ch1/level@bus.fx1",
      "ch1/mute@bus.fx1",
    ])
      expect(ids, id).toContain(id);
    // FX-channel strip: main path + MIX sends only (no FX → FX)
    expect(ids).toContain("bus.fx1/level");
    expect(ids).toContain("bus.fx1/level@bus.mix1");
    expect(ids).not.toContain("bus.fx1/level@bus.fx2");
    // FX sends are mono on the device: no send pan
    expect(ids).not.toContain("ch1/pan@bus.fx1");
    // buses / monitors / OSC / master / ducker
    for (const id of [
      "bus.mix1/level",
      "bus.mix1/mute",
      "bus.mix1/pan",
      "bus.mix1/eqOn",
      "bus.mix1/panLink",
      "bus.mix2/panLink",
      "bus.stereo/level",
      "bus.stereo/pan",
      "bus.mon1/level",
      "bus.mon1/phonesLevel",
      "bus.mon1/cueInterrupt",
      "bus.mon1/mono",
      "bus.osc/level",
      "bus.osc/oscOn",
      // the scribble power LED (node master ON) is a uniform "chOn" on every strip that
      // has one — including STEREO / MONITOR (which have no MUTE chip)
      "ch1/chOn",
      "bus.fx1/chOn",
      "bus.mix1/chOn",
      "bus.stereo/chOn",
      "bus.mon1/chOn",
    ])
      expect(ids, id).toContain(id);
    // STEREO / MONITOR have no → STEREO send, so no send-less "mute" (their master is chOn)
    expect(ids).not.toContain("bus.stereo/mute");
    expect(ids).not.toContain("bus.mon1/mute");
    // Pan Link is a MIX channel switch: no other node carries one
    expect([...ids].filter((i) => i.endsWith("/panLink"))).toEqual(["bus.mix1/panLink", "bus.mix2/panLink"]);
    expect([...ids].some((i) => i.endsWith("/duckerOn"))).toBe(true);
    // STREAMING carries its CUE, the DELAY chip and the TIME knob; Hi-Z only on a channel
    // reading a jack that carries it (CH 3, not CH 1, on the factory plan)
    expect([...ids].filter((i) => i.startsWith("bus.stream/"))).toEqual([
      "bus.stream/cue",
      "bus.stream/delayOn",
      "bus.stream/delayTime",
    ]);
    expect(ids).not.toContain("ch1/hiZ");
    expect(ids).toContain("ch3/hiZ");
  });

  it("binds only ids that exist for the model", () => {
    expect(bindControl(model, plan, "ch1/level")).not.toBeNull();
    expect(bindControl(model, plan, "ch99/level")).toBeNull();
    expect(bindControl(model, plan, "ch1/bogus")).toBeNull();
    expect(bindControl(model, plan, "ch1/level@bus.mix9")).toBeNull();
  });
});

describe("normalized value access", () => {
  it("snaps a fader level to the level_gain grid and reads it back", () => {
    const c = bindControl(model, plan, "ch1/level")!;
    expect(c.set(1)).toBe(true);
    expect(conn("ch1", "bus.stereo").params?.level).toBe(10);
    expect(c.get()).toBe(1);
    c.set(0);
    expect(conn("ch1", "bus.stereo").params?.level).toBe(LEVEL_OFF_DB);
    expect(c.get()).toBe(0);
    c.set(0.5);
    const mid = conn("ch1", "bus.stereo").params?.level;
    expect(mid).toBeGreaterThan(LEVEL_OFF_DB);
    expect(mid).toBeLessThan(10);
  });

  it("drives the MUTE semantics of the send-bearing strips", () => {
    // channel MUTE = the → STEREO assign ON (ships on)
    const chMute = bindControl(model, plan, "ch1/mute")!;
    expect(chMute.get()).toBe(0);
    chMute.set(1);
    expect(conn("ch1", "bus.stereo").params?.on).toBe(false);
    expect(chMute.get()).toBe(1);
    // MIX MUTE = the MIX → STEREO "TO ST" send (ships off = muted)
    const mixMute = bindControl(model, plan, "bus.mix1/mute")!;
    expect(mixMute.get()).toBe(1);
    mixMute.set(0);
    expect(conn("bus.mix1", "bus.stereo").params?.on).toBe(true);
  });

  it("drives the power LED (chOn) on np.on with ON polarity, uniform across strips", () => {
    // Every strip's power LED is chOn = np.on, lit = 1 = on (opposite polarity to the
    // mute controls, whose 1 = muted) — including STEREO / MONITOR, which have no MUTE.
    for (const id of ["ch1", "bus.fx1", "bus.mix1", "bus.stereo", "bus.mon1"]) {
      const chOn = bindControl(model, plan, `${id}/chOn`)!;
      expect(chOn.get(), id).toBe(1); // ships on
      chOn.set(0);
      expect(plan.nodeParams[id]?.on, id).toBe(false);
      expect(chOn.get(), id).toBe(0);
      chOn.set(1);
      expect(plan.nodeParams[id]?.on, id).toBe(true);
    }
  });

  // The input-stage controls follow the channel's source wire: a jack's four, HI-Z where that
  // jack has it; a source's D.Gain at ±24 dB; none for a channel on no source.
  it("lists the input-stage controls of the jack or source the channel reads", () => {
    const ids = (): string[] => listControls(model, plan).map((d) => d.id);
    setExclusiveConnection(plan, "in.micline_3_4:out", "ch1:in", "source");
    expect(ids(), "CH 1 on jack 3 has HI-Z").toContain("ch1/hiZ");
    setExclusiveConnection(plan, "in.aux:out", "ch3:in", "source");
    expect(ids()).not.toContain("ch3/phantom");
    expect(ids()).not.toContain("ch3/hiZ");
    const gain = bindControl(model, plan, "ch3/gain")!;
    gain.set(0);
    expect(plan.nodeParams["in.aux"]?.dGain).toBe(-24);
    gain.set(1);
    expect(plan.nodeParams["in.aux"]?.dGain).toBe(24);
    expect(gain.writes).toEqual({ kind: "node", node: "in.aux", path: "dGain" });
    plan.connections = plan.connections.filter((c) => !(c.to === "ch4:in" && c.kind === "source"));
    expect(bindControl(model, plan, "ch4/gain"), "a channel on no source").toBeNull();
    expect(ids()).not.toContain("ch4/gain");
  });

  it("maps gain over the dB range of the jack the channel reads, in 1 dB steps", () => {
    const c = bindControl(model, plan, "ch1/gain")!; // jack 1's A.Gain -8 … +70
    const jack = () => plan.nodeParams["in.micline_1_2"]?.gainL;
    c.set(0);
    expect(jack()).toBe(-8);
    c.set(1);
    expect(jack()).toBe(70);
    c.set(0.5);
    expect(jack()).toBe(31);
  });

  it("acts on the jack a stereo channel shows, under the same ids", () => {
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch_5_6:in", "source");
    const jacks = () => plan.nodeParams["in.micline_1_2"] ?? {};
    bindControl(model, plan, "ch_5_6/gain")!.set(0);
    expect(jacks().gainL).toBe(-8);
    setDisplayedSide("ch_5_6", "R");
    const gain = bindControl(model, plan, "ch_5_6/gain")!;
    expect(gain.writes).toEqual({ kind: "node", node: "in.micline_1_2", path: "gainR" });
    gain.set(1);
    expect(jacks().gainR).toBe(70);
    expect(jacks().gainL, "the L jack keeps its value").toBe(-8);
    bindControl(model, plan, "ch_5_6/phantom")!.set(1);
    expect(jacks().phantomR).toBe(true);
    expect(jacks().phantomL ?? false).toBe(false);
  });

  it("maps pan L63 … R63 and phones 0.0 … 10.0 without float dust", () => {
    const pan = bindControl(model, plan, "ch1/pan")!;
    pan.set(0);
    expect(conn("ch1", "bus.stereo").params?.pan).toBe(-63);
    pan.set(1);
    expect(conn("ch1", "bus.stereo").params?.pan).toBe(63);
    pan.set(0.5);
    expect(conn("ch1", "bus.stereo").params?.pan).toBe(0);
    const ph = bindControl(model, plan, "bus.mon1/phonesLevel")!;
    ph.set(0.29);
    expect(plan.nodeParams["bus.mon1"]?.phonesLevel).toBe(2.9);
  });

  it("locks device-locked controls instead of writing", () => {
    // FIXED BUS Type: the send level is inert
    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], busType: 1 };
    const level = bindControl(model, plan, "ch1/level@bus.mix1")!;
    const before = conn("ch1", "bus.mix1").params?.level;
    expect(level.set(1)).toBe(false);
    expect(conn("ch1", "bus.mix1").params?.level).toBe(before);
    // Pan Link (VARI): the send pan is the source's own PAN, and turning it moves the source, as
    // the unit's SEND TO screen does.
    plan.nodeParams["bus.mix2"] = { ...plan.nodeParams["bus.mix2"], panLink: true };
    const pan = bindControl(model, plan, "ch1/pan@bus.mix2")!;
    expect(pan.set(1)).toBe(true);
    expect(conn("ch1", "bus.stereo").params?.pan, "the source's own pan moved").toBe(
      conn("ch1", "bus.mix2").params?.pan,
    );
    expect(conn("ch1", "bus.stereo").params?.pan).toBe(63);
    // Stereo-channel EQ is forced off at 192 kHz: reads 0 and refuses the write,
    // leaving whatever the plan already held (the factory seed) untouched.
    plan.sampleRate = 192000;
    const seeded = plan.nodeParams.ch_5_6?.eqOn;
    const eq = bindControl(model, plan, "ch_5_6/eqOn")!;
    expect(eq.get()).toBe(0);
    expect(eq.set(1)).toBe(false);
    expect(plan.nodeParams.ch_5_6?.eqOn).toBe(seeded);
  });

  // FX 2 above 96 kHz: the unit runs none of the bus, so every value it holds — its own fader,
  // MUTE, PAN, master ON and effect values, and its sends into a MIX — refuses a write and keeps
  // what the plan held, as the CONSOLE strip and the tuning screen draw them. FX 1 is the control.
  it("refuses every value FX 2 holds above 96 kHz, and leaves FX 1 writable", () => {
    plan.sampleRate = 192000;
    const ids = listControls(model, plan)
      .map((d) => d.id)
      .filter((id) => id.startsWith("bus.fx2/"));
    const fxParam = ids.find((id) => id.startsWith(`bus.fx2/fx@${FX_SCOPE}.`));
    expect(fxParam, "an effect value is among them").toBeDefined();
    const expected = [
      "bus.fx2/level",
      "bus.fx2/mute",
      "bus.fx2/pan",
      "bus.fx2/chOn",
      "bus.fx2/level@bus.mix1",
      "bus.fx2/mute@bus.mix1",
      "bus.fx2/pan@bus.mix1",
      "bus.fx2/tap@bus.mix1",
      fxParam!,
    ];
    for (const id of expected) expect(ids, id).toContain(id);
    const before = serialize(plan);
    for (const id of ids) {
      const c = bindControl(model, plan, id)!;
      expect(c.set(c.get() >= 0.5 ? 0 : 1), id).toBe(false);
    }
    expect(serialize(plan), "and the plan is unchanged").toBe(before);
    expect(bindControl(model, plan, "bus.fx1/level")!.set(1), "FX 1 still takes one").toBe(true);
    plan.sampleRate = 96000;
    expect(bindControl(model, plan, "bus.fx2/level")!.set(1), "and FX 2 does at 96 kHz").toBe(true);
  });

  // A held insert above its own ceiling: the face's switch and every slot refuse. Pitch Fix
  // stops at 48 kHz; at 88.2 kHz the amp beside it still runs and takes a write.
  it("refuses every slot of an insert held above its rate ceiling", () => {
    plan.sampleRate = 88200;
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      insertFx: INSERT_FX_OPTIONS.find((o) => o.label === "Pitch Fix")!.value,
    };
    plan.nodeParams.ch2 = {
      ...plan.nodeParams.ch2,
      insertFx: INSERT_FX_OPTIONS.find((o) => o.label === "Clean")!.value,
    };
    const slotsOf = (node: string): string[] =>
      listControls(model, plan)
        .map((d) => d.id)
        .filter((id) => id.startsWith(`${node}/insfx@${INSFX_SCOPE}.`));
    expect(slotsOf("ch1").length, "Pitch Fix offers slots").toBeGreaterThan(0);
    for (const id of slotsOf("ch1")) {
      const c = bindControl(model, plan, id)!;
      expect(c.set(c.get() >= 0.5 ? 0 : 1), id).toBe(false);
    }
    const amp = slotsOf("ch2")[0];
    const c = bindControl(model, plan, amp)!;
    expect(c.set(c.get() >= 0.5 ? 0 : 1), "the amp still runs").toBe(true);
  });

  it("leaves a FIXED-bus send only its MUTE: level, pan and PRE/POST tap are locked", () => {
    // FIXED BUS Type takes the send after the fader at a fixed level, placed by the
    // source's own PAN / BAL, so only the send's ON (MUTE) is editable — matching the console.
    // The tap keeps reading what the plan holds there, like the level, and takes no write.
    const c = conn("ch1", "bus.mix1");
    c.params = { ...c.params, tap: "pre", pan: -20 };
    const tap = bindControl(model, plan, "ch1/tap@bus.mix1")!;
    expect(tap.get()).toBe(1);
    expect(tap.set(1)).toBe(true); // the same send into a VARI bus takes a write
    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], busType: 1 };
    expect(bindControl(model, plan, "ch1/level@bus.mix1")!.set(1)).toBe(false);
    expect(bindControl(model, plan, "ch1/pan@bus.mix1")!.set(1)).toBe(false);
    expect(conn("ch1", "bus.mix1").params?.pan).toBe(-20);
    expect(tap.get()).toBe(1);
    expect(tap.set(0)).toBe(false);
    expect(conn("ch1", "bus.mix1").params?.tap).toBe("pre");
    const mute = bindControl(model, plan, "ch1/mute@bus.mix1")!;
    expect(mute.set(1)).toBe(true);
    expect(conn("ch1", "bus.mix1").params?.on).toBe(false);
  });

  it("switches a VARI MIX's Pan Link and sets each send pan into it to its source's own", () => {
    const c = conn("ch1", "bus.mix1");
    c.params = { ...c.params, pan: -20 };
    conn("ch1", "bus.stereo").params = { ...conn("ch1", "bus.stereo").params, pan: 30 };
    const link = bindControl(model, plan, "bus.mix1/panLink")!;
    expect(link.kind).toBe("toggle");
    expect(link.get()).toBe(0);
    expect(link.set(1)).toBe(true);
    expect(plan.nodeParams["bus.mix1"]?.panLink).toBe(true);
    expect(link.get()).toBe(1);
    expect(conn("ch1", "bus.mix1").params?.pan, "the send pan follows the source").toBe(30);
    expect(link.alsoKeys?.()).toContain(connParamContestKey(ref("ch1", "out"), ref("bus.mix1", "in"), "pan"));
    // the same value again moves nothing and names no send pan
    expect(link.set(1)).toBe(true);
    expect(link.alsoKeys?.()).toEqual([]);
    // the off edge sets the send pans too, as the Inspector's switch does
    conn("ch1", "bus.mix1").params = { ...conn("ch1", "bus.mix1").params, pan: -5 };
    expect(link.set(0)).toBe(true);
    expect(plan.nodeParams["bus.mix1"]?.panLink).toBe(false);
    expect(conn("ch1", "bus.mix1").params?.pan).toBe(30);
    expect(link.alsoKeys?.()).toContain(connParamContestKey(ref("ch1", "out"), ref("bus.mix1", "in"), "pan"));
  });

  it("reads a FIXED MIX's Pan Link as off and writes nothing to it", () => {
    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], busType: 1, panLink: true };
    const c = conn("ch1", "bus.mix1");
    c.params = { ...c.params, pan: -20 };
    const link = bindControl(model, plan, "bus.mix1/panLink")!;
    expect(link.get()).toBe(0);
    expect(link.set(0)).toBe(false);
    expect(link.set(1)).toBe(false);
    expect(plan.nodeParams["bus.mix1"]?.panLink).toBe(true);
    expect(conn("ch1", "bus.mix1").params?.pan).toBe(-20);
    expect(link.alsoKeys?.()).toEqual([]);
  });

  it("has no writable control for the read-only CH → FX send tap", () => {
    // CH → FX taps are device-locked (broker max_value=0): the catalog omits the
    // control entirely, so a MIDI mapping can never write one.
    expect(bindControl(model, plan, "ch1/tap@bus.fx1")).toBeNull();
    expect(listControls(model, plan).some((c) => c.id === "ch1/tap@bus.fx1")).toBe(false);
  });

  it("rejects out-of-range normalized input by clamping, never writing past a grid end", () => {
    // Normalized values arrive 0..1; anything outside (or NaN) clamps rather than
    // driving the plan past the level_gain / pan grids.
    const level = bindControl(model, plan, "ch1/level")!;
    level.set(5); // above 1 → clamps to the top detent
    expect(conn("ch1", "bus.stereo").params?.level).toBe(10);
    level.set(-3); // below 0 → clamps to off
    expect(conn("ch1", "bus.stereo").params?.level).toBe(LEVEL_OFF_DB);
    level.set(NaN); // non-finite → treated as 0 → off
    expect(conn("ch1", "bus.stereo").params?.level).toBe(LEVEL_OFF_DB);
    const pan = bindControl(model, plan, "ch1/pan")!;
    pan.set(2); // above 1 → clamps to R63
    expect(conn("ch1", "bus.stereo").params?.pan).toBe(63);
  });

  it("drives the OSC level / ON through the osc params object", () => {
    const level = bindControl(model, plan, "bus.osc/level")!;
    level.set(1);
    expect(plan.nodeParams["bus.osc"]?.osc?.level).toBe(0);
    level.set(0);
    expect(plan.nodeParams["bus.osc"]?.osc?.level).toBe(-96);
    const on = bindControl(model, plan, "bus.osc/oscOn")!;
    expect(on.get()).toBe(0);
    on.set(1);
    expect(plan.nodeParams["bus.osc"]?.osc?.on).toBe(true);
    expect(on.get()).toBe(1);
  });

  it("drives the STREAMING DELAY / TIME through the delay params object", () => {
    const on = bindControl(model, plan, "bus.stream/delayOn")!;
    on.set(1);
    expect(plan.nodeParams["bus.stream"]?.delay?.on).toBe(true);
    expect(on.get()).toBe(1);
    on.set(0);
    expect(plan.nodeParams["bus.stream"]?.delay?.on).toBe(false);
    const time = bindControl(model, plan, "bus.stream/delayTime")!;
    const ms = (): number | undefined => plan.nodeParams["bus.stream"]?.delay?.time;
    time.set(0);
    expect(ms()).toBe(1);
    time.set(1);
    expect(ms()).toBe(1000);
    // The switch beside it is left as it was.
    expect(plan.nodeParams["bus.stream"]?.delay?.on).toBe(false);
    // Every wire position lands on the unit's 0.01 ms grid and reads back as itself.
    const off: string[] = [];
    for (let i = 0; i <= 16383; i += 7) {
      time.set(i / 16383);
      const v = ms()!;
      if (Math.abs(v * 100 - Math.round(v * 100)) > 1e-9) off.push(`${i}: ${v} off the grid`);
      if (Math.round(time.get() * 16383) !== i) off.push(`${i}: reads back ${time.get() * 16383}`);
    }
    expect(off).toEqual([]);
  });
});

describe("channel tuning screen parameters", () => {
  it("lists GATE / COMP / EQ under processor and band scopes", () => {
    const ids = new Set(listControls(model, plan).map((c) => c.id));
    for (const id of [
      "ch1/threshold@gate",
      "ch1/range@gate",
      "ch1/attack@gate",
      "ch1/hold@gate",
      "ch1/decay@gate",
      "ch1/threshold@comp",
      "ch1/ratio@comp",
      "ch1/gain@comp",
      "ch1/autoMakeup@comp",
      "ch1/oneKnob@comp",
      "ch1/oneKnobLevel@comp",
      "ch1/oneKnob@eq",
      "ch1/oneKnobLevel@eq",
      "ch1/bandOn@eq.low",
      "ch1/freq@eq.low",
      "ch1/q@eq.low",
      "ch1/gain@eq.high",
    ])
      expect(ids, id).toContain(id);
    // The EQ exists on the buses too; GATE / COMP are MONO IN-channel features.
    expect(ids).toContain("bus.stereo/gain@eq.low");
    expect(ids).toContain("bus.mix1/freq@eq.high");
    expect(ids).not.toContain("bus.stereo/threshold@gate");
    expect(ids).not.toContain("ch_5_6/threshold@comp");
    // The enum dropdowns (knee / filter type / 1-knob type) are deliberately absent.
    expect(ids).not.toContain("ch1/knee@comp");
    expect(ids).not.toContain("ch1/type@eq.low");
  });

  // The morphing bank's scopes, and the one row inside it that offers no control at all.
  // A shelf has no Q on the device — the screen shows that row locked and says why — so a
  // mapping onto it would drive nothing and report back the value it invented. The
  // catalog's `continue` is the only thing that keeps it out, and nothing read it.
  it("scopes the morphing strip's parameters, and offers no Q on a shelf", () => {
    const p = defaultPlan("URX44V");
    p.nodeParams.ch1 = { ...p.nodeParams.ch1, compEqType: COMP_EQ_SSMCS };
    const ids = new Set(listControls(model, p).map((c) => c.id));
    for (const id of [
      // The strip's own master carries no scope: it is the chip beside GATE / COMP / EQ
      // on the strip, not a parameter inside one of the faces.
      "ch1/ssmcsOn",
      "ch1/compDrive@ssmcs",
      "ch1/morphing@ssmcs",
      "ch1/outGain@ssmcs",
      "ch1/attack@ssmcs.comp",
      "ch1/ratio@ssmcs.comp",
      "ch1/sideChain@ssmcs.sc",
      "ch1/q@ssmcs.sc",
      "ch1/freq@ssmcs.sc",
      "ch1/bandOn@ssmcs.eq.low",
      "ch1/freq@ssmcs.eq.low",
      "ch1/gain@ssmcs.eq.high",
      "ch1/q@ssmcs.eq.mid",
    ])
      expect(ids, id).toContain(id);
    // The two shelves, and only the two: MID's Q above is the positive control, so a
    // catalog that dropped every band Q would fail rather than satisfy this.
    expect(ids).not.toContain("ch1/q@ssmcs.eq.low");
    expect(ids).not.toContain("ch1/q@ssmcs.eq.high");
    // The knee is an enum, absent for the same reason COMP's is.
    expect(ids).not.toContain("ch1/knee@ssmcs.comp");
    // And the bank is exclusive: the channel is in SSMCS, so the shipped screens' own
    // controls are not listed for it while the other bank's channels keep theirs.
    expect(ids).not.toContain("ch1/threshold@comp");
    expect(ids).toContain("ch2/threshold@comp");
  });

  // Both spellings sit on one node: the section master in the bare node scope, the values
  // it tunes under a scope of their own.
  it("lists a ducker's four values under its own scope, beside its unscoped master", () => {
    const ids = new Set(listControls(model, plan).map((c) => c.id));
    // EVERY ducker, not the first: the branch keys on the node KIND, so a case naming one
    // node passes a catalogue that names one node.
    const duckers = model.nodes.filter((n) => n.kind === "ducker").map((n) => n.id);
    expect(duckers.length, "URX44V hangs one ducker under each stereo pair").toBe(4);
    for (const d of duckers) {
      for (const id of [`${d}/duckerOn`, ...["range", "attack", "decay", "threshold"].map((k) => `${d}/${k}@ducker`)])
        expect(ids, id).toContain(id);
    }
    // A ducker has no HOLD, and it is not a strip: no fader, no sends. The four ids above
    // are the positive control for both — a catalogue offering nothing would satisfy these.
    expect(ids).not.toContain("out.ducker1/hold@ducker");
    expect(ids).not.toContain("out.ducker1/level");
    // …and the values stay on the hung node rather than moving to the channel it attenuates.
    expect(ids).not.toContain("ch_5_6/threshold@ducker");
  });

  it("snaps to the field table's own grid, so MIDI and the slider agree at a grid point", () => {
    // GATE threshold: -72 … 0 dB in 1 dB steps.
    const thr = bindControl(model, plan, "ch1/threshold@gate")!;
    thr.set(0);
    expect(plan.nodeParams.ch1?.gate?.threshold).toBe(-72);
    thr.set(1);
    expect(plan.nodeParams.ch1?.gate?.threshold).toBe(0);
    thr.set(0.5);
    expect(plan.nodeParams.ch1?.gate?.threshold).toBe(-36);
    expect(thr.get()).toBeCloseTo(0.5, 6);
    // COMP makeup gain: 0 … +18 dB in 0.5 dB steps, no float dust.
    const gain = bindControl(model, plan, "ch1/gain@comp")!;
    gain.set(0.25);
    expect(plan.nodeParams.ch1?.comp?.gain).toBe(4.5);
    // An EQ band frequency is logarithmic: the midpoint is the geometric one, not
    // 10 kHz — a linear mapping would resolve nothing at the bottom of the range.
    const freq = bindControl(model, plan, "ch1/freq@eq.low")!;
    freq.set(0);
    expect(plan.nodeParams.ch1?.eqBands?.[0]?.freq).toBe(20);
    freq.set(1);
    expect(plan.nodeParams.ch1?.eqBands?.[0]?.freq).toBe(20000);
    freq.set(0.5);
    expect(plan.nodeParams.ch1?.eqBands?.[0]?.freq).toBe(632);
    expect(freq.get()).toBeCloseTo(0.5, 3);
    // A band's Q runs along the knob's stops, twelve an octave from 0.50 to 16.00, so the
    // middle of the travel is the stop 2.5 octaves up, and a Q held between two stops reads
    // as the position of the stop nearest it.
    const q = bindControl(model, plan, "ch1/q@eq.lowMid")!;
    q.set(0);
    expect(plan.nodeParams.ch1?.eqBands?.[1]?.q).toBe(0.5);
    q.set(1);
    expect(plan.nodeParams.ch1?.eqBands?.[1]?.q).toBe(16);
    q.set(0.5);
    expect(plan.nodeParams.ch1?.eqBands?.[1]?.q).toBe(2.83);
    plan.nodeParams.ch1!.eqBands![1]!.q = 0.7;
    expect(q.get()).toBeCloseTo(6 / 60, 6);
    // A ducker threshold: -60 … 0 dB in 1 dB steps, a shorter domain than the GATE's
    // above, and stored on the ducker node rather than on the channel it attenuates.
    const duck = bindControl(model, plan, "out.ducker1/threshold@ducker")!;
    duck.set(0.5);
    expect(plan.nodeParams["out.ducker1"]?.ducker?.threshold).toBe(-30);
    expect(duck.get()).toBeCloseTo(0.5, 6);
  });

  // A full-scale message may not write past the field's own maximum. `min + round(span /
  // step) * step` lands beyond it wherever the rounded last step overshoots, and the plan
  // then holds a value the screen's slider stops short of — the panel and the document
  // disagreeing about one control, with nothing on the load path bounding it back
  // (`plan-validate.ts` reads the FX channel's windows and no others). Asked of every field
  // the three flat tables carry, on every model: the rule is the codec's, not these four
  // fields', and which fields overshoot moves with the tables.
  it.each(["URX22", "URX44", "URX44V"] as const)("writes nothing outside a field's range on %s", (id) => {
    const m = getModel(id);
    const p = defaultPlan(id);
    ensureFixedConnections(m, p);
    const outside: string[] = [];
    const unwritten: string[] = [];
    const swept = new Map<string, number>();
    const sweep = (nodeId: string, scope: string, fields: readonly DynField[]): void => {
      for (const f of fields) {
        const c = bindControl(m, p, controlId(nodeId, f.key as ControlParam, scope));
        if (!c || c.kind !== "continuous") continue;
        for (const v of [0, 0.5, 1]) {
          // A refused write is not an out-of-range one: `subDyn` answers false rather than
          // writing while a control is locked, and the value it left behind is whatever the
          // plan already held. Counted separately, or a locked control with no seeded value
          // reports as a range failure and names the wrong defect.
          if (!c.set(v)) continue;
          swept.set(scope, (swept.get(scope) ?? 0) + 1);
          const sub = (p.nodeParams[nodeId] ?? {}) as Record<string, Record<string, number> | undefined>;
          const held = sub[scope]?.[f.key];
          if (held === undefined) unwritten.push(`${c.id} @${v}`);
          else if (held < f.min || held > f.max) outside.push(`${c.id} @${v} = ${held} (${f.min}..${f.max})`);
        }
      }
    };
    for (const n of m.nodes) {
      if (n.kind === "ducker") sweep(n.id, DUCKER_SCOPE, DUCKER_FIELDS);
      const dyn = channelDynamics(m, n.id, COMP_EQ_COMP_FIRST);
      if (!dyn) continue;
      sweep(n.id, GATE_SCOPE, dyn.gate);
      if (dyn.comp) sweep(n.id, COMP_SCOPE, dyn.comp);
    }
    // The positive control, per TABLE: an empty offender list says nothing unless every one
    // of the three was read, and a floor over the total is satisfied by the other two —
    // dropping the ducker branch left 60 swept and the case green.
    for (const scope of [GATE_SCOPE, COMP_SCOPE, DUCKER_SCOPE]) {
      expect(swept.get(scope) ?? 0, `${scope} contributed no control to the sweep`).toBeGreaterThan(0);
    }
    // A write this accepted and did not land is its own defect, and reads as one.
    expect(unwritten).toEqual([]);
    expect(outside).toEqual([]);
  });

  it("writes one band without disturbing the other three", () => {
    // The bands are one array, and the seed fills all four: writing LOW must not
    // rebuild the entry beside it.
    const before = structuredClone(plan.nodeParams.ch1?.eqBands?.[1]);
    bindControl(model, plan, "ch1/gain@eq.high")!.set(1);
    bindControl(model, plan, "ch1/gain@eq.low")!.set(0);
    expect(plan.nodeParams.ch1?.eqBands?.[3]?.gain).toBe(18);
    expect(plan.nodeParams.ch1?.eqBands?.[0]?.gain).toBe(-18);
    expect(plan.nodeParams.ch1?.eqBands?.[1]).toEqual(before);
  });

  it("refuses the values the device owns while COMP 1-knob is on", () => {
    const thr = bindControl(model, plan, "ch1/threshold@comp")!;
    const auto = bindControl(model, plan, "ch1/autoMakeup@comp")!;
    const level = bindControl(model, plan, "ch1/oneKnobLevel@comp")!;
    // 1-knob off: the level does nothing, everything else is the operator's.
    expect(level.set(0.5)).toBe(false);
    expect(thr.set(0.5)).toBe(true);
    expect(auto.set(1)).toBe(true);
    bindControl(model, plan, "ch1/oneKnob@comp")!.set(1);
    // 1-knob on: the device computes threshold / ratio / gain and cannot be told
    // about Auto Makeup; only the level is left.
    expect(thr.set(0.9)).toBe(false);
    expect(bindControl(model, plan, "ch1/ratio@comp")!.set(0.9)).toBe(false);
    // …and holds attack and release where the switch put them.
    expect(bindControl(model, plan, "ch1/attack@comp")!.set(0.9)).toBe(false);
    expect(bindControl(model, plan, "ch1/release@comp")!.set(0.9)).toBe(false);
    expect(auto.set(0)).toBe(false);
    expect(level.set(0.5)).toBe(true);
    expect(plan.nodeParams.ch1?.comp?.oneKnobLevel).toBe(50);
  });

  // The unit's switch sets attack, release, Auto Makeup and the level; a controller's press is
  // the same switch, so the plan takes the same values, and a press that turns it off moves
  // only the switch.
  it("takes attack, release, Auto Makeup and the level to the knob's values as COMP 1-knob comes on", () => {
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      comp: { ...plan.nodeParams.ch1?.comp, attack: 10, release: 100, autoMakeup: true, oneKnobLevel: 60 },
    };
    const knob = bindControl(model, plan, "ch1/oneKnob@comp")!;
    expect(knob.set(1)).toBe(true);
    expect(plan.nodeParams.ch1?.comp).toMatchObject({
      oneKnob: true,
      attack: 24.87,
      release: 295.5,
      autoMakeup: false,
      oneKnobLevel: 0,
    });
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, comp: { ...plan.nodeParams.ch1?.comp, oneKnobLevel: 40 } };
    // A second press of ON is the switch the unit already holds.
    expect(knob.set(1)).toBe(true);
    expect(plan.nodeParams.ch1?.comp?.oneKnobLevel).toBe(40);
    expect(knob.set(0)).toBe(true);
    expect(plan.nodeParams.ch1?.comp).toMatchObject({
      oneKnob: false,
      attack: 24.87,
      release: 295.5,
      oneKnobLevel: 40,
    });
  });

  it("refuses the band values while EQ 1-knob is on", () => {
    const gain = bindControl(model, plan, "ch1/gain@eq.low")!;
    expect(gain.set(0.75)).toBe(true);
    bindControl(model, plan, "ch1/oneKnob@eq")!.set(1);
    expect(gain.set(0.25)).toBe(false);
    expect(bindControl(model, plan, "ch1/bandOn@eq.low")!.set(0)).toBe(false);
    expect(bindControl(model, plan, "ch1/oneKnobLevel@eq")!.set(0.4)).toBe(true);
    expect(plan.nodeParams.ch1?.eqOneKnob?.level).toBe(40);
  });

  it("refuses Q and gain the filter type does not read", () => {
    const q = bindControl(model, plan, "ch1/q@eq.low")!;
    const gain = bindControl(model, plan, "ch1/gain@eq.low")!;
    // LOW ships as a shelf: a shelf reads no Q, but does read gain.
    expect(q.set(0.5)).toBe(false);
    expect(gain.set(0.5)).toBe(true);
    // A pass filter reads neither.
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, eqBands: [{ type: EQ_TYPE_PASS }] };
    expect(bindControl(model, plan, "ch1/q@eq.low")!.set(0.5)).toBe(false);
    expect(bindControl(model, plan, "ch1/gain@eq.low")!.set(0.5)).toBe(false);
    // A mid band is fixed peaking, which reads both.
    expect(bindControl(model, plan, "ch1/q@eq.lowMid")!.set(0.5)).toBe(true);
    expect(bindControl(model, plan, "ch1/gain@eq.lowMid")!.set(0.5)).toBe(true);
  });

  it("refuses a stereo channel's EQ at the rates the device bypasses it", () => {
    // At 176.4 / 192 kHz a stereo channel's EQ passes the signal untouched while
    // still storing and returning its parameters.
    const gain = bindControl(model, plan, "ch_5_6/gain@eq.low")!;
    expect(gain.set(0.75)).toBe(true);
    plan.sampleRate = 192000;
    expect(bindControl(model, plan, "ch_5_6/gain@eq.low")!.set(0.25)).toBe(false);
    expect(bindControl(model, plan, "ch_5_6/oneKnob@eq")!.set(1)).toBe(false);
    // A mono channel's EQ is unaffected by the rate.
    expect(bindControl(model, plan, "ch1/gain@eq.low")!.set(0.25)).toBe(true);
    // The 1-knob Level carries a lock of its own (the knob being off), which the rate joins.
    // With the knob on, the rate is the only thing that refuses it.
    plan.nodeParams.ch_5_6 = { ...plan.nodeParams.ch_5_6, eqOneKnob: { on: true, type: 0, level: 20 } };
    const level = (): boolean => bindControl(model, plan, "ch_5_6/oneKnobLevel@eq")!.set(0.4);
    expect(level(), "at 192 kHz with the knob on").toBe(false);
    expect(plan.nodeParams.ch_5_6?.eqOneKnob?.level).toBe(20);
    plan.sampleRate = 48000;
    expect(level(), "at 48 kHz with the knob on").toBe(true);
    expect(plan.nodeParams.ch_5_6?.eqOneKnob?.level).not.toBe(20);
  });

  it("drops COMP entirely in SSMCS mode, keeping GATE and losing the EQ", () => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, compEqType: COMP_EQ_SSMCS };
    expect(bindControl(model, plan, "ch1/threshold@comp")).toBeNull();
    expect(bindControl(model, plan, "ch1/gain@eq.low")).toBeNull();
    expect(bindControl(model, plan, "ch1/threshold@gate")).not.toBeNull();
  });
});

/**
 * A write this catalog accepts reaches the wire.
 *
 * Everything above asks whether an id resolves and whether a value round-trips through
 * the control's own `get`, and BOTH are satisfied by a control that reads and writes one
 * key of its own that nothing else knows about. The value then never reaches
 * `planToCommands`, the screen never moves, and the controller's own feedback confirms
 * the position it invented — because the feedback reads the same private key back.
 *
 * That is what the SSMCS side-chain controls did: the screen flattens `ssmcs.sc.q` onto
 * the key `scQ` to keep it apart from the compressor's rows, and the catalog translated
 * that back for the ID but not for the PLAN KEY. Every assertion above passed. So this
 * one is stated from OUTSIDE the catalog — move the control, and require the commands
 * the plan implies to differ.
 */
describe("every writable control reaches the device", () => {
  /** Move to a value the control is not already at, so a no-op cannot pass. A toggle
   *  has to be flipped rather than nudged: it reads `>= 0.5`, so 0 -> 0.4 writes the
   *  state it already had and every toggle would report itself inert. */
  const away = (c: { kind: string; get(): number }): number =>
    c.kind === "toggle" ? 1 - c.get() : c.get() > 0.5 ? c.get() - 0.4 : c.get() + 0.4;
  const shape = (list: ReturnType<typeof planToCommands>): string =>
    list.map((c) => `${c.name}:${c.x}:${c.y}=${c.vdValue}`).join(",");

  it.each(["URX22", "URX44", "URX44V"] as const)("on %s, with both COMP/EQ banks in play", (modelId) => {
    const m = getModel(modelId);
    const p = defaultPlan(modelId);
    ensureFixedConnections(m, p);
    // One mono channel into the morphing bank, so both banks' controls are listed: a
    // plan carrying only one of them leaves the other's half of this unasked.
    p.nodeParams.ch1 = { ...p.nodeParams.ch1, compEqType: COMP_EQ_SSMCS };
    // Every output bus on Flex12GEQ: on 4band PEQ a bus keeps its GEQ values off the wire by
    // design, and each of them would read as inert here.
    for (const id of Object.keys(GEQ_BUSES)) p.nodeParams[id] = { ...p.nodeParams[id], eqType: EQ_TYPE_GEQ };

    const inert: string[] = [];
    let moved = 0;
    let planOnly = 0;
    for (const desc of listControls(m, p)) {
      // A STEREO GEQ band above 20 Hz is the plan's alone: the control link takes no write to it
      // (known-issues.md), so a move of it reaches no command by design.
      const geq = parseGeqScope(desc.scope);
      if (geq?.band != null && !geqBandWritable(desc.node, geq.band)) {
        planOnly++;
        continue;
      }
      const c = bindControl(m, p, desc.id)!;
      const before = shape(planToCommands(m, p));
      // A control the device owns refuses the write outright; that refusal is its own
      // assertion elsewhere, and it is not what this one is about.
      if (!c.set(away(c))) continue;
      moved++;
      if (shape(planToCommands(m, p)) === before) inert.push(desc.id);
    }
    // The positive control: a run that wrote nothing would report no inert control
    // either, and read exactly like a pass.
    expect(moved).toBeGreaterThan(0);
    expect(inert).toEqual([]);
    expect(planOnly, "STEREO's thirty bands above 20 Hz, on each side").toBe(60);
  });
});

describe("an output bus's Flex12GEQ", () => {
  const live = (on: boolean): CueAccess => ({ has: () => false, set: () => {}, enabled: () => on });
  const gain = (id: string, side: number, x: number): number => geqSideState(plan.nodeParams[id], side).gains[x];

  it("offers each side's [GEQ] and thirty-one band gains on the three buses, and nothing elsewhere", () => {
    const ids = listControls(model, plan).map((c) => c.id);
    for (const bus of ["bus.stereo", "bus.mix1", "bus.mix2"]) {
      for (const side of ["l", "r"]) {
        expect(ids).toContain(`${bus}/geqOn@geq.${side}`);
        expect(ids.filter((id) => id.startsWith(`${bus}/gain@geq.${side}.`))).toHaveLength(31);
      }
    }
    expect(ids.filter((id) => id.includes("@geq.") && !/^bus\.(stereo|mix[12])\//.test(id))).toEqual([]);
    expect(bindControl(model, plan, "bus.stereo/gain@geq.l.31"), "no 32nd band").toBeNull();
  });

  it("moves a band on 0.5 dB steps across its side's limit, and takes the other side along while linked", () => {
    plan.nodeParams["bus.mix1"]!.geq!.link = GEQ_LINK_L_TO_R;
    const c = bindControl(model, plan, "bus.mix1/gain@geq.l.17")!;
    expect(c.get()).toBe(0.5);
    expect(c.set(1)).toBe(true);
    expect([gain("bus.mix1", 0, 17), gain("bus.mix1", 1, 17)], "linked L → R").toEqual([15, 15]);
    expect(c.alsoWrote?.()).toEqual(["geq.sides.1.bands.17.gain"]);
    plan.nodeParams["bus.mix1"]!.geq!.link = GEQ_LINK_OFF;
    expect(c.set(0.25)).toBe(true);
    expect([gain("bus.mix1", 0, 17), gain("bus.mix1", 1, 17)]).toEqual([-7.5, 15]);
    expect(c.alsoWrote?.()).toEqual([]);
    plan.nodeParams["bus.mix1"]!.geq!.sides![0].limit = 3; // -24 dB
    expect(c.set(0)).toBe(true);
    expect(gain("bus.mix1", 0, 17)).toBe(-24);
  });

  it("refuses a thirteenth band away from 0 dB, and frees one when a band returns", () => {
    for (let x = 0; x < 12; x++) expect(bindControl(model, plan, `bus.stereo/gain@geq.r.${x}`)!.set(0.25)).toBe(true);
    const thirteenth = bindControl(model, plan, "bus.stereo/gain@geq.r.20")!;
    expect(thirteenth.set(0.25)).toBe(false);
    expect(gain("bus.stereo", 1, 20)).toBe(0);
    expect(bindControl(model, plan, "bus.stereo/gain@geq.r.3")!.set(0.5)).toBe(true);
    expect(thirteenth.set(0.25)).toBe(true);
  });

  it("refuses STEREO's bands above 20 Hz while Live sync is up, and no other band", () => {
    const at = (id: string, on: boolean) => bindControl(model, plan, id, live(on))!;
    expect(at("bus.stereo/gain@geq.l.1", true).set(0.75)).toBe(false);
    expect(at("bus.stereo/gain@geq.l.0", true).set(0.75)).toBe(true);
    expect(at("bus.mix2/gain@geq.l.30", true).set(0.75)).toBe(true);
    expect(at("bus.stereo/gain@geq.l.1", false).set(0.75), "offline it is a plan edit").toBe(true);
  });

  it("refuses every GEQ write above 48 kHz", () => {
    plan.sampleRate = 96000;
    expect(bindControl(model, plan, "bus.mix1/gain@geq.l.0")!.set(1)).toBe(false);
    expect(bindControl(model, plan, "bus.mix1/geqOn@geq.l")!.set(0)).toBe(false);
    expect(geqSideState(plan.nodeParams["bus.mix1"], 0).on).toBe(true);
  });

  it("reads a GEQ scope's side and band, and refuses a band past the 31", () => {
    expect(parseGeqScope("geq.r")).toEqual({ side: 1, band: null });
    expect(parseGeqScope("geq.l.30")).toEqual({ side: 0, band: 30 });
    expect(parseGeqScope("geq.l.31")).toBeNull();
    expect(parseGeqScope("eq.low")).toBeNull();
    expect(parseGeqScope(undefined)).toBeNull();
  });

  it("switches one side's [GEQ] only, whatever the link", () => {
    plan.nodeParams["bus.mix2"]!.geq!.link = GEQ_LINK_L_TO_R;
    const c = bindControl(model, plan, "bus.mix2/geqOn@geq.r")!;
    expect(c.get()).toBe(1);
    expect(c.set(0)).toBe(true);
    expect(c.get()).toBe(0);
    expect([geqSideState(plan.nodeParams["bus.mix2"], 0).on, geqSideState(plan.nodeParams["bus.mix2"], 1).on]).toEqual([
      true,
      false,
    ]);
  });
});

// What a feedback message crossing the wire does to the value it left from. If the decoded
// value snaps to a DIFFERENT plan value, the echo of that message is an edit rather than a
// no-op, and under Live sync it reaches the unit. At 7 bits a whole class of controls does
// (the tuning screens' EQ frequency and Q, GATE attack / hold / decay, COMP attack / release,
// DUCKER attack), which is why the engine arms a one-shot echo guard on the 7-bit forms;
// architecture.md "External MIDI control" carries the reading. At 14 bits the engine
// refuses an incoming position equal to the one the plan's value encodes to, and the last
// case here drives that through the engine on the values a plan holds. The cases before it
// pin the codecs: a position `set` lands on reads back as that position, a field's own
// ends hold, and a stop table is hit at every position.
describe("feedback round trip", () => {
  const STEPS = 257; // finer than 7-bit, so every CC bucket is entered from both sides
  /** Any 14-bit address; `wireRaw` reads only its resolution here. */
  const PAIR = { type: "cc14", channel: 0, controller: 7 } as const;

  /** A plan with one mono channel in the morphing bank. On the factory plan no channel is
   *  in SSMCS mode, so the strip's own continuous controls — Comp Drive, Morphing, Out
   *  Gain, the compressor's, the side-chain filter's and each band's — are not listed at
   *  all, and none of them had ever been asked whether its 14-bit round trip is exact. */
  const seeded = (id: "URX22" | "URX44" | "URX44V"): Plan => {
    const p = defaultPlan(id);
    p.nodeParams.ch1 = { ...p.nodeParams.ch1, compEqType: COMP_EQ_SSMCS };
    return p;
  };

  // What the round-trip sweep cannot see, stated where it is blind. It compares `c.get()`
  // either side of the trip, and the FX delay time's codec snaps its READING to the wire's
  // grid — so a value between two positions reads as unchanged there while a write of that
  // position moves the plan underneath it. Pinned here at the codec: that write moves it by
  // at most one raw, and a second lands where the first did. Through the engine, a message at
  // the position a value already reads at edits nothing (the held-value case below).
  it("snaps the FX delay time to the wire grid once, and no further", () => {
    const m = getModel("URX44V");
    const plan = seeded("URX44V");
    ensureFixedConnections(m, plan);
    const id = controlId("bus.fx2", "fx", "fx.delay");
    const c = bindControl(m, plan, id)!;
    const raw = (): number => plan.nodeParams["bus.fx2"]!.fxEffect!.params!.delay!;
    // Deliberately OFF the wire grid — the factory default is one such value, which is why
    // it is the seed: the case has to fail if the snap ever grows past a raw.
    plan.nodeParams["bus.fx2"]!.fxEffect!.params = { ...plan.nodeParams["bus.fx2"]!.fxEffect!.params, delay: 5000 };
    const echo = (): void => {
      expect(c.set(wireRaw(PAIR, c.get()) / wireSteps(PAIR))).toBe(true);
    };
    echo();
    const settled = raw();
    expect(Math.abs(settled - 5000), "one echo moves it by at most one raw").toBeLessThanOrEqual(1);
    echo();
    echo();
    expect(raw(), "and no further: the snapped value is on the grid").toBe(settled);
  });

  /** Every GATE / COMP / DUCKER field a model binds a control for, with its id and where the
   *  plan keeps its value. */
  type Row = { cid: string; node: string; scope: string; f: DynField };
  const dynRows = (id: "URX22" | "URX44" | "URX44V", p: Plan): Row[] => {
    const m = getModel(id);
    const rows: Row[] = [];
    const collect = (node: string, scope: string, fields: readonly DynField[]): void => {
      for (const f of fields) {
        const cid = controlId(node, f.key as ControlParam, scope);
        if (bindControl(m, p, cid)) rows.push({ cid, node, scope, f });
      }
    };
    for (const n of m.nodes) {
      if (n.kind === "ducker") collect(n.id, DUCKER_SCOPE, DUCKER_FIELDS);
      const dyn = channelDynamics(m, n.id, COMP_EQ_COMP_FIRST);
      if (!dyn) continue;
      collect(n.id, GATE_SCOPE, dyn.gate);
      if (dyn.comp) collect(n.id, COMP_SCOPE, dyn.comp);
    }
    return rows;
  };

  // Both ends of every field are reachable from the wire and hold through an echo. Full scale
  // is the field's own maximum and zero its minimum — for a field with a stop table, its top
  // and bottom stops, which are the unit's own ceiling and floor — and a reading the UNIT
  // reports at either end is a fixed point: `vdToHold(196000)` is 1960, and a write of the
  // position that reading sits at lands back on 1960. The sweep below cannot see that: it only
  // ever offers values `set` produced, and a seeded reading is not one of them.
  it.each(["URX22", "URX44", "URX44V"] as const)("holds a field's own ends through an echo on %s", (id) => {
    const m = getModel(id);
    const p = seeded(id);
    ensureFixedConnections(m, p);
    const held = (nodeId: string, scope: string, key: string): number | undefined =>
      ((p.nodeParams[nodeId] ?? {}) as Record<string, Record<string, number> | undefined>)[scope]?.[key];
    const seedAt = (nodeId: string, scope: string, key: string, v: number): void => {
      const np = (p.nodeParams[nodeId] ??= {}) as Record<string, Record<string, number>>;
      np[scope] = { ...(np[scope] ?? {}), [key]: v };
    };
    const rows = dynRows(id, p);
    // The positive controls: both kinds of field are in the population, or the assertions
    // below are about whichever kind is left.
    expect(rows.filter((r) => r.f.steps !== undefined).length, "no field carries a stop table").toBeGreaterThan(0);
    expect(rows.filter((r) => r.f.steps === undefined).length, "every field carries a stop table").toBeGreaterThan(0);

    for (const { cid, node, scope, f } of rows) {
      const c = bindControl(m, p, cid)!;
      for (const [v, end] of [
        [1, f.max],
        [0, f.min],
      ] as const) {
        expect(c.set(v), cid).toBe(true);
        expect(held(node, scope, f.key), `${cid} at ${v}`).toBe(end);
        seedAt(node, scope, f.key, end);
        expect(c.set(wireRaw(PAIR, c.get()) / wireSteps(PAIR)), cid).toBe(true);
        expect(held(node, scope, f.key), `${cid} moved under a 14-bit echo of ${end}`).toBe(end);
      }
    }
  });

  // A field whose values are a STOP TABLE is driven by the same codec, and what it must not
  // do is land between two stops: the unit has no setting there, and a controller sweeping
  // the fader would author one at every position the table does not hold. Asked at every
  // position of both wire resolutions, and in both directions — nothing off the table is
  // reachable, and at 14 bits nothing on it is unreachable — because a codec that answered
  // one value for every input would satisfy only the first. A 7-bit controller has fewer
  // positions than the longer tables have stops, so there the ends are what is asked.
  it.each(["URX22", "URX44", "URX44V"] as const)("lands on a stop at every wire position on %s", (id) => {
    const m = getModel(id);
    const p = seeded(id);
    ensureFixedConnections(m, p);
    const held = (nodeId: string, scope: string, key: string): number =>
      ((p.nodeParams[nodeId] ?? {}) as Record<string, Record<string, number>>)[scope][key];
    const rows = dynRows(id, p).filter((r) => r.f.steps !== undefined);
    // The ratio and the seven time values, on the first channel that has them and the first
    // ducker: the codec is one per field table, so another channel asks nothing new.
    const firstOf = new Map<string, Row>();
    for (const r of rows) {
      const kind = `${r.scope}/${r.f.key}`;
      if (!firstOf.has(kind)) firstOf.set(kind, r);
    }
    const wanted = ["ratio@comp", "attack@comp", "release@comp", "attack@gate", "hold@gate", "decay@gate"];
    if (m.nodes.some((n) => n.kind === "ducker")) wanted.push("attack@ducker", "decay@ducker");
    expect(
      [...firstOf.values()].map((r) => `${r.f.key}@${r.scope}`).sort(),
      "the fields carrying a stop table",
    ).toEqual(wanted.sort());

    for (const { cid, node, scope, f } of firstOf.values()) {
      const stops = f.steps!;
      const table = new Set(stops);
      const c = bindControl(m, p, cid)!;
      for (const steps of [127, 16383]) {
        const reached = new Set<number>();
        const off: string[] = [];
        for (let i = 0; i <= steps; i++) {
          if (!c.set(i / steps)) off.push(`wire ${i}/${steps} refused`);
          const v = held(node, scope, f.key);
          if (!table.has(v)) off.push(`wire ${i}/${steps} landed at ${v}`);
          reached.add(v);
        }
        expect(off, `${cid}: off the table`).toEqual([]);
        expect(reached.has(stops[0]), `${cid}: the bottom stop at ${steps}`).toBe(true);
        expect(reached.has(stops[stops.length - 1]), `${cid}: the top stop at ${steps}`).toBe(true);
        if (steps === 16383)
          expect(
            [...reached].sort((a, b) => a - b),
            `${cid}: every stop is reachable from a 14-bit wire`,
          ).toEqual([...stops]);
      }
    }
  });

  it.each(["URX22", "URX44", "URX44V"] as const)("is exact at 14 bits for every %s control", (id) => {
    const m = getModel(id);
    const offenders = new Set<string>();
    const listed = listControls(m, seeded(id)).filter((d) => d.kind === "continuous");
    // The positive control for the seeding: the strip's own controls have to be among the
    // ones swept, or this case has quietly gone back to the factory plan's set.
    expect(listed.filter((d) => d.id.includes("@ssmcs")).length).toBeGreaterThan(10);
    for (const desc of listed) {
      // One plan per control: `set` is absolute, so a sweep cannot accumulate, but a
      // neighbouring control's writes could change what this one is allowed to hold.
      const p = seeded(id);
      ensureFixedConnections(m, p);
      const c = bindControl(m, p, desc.id);
      if (!c) continue;
      for (let i = 0; i < STEPS; i++) {
        if (!c.set(i / (STEPS - 1))) continue; // device-locked in this plan
        const v = c.get();
        // The engine's own encoder, not a copy of it: a pin that re-implements the
        // encoding keeps passing against an encoding the engine no longer uses, which
        // is the one failure it exists to catch.
        const raw = wireRaw(PAIR, v);
        if (!c.set(raw / wireSteps(PAIR))) continue;
        if (c.get() !== v) offenders.add(desc.id);
      }
    }
    expect([...offenders]).toEqual([]);
  });

  // The engine's own decision, asked of the values a plan HOLDS rather than of values `set`
  // produced: a feedback pass at 14 bits with every byte it sends fed straight back, the way a
  // reflecting transport returns it, on each continuous control in turn. The populations are
  // the factory capture (what a unit at its factory state reads back as), the morphing bank, a
  // 0.1 dB fine-mode step on every COMP and EQ band gain, every insert effect on every node that
  // offers it and every FX type — most of them off the codec's grid, so applying an echo would
  // move the value, and while live write the move to the unit.
  it.each(["URX22", "URX44", "URX44V"] as const)("edits nothing on a 14-bit echo of a held value, %s", (id) => {
    const m = getModel(id);
    type Addr = { type: "cc14"; channel: 0; controller: 7 } | { type: "pitchbend"; channel: 0 };
    const ADDRS: Addr[] = [
      { type: "cc14", channel: 0, controller: 7 },
      { type: "pitchbend", channel: 0 },
    ];
    type Variant = { name: string; seed: (p: Plan) => void; pick: (cid: string) => boolean };
    const variants: Variant[] = [
      { name: "factory", seed: () => {}, pick: () => true },
      {
        name: "SSMCS",
        seed: (p) => void (p.nodeParams.ch1 = { ...p.nodeParams.ch1, compEqType: COMP_EQ_SSMCS }),
        pick: (cid) => cid.includes("@ssmcs"),
      },
      {
        name: "fine gains",
        seed: (p) => {
          for (const np of Object.values(p.nodeParams)) {
            if (!np) continue;
            if (np.comp) np.comp = { ...np.comp, gain: 2.3 };
            if (np.eqBands) np.eqBands = np.eqBands.map((b) => ({ ...b, gain: 2.3 }));
          }
        },
        pick: (cid) => /\/gain@(comp|eq\.)/.test(cid),
      },
    ];
    const effects = new Set<number>();
    for (const n of m.nodes) for (const o of insertFxControl(m, n.id)?.options ?? []) effects.add(o.value);
    effects.delete(INSERT_FX_NONE);
    for (const value of effects) {
      variants.push({
        name: `insert effect ${value}`,
        seed: (p) => {
          for (const n of m.nodes) {
            if (!insertFxControl(m, n.id)?.options.some((o) => o.value === value)) continue;
            p.nodeParams[n.id] = { ...p.nodeParams[n.id], insertFx: value, insertFxOn: true };
          }
        },
        pick: (cid) => cid.includes(`@${INSFX_SCOPE}.`),
      });
    }
    for (const [node, index] of Object.entries(FX_CHANNEL_NODE_INDEX)) {
      if (!m.nodes.some((n) => n.id === node)) continue;
      for (const type of fxEffectTypes(index)) {
        variants.push({
          name: `${node} ${type.label}`,
          seed: (p) => void (p.nodeParams[node] = { ...p.nodeParams[node], fxEffect: { type: type.value } }),
          pick: (cid) => cid.startsWith(`${node}/fx@${FX_SCOPE}.`),
        });
      }
    }

    const fresh = (v: Variant): Plan => {
      const p = defaultPlan(id);
      ensureFixedConnections(m, p);
      v.seed(p);
      return p;
    };
    /** Feed back what one 14-bit pass sends for `cid`, through `shift` (the identity for an
     *  echo), and answer whether the plan moved or `applied` fired. */
    const moves = (p: Plan, cid: string, addr: Addr, shift: (bytes: number[]) => number[] = (b) => b): boolean => {
      const before = JSON.stringify(p);
      const sent: number[][] = [];
      let applied = 0;
      const engine = new MidiEngine({
        resolve: (x) => bindControl(m, p, x),
        gate: () => null,
        refused: () => {},
        applied: () => void applied++,
        send: (bytes) => void sent.push(bytes),
        learned: () => {},
        learnPending: () => {},
        now: () => 0,
      });
      engine.setMappings([{ control: cid, addr, mode: "absolute" }]);
      engine.feedback(true, true);
      expect(sent.length, `${cid} sent nothing on ${addr.type}`).toBeGreaterThan(0);
      for (const bytes of sent) engine.onMessage(shift(bytes));
      return applied > 0 || JSON.stringify(p) !== before;
    };

    // The positive control: the same wiring sees a move when the message is NOT the echo — a
    // pitch bend 64 positions away from what was sent, on a control fine enough to take it.
    const away = (bytes: number[]): number[] => {
      const v = Math.min(16383, (bytes[1] | (bytes[2] << 7)) + 64);
      return [bytes[0], v & 0x7f, v >> 7];
    };
    expect(moves(fresh(variants[0]), controlId("ch1", "attack", GATE_SCOPE), ADDRS[1], away)).toBe(true);

    const offenders: string[] = [];
    const swept = new Set<string>();
    for (const v of variants) {
      let p = fresh(v);
      const ids = listControls(m, p)
        .filter((d) => d.kind === "continuous" && v.pick(d.id))
        .map((d) => d.id);
      expect(ids.length, `${v.name} lists no control to sweep`).toBeGreaterThan(0);
      for (const cid of ids) {
        swept.add(cid);
        for (const addr of ADDRS) {
          if (!moves(p, cid, addr)) continue;
          offenders.push(`${v.name} / ${addr.type} / ${cid}`);
          p = fresh(v);
        }
      }
    }
    // The populations the factory plan does not reach, named so a seeding that stops listing
    // them fails here rather than passing on a smaller sweep.
    expect([...swept].some((cid) => cid.endsWith(`@${INSFX_SCOPE}.compander.9`))).toBe(true);
    expect([...swept].some((cid) => cid.includes(`@${FX_SCOPE}.delay`))).toBe(true);
    expect([...swept].some((cid) => cid.includes("@ssmcs"))).toBe(true);
    expect(offenders).toEqual([]);
  });
});

// A mapping outlives the state that locked the control it names, and nothing on the MIDI
// side re-reads the screen. So each lock is asked here in BOTH directions from one mapping:
// the control is bound once, and the plan is moved under it.
describe("a mapping cannot reach past a lock the screen draws", () => {
  const holding = (node: string, sel: number, params: Record<number, number>, fam: InsertFxFamily): void => {
    const keyed: Record<string, number> = {};
    for (const [slot, v] of Object.entries(params)) keyed[insertFxParamKey(fam, Number(slot))] = v;
    plan.nodeParams[node] = { ...plan.nodeParams[node], insertFx: sel, insertFxParams: keyed };
  };
  const slotVal = (node: string, fam: InsertFxFamily, slot: number): number | undefined =>
    plan.nodeParams[node]?.insertFxParams?.[insertFxParamKey(fam, slot)];
  /** Drive a bound control and say whether it took, without asking the control twice. */
  const push = (cid: string, v: number): boolean => {
    const c = bindControl(model, plan, cid);
    if (!c) throw new Error(`no control ${cid}`);
    return c.set(v);
  };

  // Not a lock: the unit's own panel turns the delay time whichever way tempo Sync is set, and
  // keeps Sync on when it is turned. The control takes the value in every state, and during a
  // session with Sync on — the one state the plan's writer leaves the slot out — it also hands
  // the value to the unit.
  it("takes the FX delay time in every Sync state, and writes it to the unit under Sync during a session", () => {
    const cid = controlId("bus.fx2", "fx", "fx.delay");
    const d = fxParams(1024).find((x) => x.key === "delay")!;
    const hold = (sync: number): void => {
      plan.nodeParams["bus.fx2"] = {
        ...plan.nodeParams["bus.fx2"],
        fxEffect: { ...plan.nodeParams["bus.fx2"]?.fxEffect, type: 1024, params: { delay: 5000, sync } },
      };
    };
    const delay = (): number | undefined => plan.nodeParams["bus.fx2"]?.fxEffect?.params?.delay;
    const writes: number[][] = [];
    const access = (up: boolean) => ({
      has: () => false,
      set: () => undefined,
      enabled: () => up,
      writeHeld: (param: number, y: number, value: number) => {
        if (up) writes.push([param, y, value]);
      },
    });
    for (const sync of [0, 1])
      for (const up of [false, true]) {
        hold(sync);
        const at = `Sync ${sync ? "on" : "off"}, ${up ? "a session" : "no session"}`;
        writes.length = 0;
        expect(bindControl(model, plan, cid, access(up))!.set(0.75), at).toBe(true);
        expect(delay(), `${at}: the plan took it`).not.toBe(5000);
        expect(writes, `${at}: what went to the unit directly`).toEqual(
          sync && up ? [[685, d.slot, fxDescRawToSend(d, delay())]] : [],
        );
      }
  });

  it("refuses the slots the multi-band compressor's 1-knob is driving, and takes them back", () => {
    const th = MBC_BANDS[0].threshold;
    const cid = controlId("bus.stereo", "insfx", `insfx.mbc.${th}`);
    holding("bus.stereo", 1792, { [MBC_ONE_KNOB.on.slot]: 1, [th]: 100 }, "mbc");
    expect(push(cid, 0.75), "while the knob is on").toBe(false);
    expect(slotVal("bus.stereo", "mbc", th)).toBe(100);
    // The positive control: the same mapping, the same value, with the knob off.
    holding("bus.stereo", 1792, { [MBC_ONE_KNOB.on.slot]: 0, [th]: 100 }, "mbc");
    expect(push(cid, 0.75), "with the knob off").toBe(true);
    expect(slotVal("bus.stereo", "mbc", th)).not.toBe(100);
  });

  // The band bypasses are switches, bound through their own setter: the slider case above says
  // nothing about them. They are the only toggles the 1-knob drives.
  it.each(MBC_BANDS.map((b) => [b.band, b.bypass] as const))(
    "refuses the %s band's bypass while the 1-knob drives it, and takes it back",
    (_band, slot) => {
      const cid = controlId("bus.stereo", "insfx", `insfx.mbc.${slot}`);
      holding("bus.stereo", 1792, { [MBC_ONE_KNOB.on.slot]: 1, [slot]: 0 }, "mbc");
      expect(push(cid, 1), "while the knob is on").toBe(false);
      expect(slotVal("bus.stereo", "mbc", slot)).toBe(0);
      holding("bus.stereo", 1792, { [MBC_ONE_KNOB.on.slot]: 0, [slot]: 0 }, "mbc");
      expect(push(cid, 1), "with the knob off").toBe(true);
      expect(slotVal("bus.stereo", "mbc", slot)).toBe(1);
    },
  );

  // A controller is told the switch the way the write sends it, which is the question the lock
  // above asks of the same slot: a value the write sends as 0, or not at all, reads OFF here
  // and leaves the bands writable, rather than lighting the switch over unlocked bands.
  it.each([
    [true, 0],
    [-1, 0],
    [1, 1],
  ])("tells a controller a 1-knob switch holding %j as %i", (v, told) => {
    const th = MBC_BANDS[0].threshold;
    holding("bus.stereo", 1792, { [MBC_ONE_KNOB.on.slot]: v as number, [th]: 100 }, "mbc");
    const sw = bindControl(model, plan, controlId("bus.stereo", "insfx", `insfx.mbc.${MBC_ONE_KNOB.on.slot}`))!;
    expect(sw.get()).toBe(told);
    expect(push(controlId("bus.stereo", "insfx", `insfx.mbc.${th}`), 0.75), "a band, as the lock reads it").toBe(
      told === 0,
    );
  });

  // Auto Makeup computes the gain, so a mapping's write to it is refused the way the screen
  // locks the row and the writer leaves it out — and only the gain: the threshold it computes
  // the gain from stays the operator's.
  it("refuses the COMP gain while Auto Makeup is on, and takes it back when it is off", () => {
    const gain = controlId("ch1", "gain", "comp");
    const threshold = controlId("ch1", "threshold", "comp");
    const comp = (autoMakeup: boolean): void => {
      plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, comp: { gain: 6, threshold: -20, autoMakeup, oneKnob: false } };
    };
    comp(true);
    expect(push(gain, 0.75), "while Auto Makeup is on").toBe(false);
    expect(plan.nodeParams.ch1?.comp?.gain).toBe(6);
    expect(push(threshold, 0.75), "the threshold stays the operator's").toBe(true);
    comp(false);
    expect(push(gain, 0.75), "with Auto Makeup off").toBe(true);
    expect(plan.nodeParams.ch1?.comp?.gain).not.toBe(6);
  });

  it("refuses the 1-knob's own Level while the knob is off", () => {
    const cid = controlId("bus.stereo", "insfx", `insfx.mbc.${MBC_ONE_KNOB.level.slot}`);
    holding("bus.stereo", 1792, { [MBC_ONE_KNOB.on.slot]: 0, [MBC_ONE_KNOB.level.slot]: 4 }, "mbc");
    expect(push(cid, 0.5), "while the knob is off").toBe(false);
    expect(slotVal("bus.stereo", "mbc", MBC_ONE_KNOB.level.slot)).toBe(4);
    holding("bus.stereo", 1792, { [MBC_ONE_KNOB.on.slot]: 1, [MBC_ONE_KNOB.level.slot]: 4 }, "mbc");
    expect(push(cid, 0.5), "with the knob on").toBe(true);
    expect(slotVal("bus.stereo", "mbc", MBC_ONE_KNOB.level.slot)).not.toBe(4);
  });

  it("takes a guitar amp's Speed whatever the modulation reads", () => {
    // The screen TAGS this row while the modulation is not the vibrato — its value is not
    // in the signal there — but it does not refuse the write, because the unit stores it
    // and takes one. A mapping is refused only where the screen refuses the gesture.
    const cid = controlId("ch1", "insfx", `insfx.guitar-clean.${GUITAR_MOD.speed}`);
    for (const mod of [1, GUITAR_MOD.vib] as const) {
      holding("ch1", 256, { [GUITAR_MOD.slot]: mod, [GUITAR_MOD.speed]: 50 }, "guitar-clean");
      expect(push(cid, 0.9), `modulation ${mod}`).toBe(true);
      expect(slotVal("ch1", "guitar-clean", GUITAR_MOD.speed), `modulation ${mod}`).not.toBe(50);
    }
  });

  // The two companders are ONE family, and the only thing separating them is what their
  // five values come up at. So a control's default has to be asked of the SELECTOR: asked
  // of the family alone it answers with Compander-H's for both, and a node holding
  // Compander-S with nothing stored yet — offline, a demo, any plan before its first
  // device read — has every pickup crossing point and every feedback value taken from the
  // other effect.
  it("takes an unsaved compander value from the selector rather than the family", () => {
    const slot = 6;
    const cid = controlId("bus.stereo", "insfx", `insfx.compander.${slot}`);
    const defOf = (sel: number): number => insertFxParams("compander", sel).find((d) => d.slot === slot)!.def;
    expect(defOf(COMPANDER_S), "the two must differ, or this proves nothing").not.toBe(defOf(COMPANDER_H));

    const readBack = (sel: number): number => {
      // Nothing stored: the catalogue's default is the whole answer.
      plan.nodeParams["bus.stereo"] = { insertFx: sel, insertFxParams: {} };
      const c = bindControl(model, plan, cid);
      if (!c) throw new Error(`no control ${cid}`);
      // Through the control's own codec rather than a second copy of it: what a pickup
      // crosses and what feedback sends is this number, and writing it back is what says
      // which raw it stood for.
      c.set(c.get());
      return plan.nodeParams["bus.stereo"].insertFxParams![insertFxParamKey("compander", slot)];
    };
    expect(readBack(COMPANDER_S)).toBe(defOf(COMPANDER_S));
    expect(readBack(COMPANDER_H)).toBe(defOf(COMPANDER_H));
  });

  // The threshold is held to 0.1 dB while the screen prints whole dB and turns a whole dB.
  // A mapping reads and writes the held value, so a tenth the unit keeps is one it gives
  // back unchanged.
  it("gives a compander threshold back to the tenth it holds", () => {
    const key = insertFxParamKey("compander", 6);
    const cid = controlId("bus.stereo", "insfx", "insfx.compander.6");
    for (const raw of [-2350, -2340, -10]) {
      plan.nodeParams["bus.stereo"] = { insertFx: COMPANDER_S, insertFxParams: { [key]: raw } };
      const c = bindControl(model, plan, cid)!;
      c.set(c.get());
      expect(plan.nodeParams["bus.stereo"].insertFxParams![key], `raw ${raw}`).toBe(raw);
    }
  });

  // A compander Release moves through the unit's 160 knob stops, the same table the tuning
  // screen's slider stands on: one normalized position per stop, the ends at the table's ends,
  // and a stop it reads is one it writes back unchanged.
  it("moves a compander release through the unit's knob stops", () => {
    const key = insertFxParamKey("compander", 9);
    const cid = controlId("bus.stereo", "insfx", "insfx.compander.9");
    const stops = insertFxParams("compander", COMPANDER_S).find((d) => d.slot === 9)!.rawStops!;
    const held = (): unknown => plan.nodeParams["bus.stereo"].insertFxParams![key];
    plan.nodeParams["bus.stereo"] = { insertFx: COMPANDER_S, insertFxParams: { [key]: 1650 } };
    const c = bindControl(model, plan, cid)!;
    expect(c.get()).toBeCloseTo(30 / 159);
    for (const [v, raw] of [
      [0, 50],
      [1, 423000],
      [31 / 159, 1710],
      [30 / 159, 1650],
    ] as const) {
      c.set(v);
      expect(held(), `v ${v}`).toBe(raw);
    }
    for (const raw of stops) {
      plan.nodeParams["bus.stereo"].insertFxParams![key] = raw;
      c.set(c.get());
      expect(held(), `raw ${raw}`).toBe(raw);
    }
  });

  // A TOGGLE reaches the plan too, and by a branch of its own: the slot descriptors split
  // into a switch and a slider before either is bound, so a lock proved on the sliders says
  // nothing about the other half. The guitar amp's gate is the switch a mapping can hold.
  it("writes an insert-FX switch through a mapping, where nothing locks it", () => {
    const gate = 24;
    const cid = controlId("ch1", "insfx", `insfx.guitar-clean.${gate}`);
    holding("ch1", 256, { [gate]: 0 }, "guitar-clean");
    expect(push(cid, 1)).toBe(true);
    expect(slotVal("ch1", "guitar-clean", gate)).toBe(1);
    expect(push(cid, 0)).toBe(true);
    expect(slotVal("ch1", "guitar-clean", gate)).toBe(0);
  });

  // Pitch Fix's own driven set has no MIDI half to lock, and that is worth asserting
  // rather than assuming: the Scale is an enum row, which offers no control at all (a
  // select has no normalized domain), and the twelve notes are a keyboard the screen
  // builds by hand rather than descriptors the catalogue walks. Give either one a
  // descriptor and this fails, which is where the lock would then be needed.
  it("offers no mapping at all for the slots Pitch Fix's MIDI Control owns", () => {
    holding("ch1", 512, { [PITCH_MIDI_ENABLE_SLOT]: 1, [PITCH_SCALE_SLOT]: 0 }, "pitch");
    const driven = pitchDeviceDriven(plan.nodeParams["ch1"]?.insertFxParams);
    expect(driven.size, "the unit is driving something to begin with").toBeGreaterThan(0);
    const ids = new Set(listControls(model, plan).map((c) => c.id));
    for (const slot of driven) {
      expect(ids, `pitch slot ${slot}`).not.toContain(controlId("ch1", "insfx", `insfx.pitch.${slot}`));
    }
  });

  // Not an insert effect: the same shape one rate above, where the bus itself is gone.
  it("refuses a send into a bus the sample rate has removed — level AND mute", () => {
    const level = controlId("ch1", "level", "bus.fx2");
    const mute = controlId("ch1", "mute", "bus.fx2");
    const send = () => conn("ch1", "bus.fx2");
    send().params = { ...send().params, level: -10, on: true };
    plan.sampleRate = 192000;
    expect(push(level, 0.8), "level at 192 kHz").toBe(false);
    expect(push(mute, 1), "mute at 192 kHz").toBe(false);
    expect(send().params?.level).toBe(-10);
    expect(send().params?.on).toBe(true);
    // …and both take at a rate the bus survives, so this is not a send nothing can write.
    plan.sampleRate = 48000;
    expect(push(level, 0.8), "level at 48 kHz").toBe(true);
    expect(push(mute, 1), "mute at 48 kHz").toBe(true);
    expect(send().params?.level).not.toBe(-10);
    expect(send().params?.on).toBe(false);
  });
});

// A gang whose members do not merely share an address but share a LOCK: the EQ 1-knob computes
// the four bands while it is on, so a band cannot be written until the knob is off — and the
// knob is in the same gang. Driven through the real engine and the real catalogue, because what
// is being asked is an interaction between the two.
describe("a gang whose first member unlocks another", () => {
  const ONE = controlId("ch1", "oneKnob", EQ_SCOPE);
  const LOW = controlId("ch1", "bandOn", eqBandScope(0));

  const knobOnBandStored = (knobOn = true, bandOn = true): void => {
    const bands = (plan.nodeParams.ch1?.eqBands ?? []).slice();
    bands[0] = { ...bands[0], on: bandOn };
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      eqOneKnob: { ...plan.nodeParams.ch1?.eqOneKnob, on: knobOn },
      eqBands: bands,
    };
  };

  /** Drive one press through the real engine and report what the plan ended up holding. */
  const press = (order: readonly string[], button: "edge" | "state", value: number, knobOn = true, bandOn = true) => {
    knobOnBandStored(knobOn, bandOn);
    // The premise, stated rather than assumed: the knob reads as it was seeded, and the band
    // READS off exactly when the knob owns it. Without this a run where the seed did not take
    // proves nothing — with the knob off the band would read off because it IS off.
    expect(bindControl(model, plan, ONE)!.get(), "the knob is where the case put it").toBe(knobOn ? 1 : 0);
    expect(bindControl(model, plan, LOW)!.get(), "the band reads off only while the knob owns it").toBe(
      knobOn ? 0 : bandOn ? 1 : 0,
    );
    expect(plan.nodeParams.ch1?.eqBands?.[0]?.on, "…whatever it is holding").toBe(bandOn);

    const engine = new MidiEngine({
      resolve: (cid) => bindControl(model, plan, cid),
      gate: () => null,
      refused: () => {},
      applied: () => {},
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
    const addr = { type: "cc", channel: 0, controller: 9 } as const;
    engine.setMappings(order.map((control) => ({ control, addr, mode: "absolute", button }) as const));
    engine.onMessage([0xb0, 9, value]);
    return { oneKnob: plan.nodeParams.ch1?.eqOneKnob?.on, low: plan.nodeParams.ch1?.eqBands?.[0]?.on };
  };

  // BOTH learn orders. The order decides which member commits first, and only one of them ever
  // worked: with the band learned first there was nothing to write to when its turn came, and
  // nothing came back for it afterwards.
  it.each([
    [[ONE, LOW], "the knob learned first"],
    [[LOW, ONE], "the band learned first"],
  ])("switches the whole gang off, %s", (order) => {
    const after = press(order, "state", 0);
    expect(after.oneKnob, "the knob went off").toBe(false);
    // …and so did the band. Left behind, it comes back the moment the knob releases it — the
    // operator switched one physical control off and an EQ band arrived on.
    expect(after.low, "and the band it was hiding").toBe(false);
  });

  // The learn order must not decide the OUTCOME, in either button mode. It is the order two
  // assignments happened to be made in — nothing the operator can see at the moment of a press,
  // and nothing the press means. Edge is where it showed: its target is a flip of what the
  // control reads, so a member re-decided after the release flipped a value the operator was
  // never shown, while the one that got in first flipped the value they were.
  it.each([
    ["edge", 127],
    ["state", 0],
  ] as const)("lands on the same values from either learn order, in %s mode", (button, value) => {
    const knobFirst = press([ONE, LOW], button, value);
    const bandFirst = press([LOW, ONE], button, value);
    expect(knobFirst).toEqual(bandFirst);
  });

  // …and what edge lands ON, so the case above cannot be satisfied by both orders agreeing on
  // the wrong thing. A locked band READS off, and a flip of what the operator was shown turns
  // it on — the knob goes off in the same press, which is what makes that value reachable.
  it("flips an edge gang from what the screen was showing", () => {
    const after = press([ONE, LOW], "edge", 127);
    expect(after.oneKnob, "the knob was on and flips off").toBe(false);
    expect(after.low, "the band read off and flips on").toBe(true);
  });

  // The whole table: the lock going ON as well as coming off, both button modes, both learn
  // orders. The direction that ADDS the lock is the one the retry cannot save — the governed
  // value has to be written before the governor takes it, and after that there is nothing to
  // write to and no way back.
  it.each([
    ["the lock coming off", true, true],
    ["the lock going on", false, false],
  ] as const)("%s lands the same way from either learn order, in either mode", (_label, knobOn, bandOn) => {
    for (const [button, value] of [
      ["edge", 127],
      ["state", knobOn ? 0 : 127],
    ] as const) {
      const knobFirst = press([ONE, LOW], button, value, knobOn, bandOn);
      const bandFirst = press([LOW, ONE], button, value, knobOn, bandOn);
      expect(bandFirst, `${button}: the learn order decided the outcome`).toEqual(knobFirst);
      // The knob moved in both, which is the positive control: two orders agreeing that
      // NOTHING happened would satisfy the line above.
      expect(knobFirst.oneKnob, `${button}: the knob moved`).toBe(!knobOn);
    }
  });

  // …and what the locking direction lands on. The band is writable when the press arrives and
  // the knob is about to take it, so the band's own value has to be written first — left to
  // the order the assignments were made in, it was written or lost by luck.
  it("writes a band the knob is about to take over", () => {
    const after = press([ONE, LOW], "state", 127, false, false);
    expect(after.oneKnob, "the knob went on").toBe(true);
    expect(after.low, "and the band took the press before it was locked").toBe(true);
  });
});

// The insert effect's BYPASS. It is the face on the CONSOLE strip rather than a row on the
// tuning screen, and it is a flag of the node's own rather than a slot of the engine array —
// so it takes a param of its own, the shape `gateOn` / `compOn` / `eqOn` take.
describe("the insert effect's bypass", () => {
  const id = controlId("ch1", "insertFxOn");
  const hold = (sel: number): void => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: sel };
  };

  it("is offered only while the node holds an effect", () => {
    // The factory plan holds none, and there is then no insert to switch: the strip draws an
    // opener where the face would be, so a control offered here would be one the operator has
    // no way to see.
    expect(listControls(model, plan).some((c) => c.id === id)).toBe(false);
    expect(bindControl(model, plan, id)).toBeNull();
    hold(INSERT_FX_OPTIONS[1].value);
    expect(listControls(model, plan).some((c) => c.id === id)).toBe(true);
    expect(bindControl(model, plan, id)).not.toBeNull();
  });

  it("reads engaged for a held effect with no stored flag, and follows the bypass", () => {
    hold(INSERT_FX_OPTIONS[1].value);
    // ABSENT means engaged — what the unit does on a selector write, and the same predicate
    // the strip's face is drawn from rather than a second reading of the field. The factory
    // plan carries the flag as `false`, so the state has to be built rather than assumed.
    delete plan.nodeParams.ch1!.insertFxOn;
    expect(plan.nodeParams.ch1?.insertFxOn, "the state this case reads from").toBeUndefined();
    expect(bindControl(model, plan, id)!.get(), "absent = engaged").toBe(1);
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFxOn: false };
    expect(bindControl(model, plan, id)!.get(), "and a stored bypass reads as off").toBe(0);
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFxOn: true };
    expect(bindControl(model, plan, id)!.get(), "…and back").toBe(1);
  });

  // The rate lock, at each effect's own ceiling and one step past it. Above it the strip draws
  // this face OFF and refuses the press, so the catalogue has to answer the same way — a
  // mapping outlives the rate it was made at, and the LED would otherwise report the stored
  // value against a face that reads OFF.
  it.each([
    [512, "Pitch Fix", 48000, 96000],
    [256, "Clean", 96000, 176400],
  ] as const)("refuses %i (%s) above its ceiling, and takes it at the ceiling", (sel, _label, ceiling, above) => {
    hold(sel);
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFxOn: true };

    // AT the ceiling the control is the operator's, which is the positive control: without it
    // a catalogue that refused at every rate would satisfy the half below.
    plan.sampleRate = ceiling;
    expect(bindControl(model, plan, id)!.get(), `${ceiling}: reads the stored value`).toBe(1);
    expect(bindControl(model, plan, id)!.set(0), `${ceiling}: takes the write`).toBe(true);
    expect(plan.nodeParams.ch1?.insertFxOn).toBe(false);

    // …and one step past it the face is drawn OFF and inoperable.
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFxOn: true };
    plan.sampleRate = above;
    // The mapping stays RESOLVABLE on purpose: it survives the rate going back, and a control
    // that vanished would take its assignment with it.
    const locked = bindControl(model, plan, id);
    expect(locked, `${above}: still bound`).not.toBeNull();
    expect(locked!.get(), `${above}: reads OFF, as the face is drawn`).toBe(0);
    expect(locked!.set(0), `${above}: refuses the write`).toBe(false);
    expect(plan.nodeParams.ch1?.insertFxOn, `${above}: and the plan is untouched`).toBe(true);
  });

  it("writes the bypass and nothing else", () => {
    hold(INSERT_FX_OPTIONS[1].value);
    const before = { ...plan.nodeParams.ch1 };
    expect(bindControl(model, plan, id)!.set(0)).toBe(true);
    expect(plan.nodeParams.ch1?.insertFxOn).toBe(false);
    expect(bindControl(model, plan, id)!.set(1)).toBe(true);
    expect(plan.nodeParams.ch1?.insertFxOn).toBe(true);
    // The selection is the popover's, not this control's: a press that also released or
    // changed the effect would be the defect the face's own comment names.
    const moved = [...new Set([...Object.keys(before), ...Object.keys(plan.nodeParams.ch1 ?? {})])].filter(
      (k) => (before as Record<string, unknown>)[k] !== (plan.nodeParams.ch1 as Record<string, unknown>)[k],
    );
    expect(moved).toEqual(["insertFxOn"]);
  });
});

// The dependency the gang orders itself by, declared across every processor that has one. It
// is a control ID, so a typo or a renamed scope leaves it naming nothing — and a governor that
// resolves to no control silently puts the ordering back to the one the mappings happened to
// be learned in, which is the defect it exists to remove.
describe("the lock dependencies the catalogue declares", () => {
  const listFor = (seed: (p: Plan) => void): ReturnType<typeof listControls> => {
    seed(plan);
    return listControls(model, plan);
  };

  it("names a governor that exists, wherever one is named", () => {
    const seeded = listFor((p) => {
      p.nodeParams.ch1 = { ...p.nodeParams.ch1, insertFx: 512 };
      p.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { sync: 1, bpm: 120, note: 9, delay: 5000 } } };
    });
    const ids = new Set(seeded.map((c) => c.id));
    const named = seeded.filter((c) => c.governedBy !== undefined);
    // The positive control: a run that declared none would satisfy the loop below.
    expect(named.length, "the catalogue declares dependencies at all").toBeGreaterThan(0);
    expect(named.filter((c) => !ids.has(c.governedBy!)).map((c) => `${c.id} -> ${c.governedBy}`)).toEqual([]);
    // …and nothing waits for itself, which would be a control that is never written.
    expect(named.filter((c) => c.governedBy === c.id).map((c) => c.id)).toEqual([]);
  });

  // One per family that HAS a governor among its controls, so a processor that loses its
  // declaration is red here rather than only in whichever gang someone happens to build.
  //
  // Pitch Fix is deliberately not among them. Its MIDI Control decides which of its slots the
  // unit drives, exactly as the 1-knobs do, but it is a writable slot with no parameter row —
  // no mapping can name it, so it can be in no gang and there is nothing for its slots to wait
  // for. The case above is what holds that: a declaration pointing at it would name a control
  // that does not exist, and the ordering would silently go back to the learn order.
  it.each([
    ["EQ", (p: Plan) => void p, `ch1/bandOn@${eqBandScope(0)}`, controlId("ch1", "oneKnob", EQ_SCOPE)],
    ["COMP", (p: Plan) => void p, "ch1/threshold@comp", controlId("ch1", "oneKnob", COMP_SCOPE)],
    [
      "the multi-band compressor",
      (p: Plan) => {
        p.nodeParams["bus.mix1"] = { insertFx: 1792 };
      },
      `bus.mix1/insfx@${INSFX_SCOPE}.mbc.${MBC_ONE_KNOB.level.slot}`,
      controlId("bus.mix1", "insfx", `${INSFX_SCOPE}.mbc.${MBC_ONE_KNOB.on.slot}`),
    ],
  ])("%s names the control that governs it", (_family, seed, dependent, governor) => {
    const found = listFor(seed).find((c) => c.id === dependent);
    if (!found) throw new Error(`${dependent} is not in the catalogue — the case addresses nothing`);
    expect(found.governedBy).toBe(governor);
  });

  // Tempo Sync locks nothing — the unit turns the delay time in either state — so no FX control
  // waits for it.
  it("names no governor for an FX delay's controls", () => {
    const fx = listFor((p) => {
      p.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { sync: 1, bpm: 120, note: 9, delay: 5000 } } };
    }).filter((c) => c.node === "bus.fx2" && c.param === "fx");
    expect(fx.length, "the delay's controls are in the catalogue").toBeGreaterThan(0);
    expect(fx.filter((c) => c.governedBy !== undefined).map((c) => c.id)).toEqual([]);
  });
});

// The governor and the governed need not be the same channel. A linked pair mirrors its whole
// node params, so its two 1-knobs are ONE governor: a gang holding CH 1's band and CH 2's knob
// has to be ordered against both, and keyed by control id alone it was not.
//
// The pair answers the same way in PAN — its EQ and COMP are one set in either mode — so the
// PAN row asks the same claim as the BAL one, in the mode that used to answer differently. An
// unlinked pair is the negative condition: there the two channels keep their own, so CH 2's knob
// governs nothing of CH 1's and the learn order has nothing to decide.
describe("a governor across a linked pair", () => {
  const knobOf = (ch: string): string => controlId(ch, "oneKnob", EQ_SCOPE);
  const lowOf = (ch: string): string => controlId(ch, "bandOn", eqBandScope(0));

  const press = (
    order: readonly string[],
    button: "edge" | "state",
    value: number,
    link: number | null,
    knobOn: boolean,
  ): Record<string, boolean | undefined> => {
    for (const ch of ["ch1", "ch2"]) {
      const bands = (plan.nodeParams[ch]?.eqBands ?? []).slice();
      bands[0] = { ...bands[0], on: knobOn };
      plan.nodeParams[ch] = {
        ...plan.nodeParams[ch],
        eqOneKnob: { ...plan.nodeParams[ch]?.eqOneKnob, on: knobOn },
        eqBands: bands,
      };
    }
    if (link !== null) plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: link };
    const engine = new MidiEngine({
      resolve: (cid) => bindControl(model, plan, cid),
      gate: () => null,
      refused: () => {},
      // The funnel's own mirrors, which are what make the pair one governor.
      applied: (c) => {
        mirrorLinkedPair(model, plan, c.node);
        mirrorLinkedInsertFx(model, plan, c.node);
      },
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
    const addr = { type: "cc", channel: 0, controller: 9 } as const;
    engine.setMappings(order.map((control) => ({ control, addr, mode: "absolute", button }) as const));
    engine.onMessage([0xb0, 9, value]);
    return {
      ch1Knob: plan.nodeParams.ch1?.eqOneKnob?.on,
      ch1Low: plan.nodeParams.ch1?.eqBands?.[0]?.on,
      ch2Knob: plan.nodeParams.ch2?.eqOneKnob?.on,
      ch2Low: plan.nodeParams.ch2?.eqBands?.[0]?.on,
    };
  };

  // governor channel x governed channel x learn order x lock direction x button mode, against
  // each link state. The outcome may differ BETWEEN link states — that is what linking means —
  // so what each row asserts is that the learn order does not decide it.
  it.each([
    ["BAL", PAN_BAL_BAL],
    ["PAN", PAN_BAL_PAN],
    ["unlinked", null],
  ])("does not let the learn order decide the outcome, %s", (_label, link) => {
    for (const governor of ["ch1", "ch2"])
      for (const governed of ["ch1", "ch2"])
        for (const [button, onValue, offValue] of [
          ["edge", 127, 127],
          ["state", 127, 0],
        ] as const)
          for (const knobOn of [false, true]) {
            const value = knobOn ? offValue : onValue;
            const a = press([lowOf(governed), knobOf(governor)], button, value, link, knobOn);
            const b = press([knobOf(governor), lowOf(governed)], button, value, link, knobOn);
            expect(b, `${button} governor=${governor} governed=${governed} knobOn=${knobOn}`).toEqual(a);
            // The positive control: the knob really moved, so two orders agreeing that nothing
            // happened cannot satisfy the line above.
            expect(a[`${governor}Knob`], `${button}: the knob moved`).toBe(!knobOn);
          }
  });

  // …and what BAL lands on, since agreement alone is satisfied by both orders being wrong. The
  // band is writable when the press arrives and the knob is about to take it over, so its value
  // is written first — and the mirror carries it to the partner.
  it("writes the band before the pair's knob takes it, from either channel", () => {
    for (const governor of ["ch1", "ch2"]) {
      const after = press([knobOf(governor), lowOf("ch1")], "state", 127, PAN_BAL_BAL, false);
      expect(after.ch1Knob, `${governor}: the pair's knob went on`).toBe(true);
      expect(after.ch1Low, `${governor}: and the band took the press first`).toBe(true);
      expect(after.ch2Low, `${governor}: on both members, which the mirror carries`).toBe(true);
    }
  });
});

// Members a MIRROR keeps equal are ONE value, so a gang holding both is one decision. Written in
// turn they were two, and a mirror settles on whichever went last: a pair that starts at different
// values then ends wherever the learn order put it. Such a plan is reachable — it saves and loads
// with nothing reported — so the pair has to decide, not the order two assignments were made in.
describe("a gang holding both members of a mirrored pair", () => {
  const ON = (ch: string): string => controlId(ch, "insertFxOn");

  const press = (first: "ch1" | "ch2", ch1On: boolean, ch2On: boolean): Record<string, unknown> => {
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      stereoLink: true,
      panBal: PAN_BAL_PAN,
      insertFx: INSERT_FX_OPTIONS[1].value,
      insertFxOn: ch1On,
    };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, insertFx: INSERT_FX_OPTIONS[1].value, insertFxOn: ch2On };
    const engine = new MidiEngine({
      resolve: (cid) => bindControl(model, plan, cid),
      gate: () => null,
      refused: () => {},
      applied: (c) => {
        mirrorLinkedPair(model, plan, c.node);
        mirrorLinkedInsertFx(model, plan, c.node);
      },
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
    const addr = { type: "cc", channel: 0, controller: 7 } as const;
    const order = first === "ch1" ? ["ch1", "ch2"] : ["ch2", "ch1"];
    engine.setMappings(order.map((ch) => ({ control: ON(ch), addr, mode: "absolute" }) as const));
    engine.onMessage([0xb0, 7, 127]);
    return { ch1: plan.nodeParams.ch1?.insertFxOn, ch2: plan.nodeParams.ch2?.insertFxOn };
  };

  // The reachable state this exists for, and WHICH path still reaches it. Nothing in the
  // plan codec equalises the two members, so the state survives a round trip — but a
  // DOCUMENT carrying it is now refused on load (`insertFxPairProblems`), because no state
  // of the unit satisfies it. What remains is the device readback, which plan-validate
  // deliberately does not check: the unit is the authority for what it is actually running,
  // and refusing there would leave the operator unable to read the hardware at all. So the
  // engine still has to cope with a split pair, and the cases below are still about a state
  // it can be handed.
  it("survives the plan codec, and is refused as a document while a device read still brings it", () => {
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      stereoLink: true,
      panBal: PAN_BAL_PAN,
      insertFx: INSERT_FX_OPTIONS[1].value,
      insertFxOn: true,
    };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, insertFx: INSERT_FX_OPTIONS[1].value, insertFxOn: false };
    const back = deserialize(serialize(plan));
    expect([back.nodeParams.ch1?.insertFxOn, back.nodeParams.ch2?.insertFxOn]).toEqual([true, false]);

    const problems = planProblems(model, back);
    expect(problems.map((p) => p.reason)).toEqual(["insertFxPair"]);
    // The control: the same pair AGREEING is not refused, so the refusal is about the
    // disagreement rather than about the link.
    back.nodeParams.ch2 = { ...back.nodeParams.ch2, insertFxOn: true };
    expect(planProblems(model, back)).toEqual([]);
  });

  it.each([
    ["disagreeing, primary on", true, false],
    ["disagreeing, primary off", false, true],
    ["agreeing", true, true],
  ])("lands the same way from either learn order — %s", (_label, ch1On, ch2On) => {
    const a = press("ch1", ch1On, ch2On);
    const b = press("ch2", ch1On, ch2On);
    expect(b, "the learn order decided the outcome").toEqual(a);
    // Both members end equal, which is what the mirror means — and the positive control, since
    // two orders agreeing on a SPLIT pair would satisfy the line above.
    expect(a.ch1, "the pair agrees afterwards").toBe(a.ch2);
    // …and the value is the PAIR's: the primary's own before-value is what flips.
    expect(a.ch1, "the primary's value is the one that moved").toBe(!ch1On);
  });
});

// What a mirror covers is a property of the NODE, not of one parameter: the mirror replaces the
// partner's whole node params and carries every send, so a linked pair's CH ON is one value the
// same way its insert effect is — declared per parameter it was the insert effect's alone. The
// link MODE decides one control, the pan, which stays each member's own outside BAL.
describe("what a mirrored pair covers", () => {
  const press = (first: "ch1" | "ch2", link: number, ch1On: boolean, ch2On: boolean) => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: link, on: ch1On };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, on: ch2On };
    const engine = new MidiEngine({
      resolve: (cid) => bindControl(model, plan, cid),
      gate: () => null,
      refused: () => {},
      applied: (c) => {
        mirrorLinkedPair(model, plan, c.node);
        mirrorLinkedInsertFx(model, plan, c.node);
      },
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
    const addr = { type: "cc", channel: 0, controller: 7 } as const;
    const order = first === "ch1" ? ["ch1", "ch2"] : ["ch2", "ch1"];
    engine.setMappings(order.map((ch) => ({ control: controlId(ch, "chOn"), addr, mode: "absolute" }) as const));
    engine.onMessage([0xb0, 7, 127]);
    return { ch1: plan.nodeParams.ch1?.on, ch2: plan.nodeParams.ch2?.on };
  };

  it("BAL: CH ON is one value, so the learn order cannot pick it", () => {
    const back = deserialize(
      serialize({
        ...plan,
        nodeParams: {
          ...plan.nodeParams,
          ch1: { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_BAL, on: true },
          ch2: { ...plan.nodeParams.ch2, on: false },
        },
      }),
    );
    // Reachable, like the insert-FX pair: the codec keeps it, and while a DOCUMENT carrying it is
    // repaired on load — the primary's value copied onto the secondary — a device read that
    // reached one member alone still brings it.
    expect([back.nodeParams.ch1?.on, back.nodeParams.ch2?.on]).toEqual([true, false]);
    expect(planProblems(model, back).map((p) => p.reason)).toEqual(["linkedPair"]);

    const a = press("ch1", PAN_BAL_BAL, true, false);
    const b = press("ch2", PAN_BAL_BAL, true, false);
    expect(b, "the learn order decided the outcome").toEqual(a);
    expect(a.ch1, "the pair agrees afterwards").toBe(a.ch2);
    expect(a.ch1, "the primary's value is the one that moved").toBe(false);
  });

  // PAN carries CH ON too — the unit moves both members' ONs in either mode, and only the
  // pan stays per member there. So this is the same claim as the BAL case above, asked in
  // the mode that used to answer differently.
  // The PAN is the one control the identity is NOT stamped on outside BAL, so it needs a case
  // of its own: stamped there as well, a CC bound to both members collapses into one decision on
  // the primary, and the partner's pan — which the mirror does not copy outside BAL — never moves
  // at all. The two members start apart so that a partner left alone is visible.
  const pressPan = (link: number): { ch1?: number; ch2?: number } => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: link };
    const panOf = (ch: string): number | undefined => sendConnection(plan, ch, "bus.stereo")?.params?.pan;
    const setPan = (ch: string, v: number): void => {
      const c = sendConnection(plan, ch, "bus.stereo")!;
      c.params = { ...c.params, pan: v };
    };
    setPan("ch1", -63);
    setPan("ch2", 0);
    const engine = new MidiEngine({
      resolve: (cid) => bindControl(model, plan, cid),
      gate: () => null,
      refused: () => {},
      applied: (c) => {
        mirrorLinkedPair(model, plan, c.node);
        mirrorLinkedInsertFx(model, plan, c.node);
      },
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
    const addr = { type: "cc", channel: 0, controller: 8 } as const;
    engine.setMappings(
      ["ch1", "ch2"].map((ch) => ({ control: controlId(ch, "pan"), addr, mode: "absolute" }) as const),
    );
    engine.onMessage([0xb0, 8, 127]); // hard right, which neither member is holding
    return { ch1: panOf("ch1"), ch2: panOf("ch2") };
  };

  // The head amp is the other thing the identity is not stamped on, and in BOTH modes: the
  // mirror leaves the partner its own, so a CC bound to both members has to move both. Stamped
  // on it, the gang collapses onto the primary and the partner's preamp never moves.
  it.each([
    ["BAL", PAN_BAL_BAL],
    ["PAN", PAN_BAL_PAN],
  ])("%s: both members' A.Gain move, since the pair does not share a head amp", (_label, link) => {
    // CH 1 and CH 2 read jacks 1 and 2: two preamps.
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: link };
    plan.nodeParams["in.micline_1_2"] = { ...plan.nodeParams["in.micline_1_2"], gainL: -8, gainR: 0 };
    const engine = new MidiEngine({
      resolve: (cid) => bindControl(model, plan, cid),
      gate: () => null,
      refused: () => {},
      applied: (c) => {
        mirrorLinkedPair(model, plan, c.node);
        mirrorLinkedInsertFx(model, plan, c.node);
      },
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
    const addr = { type: "cc", channel: 0, controller: 9 } as const;
    engine.setMappings(
      ["ch1", "ch2"].map((ch) => ({ control: controlId(ch, "gain"), addr, mode: "absolute" }) as const),
    );
    engine.onMessage([0xb0, 9, 127]); // the top of the range, which neither member is holding
    expect(plan.nodeParams["in.micline_1_2"]?.gainL).toBe(70);
    expect(plan.nodeParams["in.micline_1_2"]?.gainR, "the partner's own binding decided nothing").toBe(70);
  });

  // The head-amp exception is asked of the plan KEY a control writes, not of its param
  // token: a COMP's makeup and an EQ band's gain carry the same `gain` token under a scope,
  // and the mirror copies both of those with the rest of the node params. Read from the token
  // alone, every one of them lost its mirror identity.
  it("keeps the mirror identity on a scoped gain, and drops it only on the channel's own", () => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_BAL };
    const mirrorOf = (cid: string): string | undefined => bindControl(model, plan, cid)?.mirrorId;
    expect(mirrorOf(controlId("ch2", "gain")), "the channel's own A.Gain").toBeUndefined();
    expect(mirrorOf(controlId("ch2", "phantom")), "+48V").toBeUndefined();
    expect(mirrorOf(controlId("ch2", "phase")), "the polarity invert").toBeUndefined();
    expect(mirrorOf(controlId("ch2", "gain", COMP_SCOPE)), "the COMP's makeup gain").toBe(
      controlId("ch1", "gain", COMP_SCOPE),
    );
    expect(mirrorOf(controlId("ch2", "gain", eqBandScope(1))), "an EQ band's gain").toBe(
      controlId("ch1", "gain", eqBandScope(1)),
    );
  });

  it("BAL: the pan is the pair's one balance, so both members read it", () => {
    const { ch1, ch2 } = pressPan(PAN_BAL_BAL);
    expect(ch1).toBe(63);
    expect(ch2, "the partner took the pair's balance").toBe(63);
  });

  it("PAN: both members' pans move, since the pair holds two of them there", () => {
    const { ch1, ch2 } = pressPan(PAN_BAL_PAN);
    expect(ch1).toBe(63);
    expect(ch2, "the partner's own binding decided nothing").toBe(63);
  });

  it("PAN: CH ON is one value as well, so the learn order cannot pick it either", () => {
    const a = press("ch1", PAN_BAL_PAN, true, false);
    const b = press("ch2", PAN_BAL_PAN, true, false);
    expect(b, "the learn order decided the outcome").toEqual(a);
    expect(a.ch1, "the pair agrees afterwards").toBe(a.ch2);
    expect(a.ch1, "the primary's value is the one that moved").toBe(false);
  });
});

// `button` is deliberately not ganged — two controls behind one button may want edge and state —
// so a gang can hold a member that IGNORES a message beside one that acts on it. The member that
// ignored it still holds its group's seat: dropped before the grouping, its partner spoke for the
// pair and a release the primary refuses turned the pair off.
describe("a mirrored gang whose members read the press differently", () => {
  it("lets the primary's silence stand for the pair", () => {
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      stereoLink: true,
      panBal: PAN_BAL_PAN,
      insertFx: INSERT_FX_OPTIONS[1].value,
      insertFxOn: true,
    };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, insertFx: INSERT_FX_OPTIONS[1].value, insertFxOn: true };
    const engine = new MidiEngine({
      resolve: (cid) => bindControl(model, plan, cid),
      gate: () => null,
      refused: () => {},
      applied: (c) => {
        mirrorLinkedPair(model, plan, c.node);
        mirrorLinkedInsertFx(model, plan, c.node);
      },
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
    const addr = { type: "cc", channel: 0, controller: 7 } as const;
    engine.setMappings([
      { control: controlId("ch1", "insertFxOn"), addr, mode: "absolute", button: "edge" },
      { control: controlId("ch2", "insertFxOn"), addr, mode: "absolute", button: "state" },
    ]);

    // A release: edge ignores anything under 64, state would read it as off.
    engine.onMessage([0xb0, 7, 0]);
    expect([plan.nodeParams.ch1?.insertFxOn, plan.nodeParams.ch2?.insertFxOn], "the release changed nothing").toEqual([
      true,
      true,
    ]);
    // The positive control: the same gang DOES act on a press, so the case above is the release
    // being ignored rather than the gang being inert.
    engine.onMessage([0xb0, 7, 127]);
    expect([plan.nodeParams.ch1?.insertFxOn, plan.nodeParams.ch2?.insertFxOn], "…and a press does").toEqual([
      false,
      false,
    ]);
  });
});

// One incoming CC matches TWO addresses — its own, and the 14-bit pair it is a half of (`matches`
// owns which halves those are; this case takes the MSB, 7 of 7/39). So
// a message can reach two gangs at once, and a gang is the members sharing ONE address. Collapsed
// across that boundary, a member on the other address decided for this one.
describe("a mirrored pair bound to two different addresses", () => {
  it("does not let a 14-bit binding speak for the plain CC beside it", () => {
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      stereoLink: true,
      panBal: PAN_BAL_PAN,
      insertFx: INSERT_FX_OPTIONS[1].value,
      insertFxOn: true,
    };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, insertFx: INSERT_FX_OPTIONS[1].value, insertFxOn: true };
    const engine = new MidiEngine({
      resolve: (cid) => bindControl(model, plan, cid),
      gate: () => null,
      refused: () => {},
      applied: (c) => {
        mirrorLinkedPair(model, plan, c.node);
        mirrorLinkedInsertFx(model, plan, c.node);
      },
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
    // The pair primary takes the 14-bit address, which a toggle binds to inertly by design; the
    // secondary takes the plain CC the same controller carries.
    engine.setMappings([
      {
        control: controlId("ch1", "insertFxOn"),
        addr: { type: "cc14", channel: 0, controller: 7 },
        mode: "absolute",
        button: "state",
      },
      {
        control: controlId("ch2", "insertFxOn"),
        addr: { type: "cc", channel: 0, controller: 7 },
        mode: "absolute",
        button: "state",
      },
    ]);

    engine.onMessage([0xb0, 7, 0]);
    expect(
      [plan.nodeParams.ch1?.insertFxOn, plan.nodeParams.ch2?.insertFxOn],
      "the plain CC's binding acted, and the mirror carried it",
    ).toEqual([false, false]);
  });
});

// A strip's [CUE] is outside the plan: the control reads and switches it through the access the
// caller hands in, edits nothing in the plan, and declares no plan key.
describe("cue controls", () => {
  const model = getModel("URX44V");
  const access = (
    enabled = true,
  ): { cued: Set<string>; has(n: string): boolean; set(n: string, on: boolean): void; enabled(): boolean } => {
    const cued = new Set<string>();
    return {
      cued,
      has: (n) => cued.has(n),
      set: (n, on) => void (on ? cued.add(n) : cued.delete(n)),
      enabled: () => enabled,
    };
  };

  it("is offered on every cuable strip and on no other", () => {
    const plan = defaultPlan("URX44V");
    const cues = listControls(model, plan)
      .filter((c) => c.param === "cue")
      .map((c) => c.node);
    const channels = model.nodes.filter((n) => n.kind === "channel").map((n) => n.id);
    expect(cues.sort()).toEqual(
      [...channels, "bus.fx1", "bus.fx2", "bus.mix1", "bus.mix2", "bus.stream", "bus.stereo"].sort(),
    );
    // STREAMING's other controls are its DELAY chip and TIME knob.
    expect(
      listControls(model, plan)
        .filter((c) => c.node === "bus.stream" && c.param !== "cue")
        .map((c) => c.id),
    ).toEqual([controlId("bus.stream", "delayOn"), controlId("bus.stream", "delayTime")]);
  });

  it("switches the flag through the access and leaves the plan as it was", () => {
    const plan = defaultPlan("URX44V");
    const before = JSON.stringify(plan);
    const a = access();
    const c = bindControl(model, plan, controlId("ch1", "cue"), a)!;
    expect(c.kind).toBe("toggle");
    expect(c.writes).toBeUndefined();
    expect(c.get()).toBe(0);
    expect(c.set(1)).toBe(true);
    expect([...a.cued]).toEqual(["ch1"]);
    expect(c.get()).toBe(1);
    expect(c.set(0)).toBe(true);
    expect(a.cued.size).toBe(0);
    expect(JSON.stringify(plan)).toBe(before);
  });

  it("refuses a write while no session is up, and switches nothing", () => {
    const a = access(false);
    const c = bindControl(model, defaultPlan("URX44V"), controlId("ch1", "cue"), a)!;
    expect(c.set(1)).toBe(false);
    expect(a.cued.size).toBe(0);
  });

  it("reads off and refuses a write with no access", () => {
    const c = bindControl(model, defaultPlan("URX44V"), controlId("bus.stereo", "cue"))!;
    expect(c.get()).toBe(0);
    expect(c.set(1)).toBe(false);
  });
});

// A position several plan values share — a stop table, a logarithmic sweep, the 14-bit wire's grid —
// moves nothing on the controller when a write takes a held value onto the value that position
// names. The edit is still an edit: it reaches the funnel once, and a write that leaves the value
// where it was reaches it not at all.
describe("an edit that keeps the position reaches the funnel once", () => {
  const drive = (cid: string, addr: MidiAddr, sends: number[][]): number => {
    let applied = 0;
    const engine = new MidiEngine({
      resolve: (x) => bindControl(model, plan, x),
      gate: () => null,
      refused: () => {},
      applied: () => void applied++,
      send: () => {},
      learned: () => {},
      learnPending: () => {},
      now: () => 0,
    });
    engine.setMappings([{ control: cid, addr, mode: "absolute" }]);
    for (const bytes of sends) engine.onMessage(bytes);
    return applied;
  };
  const cc = { type: "cc", channel: 0, controller: 20 } as const;
  const lowMidQ = (): number | undefined => plan.nodeParams.ch1?.eqBands?.[1]?.q;
  const holdQ = (q: number): void => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, eqBands: [{}, { q }] };
  };

  it.each([
    [0.7, 12, 0.71, 1],
    [0.7, 13, 0.71, 1],
    [0.9, 21, 0.89, 1],
    [15.9, 127, 16, 1],
    [0.71, 12, 0.71, 0],
  ])("takes a band Q held at %f with CC %i onto %f, %i edit", (from, value, to, edits) => {
    holdQ(from);
    expect(drive("ch1/q@eq.lowMid", cc, [encodeCc(0, 20, value)])).toBe(edits);
    expect(lowMidQ()).toBe(to);
  });

  /** Hold a value that shares the position CC 64 lands on but is not the value it lands on, then
   *  send CC 64: the plan moves onto that value, and the funnel hears of it once. */
  const ontoTheStop = (cid: string, put: (x: number) => void, near: (s: number) => number[]): void => {
    const c = (): ReturnType<typeof bindControl> & object => bindControl(model, plan, cid)!;
    c().set(64 / 127);
    const landed = c().held!();
    const at = c().get();
    const held = near(landed).find((x) => {
      put(x);
      return x !== landed && c().get() === at;
    });
    expect(held, `the premise: a value sharing ${landed}'s position`).toBeDefined();
    put(held!);
    expect(drive(cid, cc, [encodeCc(0, 20, 64)])).toBe(1);
    expect(c().held!()).toBe(landed);
  };

  it("takes a band frequency held between two positions of its sweep onto a position", () => {
    ontoTheStop(
      "ch1/freq@eq.low",
      (x) => (plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, eqBands: [{ freq: x }] }),
      (s) => [s + 0.1, s - 0.1],
    );
  });

  it("takes a GATE attack held between two stops onto a stop", () => {
    ontoTheStop(
      "ch1/attack@gate",
      (x) => (plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, gate: { attack: x } }),
      (s) => [Number((s + 0.001).toFixed(3)), Number((s - 0.001).toFixed(3))],
    );
  });

  it("takes a compander release held between two stops onto a stop", () => {
    const key = insertFxParamKey("compander", 9);
    const put = (x: number): void => {
      plan.nodeParams["bus.stereo"] = { insertFx: COMPANDER_S, insertFxParams: { [key]: x } };
    };
    put(1650);
    ontoTheStop(controlId("bus.stereo", "insfx", "insfx.compander.9"), put, (s) => [s + 1, s - 1]);
  });

  it("takes a STREAMING delay time held off the wire's grid onto it", () => {
    const put = (x: number): void => {
      plan.nodeParams["bus.stream"] = { ...plan.nodeParams["bus.stream"], delay: { time: x } };
    };
    put(500);
    ontoTheStop(controlId("bus.stream", "delayTime"), put, (s) => [
      Number((s + 0.01).toFixed(2)),
      Number((s - 0.01).toFixed(2)),
    ]);
  });

  it("takes an FX delay time held off the wire's grid onto it", () => {
    const put = (x: number): void => {
      plan.nodeParams["bus.fx2"] = { ...plan.nodeParams["bus.fx2"], fxEffect: { type: 1024, params: { delay: x } } };
    };
    put(5000);
    const step = fxParams(1024).find((x) => x.key === "delay")!.rawStep ?? 1;
    ontoTheStop(controlId("bus.fx2", "fx", "fx.delay"), put, (s) => [s + step, s - step]);
  });
});

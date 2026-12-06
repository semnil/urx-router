// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INSERT_FX_OPTIONS, PAN_BAL_BAL, PAN_BAL_PAN } from "../core/control/params";

const mocks = vi.hoisted(() => ({
  tauri: true,
  receiver: undefined as ((payload: string) => void) | undefined,
  inputReceiver: undefined as ((bytes: number[]) => void) | undefined,
  closeInput: vi.fn(),
  closeMidiWindow: vi.fn(async () => {}),
  focusMidiWindow: vi.fn(async () => {}),
  pinMidiWindow: vi.fn(async () => {}),
  midiCloseInput: vi.fn(() => {}),
  midiCloseOutput: vi.fn(async () => {}),
  midiListInputs: vi.fn(async () => ["Controller In"]),
  midiListOutputs: vi.fn(async () => ["Controller Out"]),
  midiOpenInput: vi.fn(async (_port: string, onMessage: (bytes: number[]) => void) => {
    mocks.inputReceiver = onMessage;
    return mocks.closeInput;
  }),
  midiOpenOutput: vi.fn(async () => {}),
  midiOpenPorts: vi.fn(async (): Promise<[string | null, string | null]> => [null, null]),
  midiSend: vi.fn(async () => {}),
  midiUiAttachMain: vi.fn(async (receiver: (payload: string) => void) => void (mocks.receiver = receiver)),
  midiUiToWindow: vi.fn<(payload: string) => Promise<void>>(async () => {}),
  midiWindowOpen: vi.fn(async () => false),
  openMidiWindow: vi.fn(async () => {}),
}));

vi.mock("../core/platform", () => ({
  closeMidiWindow: mocks.closeMidiWindow,
  focusMidiWindow: mocks.focusMidiWindow,
  pinMidiWindow: mocks.pinMidiWindow,
  isTauri: () => mocks.tauri,
  midiCloseInput: mocks.midiCloseInput,
  midiCloseOutput: mocks.midiCloseOutput,
  midiListInputs: mocks.midiListInputs,
  midiListOutputs: mocks.midiListOutputs,
  midiOpenInput: mocks.midiOpenInput,
  midiOpenOutput: mocks.midiOpenOutput,
  midiOpenPorts: mocks.midiOpenPorts,
  midiSend: mocks.midiSend,
  midiUiAttachMain: mocks.midiUiAttachMain,
  midiUiToWindow: mocks.midiUiToWindow,
  midiWindowOpen: mocks.midiWindowOpen,
  openMidiWindow: mocks.openMidiWindow,
}));
// The production shape of the module: both halves fold away together, so a mock that
// returned only one would let this suite exercise a combination no build produces.
vi.mock("./midi-probe", () => ({ midiProbe: null, startMidiTrace: null }));

import { ensureFixedConnections, setExclusiveConnection } from "../core/plan";
import { connParamContestKey, nodeParamContestPath } from "../core/plan-history";
import { getModel } from "../models";
import { defaultPlan } from "../models/initial-state";
import type { MidiUiIntent, MidiUiState } from "./midi-protocol";
import { MidiControl, type MidiHooks } from "./midi";
import { t } from "../i18n";
import { resetDisplayedSides, setDisplayedSide } from "../core/stereo-side";

const MAPPING = {
  control: "ch1/level",
  addr: { type: "cc", channel: 0, controller: 7 },
  mode: "absolute",
} as const;

function seedMappings(): void {
  localStorage.setItem("urx-midi", JSON.stringify({ models: { URX44V: [MAPPING] } }));
}

function dispatch(intent: MidiUiIntent): void {
  if (!mocks.receiver) throw new Error("MIDI relay is not attached");
  mocks.receiver(JSON.stringify(intent));
}

function lastState(): MidiUiState {
  const payload = mocks.midiUiToWindow.mock.calls.at(-1)?.[0];
  if (typeof payload !== "string") throw new Error("MIDI state was not pushed");
  return JSON.parse(payload) as MidiUiState;
}

async function attached(): Promise<void> {
  await vi.waitFor(() => expect(mocks.receiver).toBeDefined());
  await vi.waitFor(() => expect(mocks.midiWindowOpen).toHaveBeenCalled());
  await Promise.resolve();
}

function install(modelId: "URX22" | "URX44V" = "URX44V") {
  const model = getModel(modelId);
  // `let`, so a case can hand the hooks a different document mid-session the way a
  // cancelled Fetch does. Every other case keeps the object this returns.
  let plan = defaultPlan(modelId);
  ensureFixedConnections(model, plan);
  let blocked: string | null = null;
  const hooks: MidiHooks = {
    getModel: () => model,
    getPlan: () => plan,
    onApplied: vi.fn(),
    blocked: () => blocked,
    onLearnChanged: vi.fn(),
    onStatus: vi.fn(),
  };
  const control = new MidiControl(hooks);
  return {
    control,
    hooks,
    plan,
    model,
    setBlocked: (next: string | null) => void (blocked = next),
    swapPlan: (next: typeof plan) => void (plan = next),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tauri = true;
  mocks.receiver = undefined;
  mocks.inputReceiver = undefined;
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  mocks.midiListInputs.mockResolvedValue(["Controller In"]);
  mocks.midiListOutputs.mockResolvedValue(["Controller Out"]);
  mocks.midiOpenPorts.mockResolvedValue([null, null]);
  mocks.midiOpenInput.mockImplementation(async (_port: string, onMessage: (bytes: number[]) => void) => {
    mocks.inputReceiver = onMessage;
    return mocks.closeInput;
  });
  mocks.midiOpenOutput.mockResolvedValue();
  mocks.midiSend.mockResolvedValue();
  mocks.midiUiAttachMain.mockImplementation(async (receiver: (payload: string) => void) => {
    mocks.receiver = receiver;
  });
  mocks.midiUiToWindow.mockResolvedValue();
  mocks.midiWindowOpen.mockResolvedValue(false);
  mocks.openMidiWindow.mockResolvedValue();
});

describe("MidiControl", () => {
  // An input-stage assignment on a channel that reads no source, or on a switch its jack or
  // source does not carry, has nothing to drive; the window is told why, in place of the
  // behaviour option. An assignment unbound for another reason is not.
  it("marks an input-stage assignment on a channel with no source inactive, and says why", async () => {
    const at = (controller: number) => ({ type: "cc", channel: 0, controller });
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: {
          URX44V: [
            { control: "ch4/gain", addr: at(20), mode: "absolute" },
            { control: "ch4/phantom", addr: at(21), mode: "absolute" },
            { control: "ch3/gain", addr: at(22), mode: "absolute" },
            { control: "ch3/phantom", addr: at(24), mode: "absolute" },
            { control: "ch1/hiZ", addr: at(25), mode: "absolute" },
            { control: "gone/level", addr: at(23), mode: "absolute" },
          ],
        },
      }),
    );
    const { plan } = install();
    plan.connections = plan.connections.filter((c) => !(c.to === "ch4:in" && c.kind === "source"));
    // CH 3 on AUX: a source with no +48V, so its +48V assignment is unbound for another reason.
    setExclusiveConnection(plan, "in.aux:out", "ch3:in", "source");
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().rows).toHaveLength(6));
    const inactive = Object.fromEntries(lastState().rows.map((r) => [r.control, r.inactive]));
    expect(inactive).toEqual({
      "ch4/gain": t().midi.inactiveNoSource("CH 4"),
      "ch4/phantom": t().midi.inactiveNoSource("CH 4"),
      "ch3/gain": undefined,
      "ch3/phantom": t().midi.inactiveNoSwitch("CH 3", t().inspector.phantom),
      // CH 1 reads jack 1, which has no Hi-Z.
      "ch1/hiZ": t().midi.inactiveNoSwitch("CH 1", t().inspector.hiZ),
      "gone/level": undefined,
    });
  });

  it("restores mappings and pushes a fully resolved state when the window is ready", async () => {
    seedMappings();
    const { control } = install();
    await attached();

    expect(control.isMapped("ch1/level")).toBe(true);
    expect(control.addrOf("ch1/level")).toBe("CH 1 CC 7");
    expect(control.addrOf("ch2/level")).toBeNull();
    control.arm("not/a/control");
    expect(control.armedId()).toBeNull();

    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["Controller In"]));
    expect(lastState()).toMatchObject({
      inputs: ["Controller In"],
      outputs: ["Controller Out"],
      input: null,
      output: null,
      learnOn: false,
      armed: null,
      theme: "dark",
    });
    expect(lastState().rows).toEqual([
      expect.objectContaining({
        control: "ch1/level",
        addr: "CH 1 CC 7",
        kind: "continuous",
        option: "mode",
        mode: "absolute",
        linked: false,
      }),
    ]);

    document.documentElement.setAttribute("data-theme", "light");
    control.relocalize();
    expect(lastState().theme).toBe("light");
    control.toggleWindow();
    expect(mocks.closeMidiWindow).toHaveBeenCalledOnce();

    dispatch({ type: "closed" });
    control.toggleWindow();
    expect(mocks.openMidiWindow).toHaveBeenCalledOnce();
  });

  it("drives learn, mapping patch and removal intents through one persisted state", async () => {
    seedMappings();
    const { control, hooks } = install();
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "learn", on: true });
    expect(control.learnActive()).toBe(true);
    expect(mocks.focusMidiWindow).toHaveBeenCalledOnce();
    // And pinned for as long as the arming lasts — the click that follows is in
    // the main window, which is what used to bury the panel.
    expect(mocks.pinMidiWindow).toHaveBeenCalledWith(true);

    control.arm("ch1/level");
    expect(control.armedId()).toBe("ch1/level");
    expect(lastState().armed).toContain("CH 1");

    dispatch({ type: "mode", control: "ch1/level", mode: "pickup" });
    expect(JSON.parse(localStorage.getItem("urx-midi")!).models.URX44V[0].mode).toBe("pickup");

    dispatch({ type: "remove", control: "ch1/level" });
    expect(control.isMapped("ch1/level")).toBe(false);
    expect(JSON.parse(localStorage.getItem("urx-midi")!).models.URX44V).toEqual([]);

    dispatch({ type: "closed" });
    expect(control.learnActive()).toBe(false);
    expect(control.armedId()).toBeNull();
    expect(hooks.onLearnChanged).toHaveBeenCalled();
  });

  // Arming is a state the main window shows only as a ring on the control, and while it lasts
  // that control's keys arm rather than edit. So learn turning on, a control being armed and
  // learn turning off are each said on the main window's status line, which is a live region.
  // A learn dropped by a plan replacement is not: that line belongs to the replacement.
  it("says on the status line that learn turned on, what it armed, and that it turned off", async () => {
    const { control, hooks } = install();
    await attached();
    dispatch({ type: "ready" });
    const said = (): unknown => vi.mocked(hooks.onStatus).mock.calls.at(-1)?.[0];

    dispatch({ type: "learn", on: true });
    expect(said()).toBe(t().midi.hintLearn);
    control.arm("ch1/level");
    expect(said()).toBe(t().midi.hintArmed("CH 1 · Level"));
    // A GEQ scope names its side, and a band's names the band as the unit labels it.
    control.arm("bus.mix1/geqOn@geq.r");
    expect(said()).toBe(t().midi.hintArmed("MIX 1 · GEQ R · GEQ"));
    control.arm("bus.mix1/gain@geq.l.17");
    expect(said()).toBe(t().midi.hintArmed("MIX 1 · GEQ L 1k · Gain"));
    control.arm("ch1/level");
    // The window's own line is not the place for it: its hint already says the same.
    expect(lastState().status).toBe("");
    dispatch({ type: "learn", on: false });
    expect(said()).toBe(t().midi.learnOff);

    dispatch({ type: "learn", on: true });
    vi.mocked(hooks.onStatus).mockClear();
    control.onModelChanged();
    expect(control.learnActive()).toBe(false);
    expect(hooks.onStatus).not.toHaveBeenCalledWith(t().midi.learnOff);
  });

  it("opens, reconciles and closes ports while persisting only live selections", async () => {
    const { hooks } = install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["Controller In"]));

    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.midiOpenInput).toHaveBeenCalledWith("Controller In", expect.any(Function)));
    await vi.waitFor(() => expect(lastState().input).toBe("Controller In"));
    expect(JSON.parse(localStorage.getItem("urx-midi")!).input).toBe("Controller In");

    dispatch({ type: "port", dir: "out", name: "Controller Out" });
    await vi.waitFor(() => expect(lastState().output).toBe("Controller Out"));
    expect(JSON.parse(localStorage.getItem("urx-midi")!).output).toBe("Controller Out");

    dispatch({ type: "port", dir: "in", name: null });
    await vi.waitFor(() => expect(mocks.closeInput).toHaveBeenCalledOnce());
    expect(lastState().input).toBeNull();
    dispatch({ type: "port", dir: "out", name: null });
    await vi.waitFor(() => expect(mocks.midiCloseOutput).toHaveBeenCalledOnce());
    expect(lastState().output).toBeNull();

    mocks.midiOpenInput.mockRejectedValueOnce(new Error("midi-port-not-found"));
    dispatch({ type: "port", dir: "in", name: "Missing" });
    await vi.waitFor(() => expect(hooks.onStatus).toHaveBeenCalled());
    expect(lastState().input).toBeNull();
  });

  it("applies incoming mapped MIDI and reports a gated sweep", async () => {
    seedMappings();
    const { hooks, plan, setBlocked } = install();
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    mocks.inputReceiver!([0xb0, 7, 127]);
    expect(hooks.onApplied).toHaveBeenCalledOnce();
    expect(
      plan.connections.find((connection) => connection.from === "ch1:out" && connection.to === "bus.stereo:in")?.params
        ?.level,
    ).toBe(10);

    setBlocked("busy");
    mocks.inputReceiver!([0xb0, 7, 0]);
    expect(hooks.onApplied).toHaveBeenCalledOnce();
    expect(hooks.onStatus).toHaveBeenCalledWith("busy");
  });

  // A linked stereo pair holds ONE insert effect between them — one device slot — so an edit
  // to either member has to reach the other. The console's own funnel mirrors twice, and this
  // one mirrored only the BAL way, which is a NO-OP in PAN mode: the plan then held two
  // answers for one effect and the next flush emitted both, one per instance.
  //
  // Asked in PAN deliberately: in BAL the first mirror already copies the pair, so the case
  // would pass with the second one absent.
  it("mirrors an insert-FX edit onto a PAN-linked partner", async () => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({ models: { URX44V: [{ ...MAPPING, control: "ch1/insertFxOn" }] } }),
    );
    const { hooks, plan } = install();
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      stereoLink: true,
      panBal: PAN_BAL_PAN,
      insertFx: INSERT_FX_OPTIONS[1].value,
      insertFxOn: true,
    };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, insertFx: INSERT_FX_OPTIONS[1].value, insertFxOn: true };
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    // The edge default: one press at or above 64 flips it.
    mocks.inputReceiver!([0xb0, 7, 127]);
    expect(hooks.onApplied).toHaveBeenCalledOnce();
    expect(plan.nodeParams.ch1?.insertFxOn, "the member the mapping names").toBe(false);
    expect(plan.nodeParams.ch2?.insertFxOn, "and its partner, which shares the effect").toBe(false);
    // The funnel reports the partner moved, which is what earns the partner's repaint.
    expect(vi.mocked(hooks.onApplied).mock.calls.at(-1)?.[1], "reported as mirrored").toBe(true);
  });

  // A mirror that writes the value the partner ALREADY holds leaves no diff, and the plan's
  // own diff is all this funnel used to hand the ledger. A device read in flight then reads
  // the partner as untouched, takes it back to what the unit answered, and the pair splits —
  // with the next flush sending the two values out. So the apply names what it ASSERTED,
  // whether or not anything moved.
  it("names the partner's key even when the mirror's write moved nothing", async () => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: { URX44V: [{ control: "ch1/hpf", addr: MAPPING.addr, mode: "absolute" }] },
      }),
    );
    const { hooks, plan } = install();
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_PAN, hpf: true };
    // The partner already holds what the mirror is about to write it: the press flips the
    // member the mapping names from ON to OFF, and the partner is OFF already.
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, hpf: false };
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    mocks.inputReceiver!([0xb0, 7, 127]);
    expect(hooks.onApplied).toHaveBeenCalledOnce();
    const keys = vi.mocked(hooks.onApplied).mock.calls.at(-1)?.[2] ?? [];
    expect(plan.nodeParams.ch1?.hpf, "the press flipped the member it names").toBe(false);
    expect(plan.nodeParams.ch2?.hpf, "nothing moved on the partner").toBe(false);
    expect(keys, "the member the mapping names").toContain(nodeParamContestPath("ch1", "hpf"));
    expect(keys, "and the partner the mirror wrote").toContain(nodeParamContestPath("ch2", "hpf"));
  });

  // The same, for the two kinds the funnel used to name NOTHING at all: a value inside a
  // nested group, and one that lives on the wire rather than on the node. Both are copied to
  // the partner by mirrorLinkedPair, and with the partner already holding the value the copy
  // writes, nothing in the plan's diff says the app touched it.
  it.each([
    ["a nested group's field", "ch1/threshold@gate", "gate.threshold", (ch: string) => ({ gate: { threshold: -30 } })],
  ])("names the partner's %s", async (_label, control, path, seed) => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({ models: { URX44V: [{ control, addr: MAPPING.addr, mode: "absolute" }] } }),
    );
    const { hooks, plan } = install();
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_BAL, ...seed("ch1") };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, ...seed("ch2") };
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    mocks.inputReceiver!([0xb0, 7, 127]);
    const keys = vi.mocked(hooks.onApplied).mock.calls.at(-1)?.[2] ?? [];
    expect(keys, "the member the mapping names").toContain(nodeParamContestPath("ch1", path));
    expect(keys, "and the partner the mirror wrote").toContain(nodeParamContestPath("ch2", path));
  });

  // Switching a COMP 1-knob on also writes attack, release, Auto Makeup and the level, and any of
  // them can already hold the value it writes — as after an ON and OFF — so nothing in the plan's
  // diff says the app touched them. A device read in flight would then take them back. The apply
  // names each of them, on the member and, where the pair mirror carries them, on the partner.
  it.each([
    ["a channel", false],
    ["a STEREO-linked pair", true],
  ])("names every value a COMP 1-knob switched on writes, on %s", async (_label, linked) => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({ models: { URX44V: [{ control: "ch1/oneKnob@comp", addr: MAPPING.addr, mode: "absolute" }] } }),
    );
    const { hooks, plan } = install();
    const comp = { oneKnob: false, attack: 24.87, release: 295.5, autoMakeup: false, oneKnobLevel: 0 };
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      comp,
      ...(linked ? { stereoLink: true, panBal: PAN_BAL_BAL } : {}),
    };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, comp };
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    mocks.inputReceiver!([0xb0, 7, 127]);
    expect(plan.nodeParams.ch1?.comp?.oneKnob).toBe(true);
    const keys = vi.mocked(hooks.onApplied).mock.calls.at(-1)?.[2] ?? [];
    for (const key of ["oneKnob", "attack", "release", "autoMakeup", "oneKnobLevel"]) {
      expect(keys, `CH 1 ${key}`).toContain(nodeParamContestPath("ch1", `comp.${key}`));
      if (linked) expect(keys, `CH 2 ${key}`).toContain(nodeParamContestPath("ch2", `comp.${key}`));
      else expect(keys, `CH 2 ${key}`).not.toContain(nodeParamContestPath("ch2", `comp.${key}`));
    }
  });

  // The multi-band compressor's 1-knob, switched on, sets the Level and the values it holds fixed,
  // any of which can already hold the value it writes; the apply sets them and names each.
  it("sets and names every value an M.B.Comp 1-knob switched on writes", async () => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: { URX44V: [{ control: "bus.mix1/insfx@insfx.mbc.6", addr: MAPPING.addr, mode: "absolute" }] },
      }),
    );
    const { hooks, plan } = install();
    plan.nodeParams["bus.mix1"] = {
      ...plan.nodeParams["bus.mix1"],
      insertFx: 1792,
      insertFxOn: true,
      insertFxParams: { "mbc:7": 0, "mbc:26": 68 },
    };
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    mocks.inputReceiver!([0xb0, 7, 127]);
    const params = plan.nodeParams["bus.mix1"]?.insertFxParams as Record<string, number>;
    expect(params["mbc:6"]).toBe(1);
    expect(params["mbc:8"], "LOW Attack").toBe(17);
    const keys = vi.mocked(hooks.onApplied).mock.calls.at(-1)?.[2] ?? [];
    for (const slot of [7, 8, 12, 13, 17, 18, 22, 23, 24, 25, 26])
      expect(keys, `slot ${slot}`).toContain(nodeParamContestPath("bus.mix1", `insertFxParams.mbc:${slot}`));
  });

  it("names the partner's send parameter", async () => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({ models: { URX44V: [{ control: "ch1/level", addr: MAPPING.addr, mode: "absolute" }] } }),
    );
    const { hooks, plan } = install();
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_BAL };
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    mocks.inputReceiver!([0xb0, 7, 127]);
    const keys = vi.mocked(hooks.onApplied).mock.calls.at(-1)?.[2] ?? [];
    const wire = (ch: string): string => connParamContestKey(`${ch}:out`, "bus.stereo:in", "level");
    expect(keys, "the member the mapping names").toContain(wire("ch1"));
    expect(keys, "and the partner the mirror wrote").toContain(wire("ch2"));
  });

  it("names the send pans a Pan Link switch set to their sources", async () => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({ models: { URX44V: [{ control: "bus.mix1/panLink", addr: MAPPING.addr, mode: "absolute" }] } }),
    );
    const { hooks, plan } = install();
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    mocks.inputReceiver!([0xb0, 7, 127]);
    expect(plan.nodeParams["bus.mix1"]?.panLink).toBe(true);
    const keys = vi.mocked(hooks.onApplied).mock.calls.at(-1)?.[2] ?? [];
    expect(keys, "the switch itself").toContain(nodeParamContestPath("bus.mix1", "panLink"));
    expect(keys, "and the send pan it set").toContain(connParamContestKey("ch1:out", "bus.mix1:in", "pan"));
  });

  // …and only where the pair shares the key. The head amp is the jack each member reads, so the
  // mirror leaves the partner's alone and naming it would take the device's answer away.
  it("does not name the partner's head amp", async () => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: { URX44V: [{ control: "ch1/gain", addr: MAPPING.addr, mode: "absolute" }] },
      }),
    );
    const { hooks, plan } = install();
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_BAL };
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    mocks.inputReceiver!([0xb0, 7, 127]);
    const keys = vi.mocked(hooks.onApplied).mock.calls.at(-1)?.[2] ?? [];
    // CH 1 reads jack 1 and CH 2 jack 2.
    expect(keys).toContain(nodeParamContestPath("in.micline_1_2", "gainL"));
    expect(keys).not.toContain(nodeParamContestPath("in.micline_1_2", "gainR"));
  });

  // The bound-control memo is the one holder of a plan reference here — every other
  // view resolves through getPlan() per use. If it did not notice a replacement, the
  // controller would go on writing into a document nothing is showing: the fader on
  // screen would sit still while the unit moved.
  //
  // ⚠️ This pins a BACKSTOP, not a live path. The replacement it was written for — a
  // cancelled Fetch restoring a pre-read clone outside loadPlan — no longer happens
  // (main.ts: the read runs against a private copy and the module plan object is never
  // replaced), and loadPlan, the one replacement left, announces itself. So this case
  // passing says the memo would survive a future silent replacement; it does not say
  // one exists. `e2e/race/t3b-undo.spec.ts`'s variant is titled after the path that is
  // gone, which is why the ledger does not name this as its guard.
  const levelOf = (p: { connections: Array<{ from: string; to: string; params?: { level?: number } }> }): number =>
    p.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in")!.params!.level!;

  it("writes the document that is loaded now, not the one a control was bound against", async () => {
    seedMappings();
    const { hooks, plan, model, swapPlan } = install();
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());

    mocks.inputReceiver!([0xb0, 7, 127]);
    expect(levelOf(plan)).toBe(10);

    // The shape of a cancelled Fetch: a different Plan object, same model, restored
    // outside every path that would announce it. Nothing here is about a cache — that is
    // the point: whatever resolve() does internally, the write has to land on the document
    // the app is showing, and this fails against any memo that outlives it.
    const restored = defaultPlan("URX44V");
    ensureFixedConnections(model, restored);
    const restoredBefore = levelOf(restored);
    swapPlan(restored);

    mocks.inputReceiver!([0xb0, 7, 64]);
    expect(hooks.onApplied).toHaveBeenCalledTimes(2);
    expect(levelOf(restored)).not.toBe(restoredBefore);
    // …and the document that is gone was not written to a second time.
    expect(levelOf(plan)).toBe(10);
  });
});

describe("MidiControl, the races and vocabularies around a port", () => {
  // Completion order used to decide instead of selection order. A slow open is exactly
  // what a wedged port gives you — and exactly when the operator is re-picking — so the
  // open landed after their "None" and installed itself over it: the select read None
  // while the port stayed open on the shell, delivering into the engine and editing the
  // plan, and it was saved and restored at the next boot.
  it("lets the operator's later choice win over an open still in flight", async () => {
    const { control } = install();
    void control;
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["Controller In"]));

    let land!: () => void;
    const stalled = new Promise<void>((r) => (land = r));
    mocks.midiOpenInput.mockImplementationOnce(async (_port: string, onMessage: (bytes: number[]) => void) => {
      mocks.inputReceiver = onMessage;
      await stalled;
      return mocks.closeInput;
    });

    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.midiOpenInput).toHaveBeenCalled());
    dispatch({ type: "port", dir: "in", name: null });
    await vi.waitFor(() => expect(lastState().input).toBeNull());

    land();
    await vi.waitFor(() => expect(mocks.closeInput).toHaveBeenCalled());
    // The stalled open closed ITSELF rather than taking the slot the operator cleared.
    expect(lastState().input).toBeNull();
    expect(JSON.parse(localStorage.getItem("urx-midi")!).input).toBeUndefined();
  });

  // The A -> B case, which is the one a per-completion guard cannot fix: the shell's
  // open REPLACES whatever is held and its close closes whatever is held, neither
  // taking a port — so with two opens in flight the slot ends up holding whichever
  // finished last, and a stale continuation "cleaning up after itself" closes the port
  // that superseded it. The intents are run one at a time instead.
  it("opens the port chosen last, not the open that finished last", async () => {
    mocks.midiListInputs.mockResolvedValue(["A", "B"]);
    const { control } = install();
    void control;
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["A", "B"]));

    const opened: string[] = [];
    let land!: () => void;
    const stalled = new Promise<void>((r) => (land = r));
    mocks.midiOpenInput.mockImplementation(async (port: string, onMessage: (bytes: number[]) => void) => {
      mocks.inputReceiver = onMessage;
      if (port === "A") await stalled;
      opened.push(port);
      return mocks.closeInput;
    });

    dispatch({ type: "port", dir: "in", name: "A" });
    // A is genuinely in flight before B is chosen — the shape a per-completion guard
    // cannot fix, since by then the shell already holds A.
    await vi.waitFor(() => expect(mocks.midiOpenInput).toHaveBeenCalledWith("A", expect.any(Function)));
    dispatch({ type: "port", dir: "in", name: "B" });
    land();
    await vi.waitFor(() => expect(lastState().input).toBe("B"));
    // B's open ran AFTER A's finished, so the shell's slot ends on B. Racing them left
    // it on whichever resolved last.
    expect(opened).toEqual(["A", "B"]);
    expect(JSON.parse(localStorage.getItem("urx-midi")!).input).toBe("B");
  });

  // Runs of three, each with the first open still in flight when the other two are chosen.
  // One open is in flight at a time, the choice in the middle is replaced before its turn
  // and never reaches the shell — neither as an open nor, for None, as a close — and the
  // last one is what is open, shown and stored.
  it.each([
    { name: "A, B, C", then: ["B", "C"], opens: ["A", "C"] },
    { name: "A, B, A", then: ["B", "A"], opens: ["A", "A"] },
    { name: "A, None, B", then: [null, "B"], opens: ["A", "B"] },
  ])("runs $name as the first choice and the last, one open at a time", async ({ then, opens }) => {
    mocks.midiListInputs.mockResolvedValue(["A", "B", "C"]);
    install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["A", "B", "C"]));

    const begun: string[] = [];
    const land: (() => void)[] = [];
    let inFlight = 0;
    let mostInFlight = 0;
    mocks.midiOpenInput.mockImplementation(async (port: string, onMessage: (bytes: number[]) => void) => {
      mocks.inputReceiver = onMessage;
      begun.push(port);
      mostInFlight = Math.max(mostInFlight, ++inFlight);
      await new Promise<void>((r) => land.push(r));
      inFlight--;
      return mocks.closeInput;
    });

    dispatch({ type: "port", dir: "in", name: "A" });
    await vi.waitFor(() => expect(begun).toEqual(["A"]));
    for (const name of then) dispatch({ type: "port", dir: "in", name });
    land[0]();
    await vi.waitFor(() => expect(begun).toEqual(opens));
    land[1]();

    const last = opens[1];
    await vi.waitFor(() => expect(JSON.parse(localStorage.getItem("urx-midi")!).input).toBe(last));
    expect(lastState().input).toBe(last);
    expect(begun).toEqual(opens);
    expect(mostInFlight).toBe(1);
    expect(mocks.closeInput).not.toHaveBeenCalled();
    expect(mocks.midiCloseInput).not.toHaveBeenCalled();
  });

  // The two directions are queued apart, so a switch of both at once is two runs like the
  // ones above, whatever order their opens finish in.
  it("ends each direction on its own last choice when both are switched at once", async () => {
    mocks.midiListInputs.mockResolvedValue(["A", "B"]);
    mocks.midiListOutputs.mockResolvedValue(["X", "Y"]);
    install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().outputs).toEqual(["X", "Y"]));

    const begun: string[] = [];
    const land = new Map<string, () => void>();
    mocks.midiOpenInput.mockImplementation(async (port: string, onMessage: (bytes: number[]) => void) => {
      mocks.inputReceiver = onMessage;
      begun.push(port);
      await new Promise<void>((r) => land.set(port, r));
      return mocks.closeInput;
    });
    mocks.midiOpenOutput.mockImplementation(async (...args: unknown[]) => {
      const port = args[0] as string;
      begun.push(port);
      await new Promise<void>((r) => land.set(port, r));
    });

    dispatch({ type: "port", dir: "in", name: "A" });
    dispatch({ type: "port", dir: "out", name: "X" });
    await vi.waitFor(() => expect(begun).toEqual(["A", "X"]));
    dispatch({ type: "port", dir: "in", name: "B" });
    dispatch({ type: "port", dir: "out", name: "Y" });

    // The output's two opens finish before the input's first.
    land.get("X")!();
    await vi.waitFor(() => expect(begun).toEqual(["A", "X", "Y"]));
    land.get("Y")!();
    await vi.waitFor(() => expect(lastState().output).toBe("Y"));
    land.get("A")!();
    await vi.waitFor(() => expect(begun).toEqual(["A", "X", "Y", "B"]));
    land.get("B")!();

    await vi.waitFor(() => expect(lastState()).toMatchObject({ input: "B", output: "Y" }));
    expect(JSON.parse(localStorage.getItem("urx-midi")!)).toMatchObject({ input: "B", output: "Y" });
  });

  // The boot restore is the third writer of the port slots, after the two intents, and
  // the window is usable while it is still in flight — a saved port that opens slowly is
  // exactly the wedged one the operator is re-picking away from. Outside the queue it
  // completed after their choice and installed itself over it: the shell held A, the
  // select said B, and A went back into the store for the next boot.
  it("lets a choice made during the boot restore win over the port being restored", async () => {
    localStorage.setItem("urx-midi", JSON.stringify({ input: "A" }));
    mocks.midiListInputs.mockResolvedValue(["A", "B"]);

    const opened: string[] = [];
    let land!: () => void;
    const stalled = new Promise<void>((r) => (land = r));
    mocks.midiOpenInput.mockImplementation(async (port: string, onMessage: (bytes: number[]) => void) => {
      mocks.inputReceiver = onMessage;
      if (port === "A") await stalled;
      opened.push(port);
      return mocks.closeInput;
    });

    install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(mocks.midiOpenInput).toHaveBeenCalledWith("A", expect.any(Function)));

    // The operator picks B while the restore of A is still in flight.
    dispatch({ type: "port", dir: "in", name: "B" });
    land();

    await vi.waitFor(() => expect(lastState().input).toBe("B"));
    expect(opened).toEqual(["A", "B"]); // B's open ran after A's, so the shell ends on B
    expect(JSON.parse(localStorage.getItem("urx-midi")!).input).toBe("B");
  });

  // …and "None" during the restore means none, rather than the saved port coming back.
  it("lets None during the boot restore stand", async () => {
    localStorage.setItem("urx-midi", JSON.stringify({ input: "A" }));
    mocks.midiListInputs.mockResolvedValue(["A", "B"]);

    let land!: () => void;
    const stalled = new Promise<void>((r) => (land = r));
    mocks.midiOpenInput.mockImplementation(async (port: string, onMessage: (bytes: number[]) => void) => {
      mocks.inputReceiver = onMessage;
      if (port === "A") await stalled;
      return mocks.closeInput;
    });

    install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(mocks.midiOpenInput).toHaveBeenCalledWith("A", expect.any(Function)));

    dispatch({ type: "port", dir: "in", name: null });
    land();

    await vi.waitFor(() => expect(mocks.closeInput).toHaveBeenCalled());
    expect(lastState().input).toBeNull();
    expect(JSON.parse(localStorage.getItem("urx-midi")!).input).toBeUndefined();
  });

  // `midi_close_input` closes whatever the shell holds and takes no argument, so
  // holding a closer buys nothing — and conditioning the close on holding one is a
  // gap: after a reconcile adopts a port the shell already had, there is no closer.
  it("closes the shell's input even with no closer of its own in hand", async () => {
    mocks.midiOpenPorts.mockResolvedValueOnce(["Controller In", null]);
    const { control } = install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().input).toBe("Controller In"));
    void control;

    dispatch({ type: "port", dir: "in", name: null });
    await vi.waitFor(() => expect(mocks.midiCloseInput).toHaveBeenCalled());
    expect(lastState().input).toBeNull();
  });

  // The shell's answer about open ports describes the moment it was taken. A close inside
  // that round trip leaves an answer that still names the port, and adopting it put the
  // selection back: the window showed the port as chosen while the shell held nothing, with
  // no way back through the select, since picking the same entry again fires no `change`.
  it("keeps None when it is chosen while the shell's answer about open ports is on its way", async () => {
    install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["Controller In"]));
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(lastState().input).toBe("Controller In"));

    let answer: ((held: [string | null, string | null]) => void) | undefined;
    mocks.midiOpenPorts.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    dispatch({ type: "ready" }); // the window announcing itself is what asks
    await vi.waitFor(() => expect(answer).toBeDefined());

    dispatch({ type: "port", dir: "in", name: null });
    await vi.waitFor(() => expect(mocks.closeInput).toHaveBeenCalledOnce());
    expect(lastState().input).toBeNull();

    const pushes = mocks.midiUiToWindow.mock.calls.length;
    answer!(["Controller In", null]); // what the shell held when it took the question
    // The refresh that asked pushes once its answer is in, adopted or not.
    await vi.waitFor(() => expect(mocks.midiUiToWindow.mock.calls.length).toBeGreaterThan(pushes));
    expect(lastState().input).toBeNull();
  });

  // The output's half, where the adopted name is also a place to send: feedback went to
  // a slot the shell had emptied, failed, and ended in the stalled wording.
  it("keeps the output at None the same way, and sends nothing at the port it closed", async () => {
    seedMappings();
    const { control } = install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().outputs).toEqual(["Controller Out"]));
    dispatch({ type: "port", dir: "out", name: "Controller Out" });
    await vi.waitFor(() => expect(lastState().output).toBe("Controller Out"));

    let answer: ((held: [string | null, string | null]) => void) | undefined;
    mocks.midiOpenPorts.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(answer).toBeDefined());

    dispatch({ type: "port", dir: "out", name: null });
    await vi.waitFor(() => expect(mocks.midiCloseOutput).toHaveBeenCalledOnce());

    const pushes = mocks.midiUiToWindow.mock.calls.length;
    answer!([null, "Controller Out"]);
    await vi.waitFor(() => expect(mocks.midiUiToWindow.mock.calls.length).toBeGreaterThan(pushes));
    expect(lastState().output).toBeNull();

    control.liveReadSettled(); // a readback settling is what sends every mapped value
    await Promise.resolve();
    expect(mocks.midiSend).not.toHaveBeenCalled();
  });

  // The webview does not keep the order of two requests the page did not await (WebView2
  // was seen reordering them), and the shell's close takes no port: it closes whatever is
  // held. A close followed by the next open of the same direction, taken in reverse, opened
  // the new port and then closed it, while the page showed it as open. The open is not sent
  // until the close has been answered, which is the shell having taken it.
  it("does not send the next input open until the close before it is answered", async () => {
    mocks.midiListInputs.mockResolvedValue(["A", "B"]);
    install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["A", "B"]));
    dispatch({ type: "port", dir: "in", name: "A" });
    await vi.waitFor(() => expect(lastState().input).toBe("A"));

    let closed = false;
    let answerClose!: () => void;
    mocks.closeInput.mockImplementationOnce(
      () => new Promise<void>((r) => (answerClose = () => ((closed = true), r()))),
    );
    const sentWhileClosing: boolean[] = [];
    mocks.midiOpenInput.mockImplementation(async (_port: string, onMessage: (bytes: number[]) => void) => {
      sentWhileClosing.push(!closed);
      mocks.inputReceiver = onMessage;
      return mocks.closeInput;
    });

    dispatch({ type: "port", dir: "in", name: null });
    await vi.waitFor(() => expect(mocks.closeInput).toHaveBeenCalled()); // the close is out
    dispatch({ type: "port", dir: "in", name: "B" });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mocks.midiOpenInput).not.toHaveBeenCalledWith("B", expect.anything());

    answerClose();
    await vi.waitFor(() => expect(lastState().input).toBe("B"));
    expect(sentWhileClosing).toEqual([false]);
  });

  // The output's half. Its close also comes from the give-up of a stalled port, outside the
  // queue, so the wait is on the close itself rather than on the queue's order.
  it("does not send the next output open until the close before it is answered", async () => {
    mocks.midiListOutputs.mockResolvedValue(["A", "B"]);
    install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().outputs).toEqual(["A", "B"]));
    dispatch({ type: "port", dir: "out", name: "A" });
    await vi.waitFor(() => expect(lastState().output).toBe("A"));

    let closed = false;
    let answerClose!: () => void;
    mocks.midiCloseOutput.mockImplementationOnce(
      () => new Promise<void>((r) => (answerClose = () => ((closed = true), r()))),
    );
    const sentWhileClosing: boolean[] = [];
    mocks.midiOpenOutput.mockImplementation(async () => void sentWhileClosing.push(!closed));

    dispatch({ type: "port", dir: "out", name: null });
    await vi.waitFor(() => expect(mocks.midiCloseOutput).toHaveBeenCalled()); // the close is out
    dispatch({ type: "port", dir: "out", name: "B" });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mocks.midiOpenOutput).not.toHaveBeenCalledWith("B");

    answerClose();
    await vi.waitFor(() => expect(lastState().output).toBe("B"));
    expect(sentWhileClosing).toEqual([false]);
  });

  // The open-ports question after a close, taken in reverse, is answered from before the
  // close and names the port being closed; the close was counted when it was sent, so the
  // answer is not discarded and the page puts the port back. The question waits for every
  // close still unanswered, in either direction.
  it("does not ask which ports are open until a close before it is answered", async () => {
    install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["Controller In"]));
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(lastState().input).toBe("Controller In"));

    let answerClose!: () => void;
    mocks.closeInput.mockImplementationOnce(() => new Promise<void>((r) => (answerClose = r)));
    dispatch({ type: "port", dir: "in", name: null });
    await vi.waitFor(() => expect(mocks.closeInput).toHaveBeenCalled());

    const asked = mocks.midiOpenPorts.mock.calls.length;
    dispatch({ type: "ready" }); // the window announcing itself is what asks
    await vi.waitFor(() => expect(mocks.midiListInputs.mock.calls.length).toBeGreaterThan(1));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mocks.midiOpenPorts.mock.calls.length).toBe(asked);

    answerClose();
    await vi.waitFor(() => expect(mocks.midiOpenPorts.mock.calls.length).toBe(asked + 1));
    expect(lastState().input).toBeNull();
  });

  // The question waits for the closes unanswered when it starts, and a close of the other
  // direction can begin while it waits. That one is neither awaited nor seen by the change
  // count unless the count is taken before the wait: the answer, taken before the shell
  // took the second close, put that port back, and on the output side feedback was sent to
  // it. A close begun during the wait now drops the question, as one inside its round trip does.
  it.each(["in", "out"] as const)(
    "does not put a port back that closed while the question waited for the %s close",
    async (first) => {
      seedMappings();
      const { control } = install();
      await attached();
      dispatch({ type: "ready" });
      await vi.waitFor(() => expect(mocks.midiOpenPorts).toHaveBeenCalledOnce());
      dispatch({ type: "port", dir: "in", name: "Controller In" });
      dispatch({ type: "port", dir: "out", name: "Controller Out" });
      await vi.waitFor(() => expect(lastState()).toMatchObject({ input: "Controller In", output: "Controller Out" }));

      // The shell's slots. The first close has been taken and only its answer is held
      // back; the second is taken when its answer comes, after the question.
      const shell: Record<"in" | "out", string | null> = { in: "Controller In", out: "Controller Out" };
      const answers: Partial<Record<"in" | "out", () => void>> = {};
      const second = first === "in" ? "out" : "in";
      const close = (dir: "in" | "out"): Promise<void> =>
        new Promise<void>((resolve) => {
          if (dir === first) shell[dir] = null;
          answers[dir] = () => ((shell[dir] = null), resolve());
        });
      mocks.closeInput.mockImplementationOnce(() => close("in"));
      mocks.midiCloseOutput.mockImplementationOnce(() => close("out"));
      let asked = false;
      mocks.midiOpenPorts.mockImplementation(async () => ((asked = true), [shell.in, shell.out]));

      dispatch({ type: "closed" });
      let answerList!: () => void;
      mocks.midiListInputs.mockImplementationOnce(
        () => new Promise<string[]>((r) => (answerList = () => r(["Controller In"]))),
      );
      dispatch({ type: "ready" });
      dispatch({ type: "port", dir: first, name: null });
      await vi.waitFor(() => expect(answers[first]).toBeDefined());
      answerList();
      for (let i = 0; i < 30; i++) await Promise.resolve(); // the refresh is waiting on the first close
      dispatch({ type: "port", dir: second, name: null });
      await vi.waitFor(() => expect(answers[second]).toBeDefined());
      const refreshed = asked
        ? Promise.resolve()
        : new Promise<void>((r) => void mocks.midiUiToWindow.mockImplementationOnce(async () => r()));
      answers[first]!();
      await refreshed;
      answers[second]!();
      control.liveReadSettled(); // a readback settling is what sends every mapped value
      await Promise.resolve();

      expect(shell).toEqual({ in: null, out: null });
      expect({ input: lastState().input, output: lastState().output }).toEqual({ input: null, output: null });
      expect(mocks.midiSend).not.toHaveBeenCalled();
    },
  );

  // A failed open is said on the status line, and the wording names no port. Said for an
  // attempt the operator has already chosen away from, it arrives after their new choice
  // and reads as that port's failure — and stays there once that port is open.
  it("says nothing about a failed input open the operator has already chosen away from", async () => {
    mocks.midiListInputs.mockResolvedValue(["A", "B"]);
    const { hooks } = install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["A", "B"]));

    let fail!: (err: Error) => void;
    const stalled = new Promise<never>((_, reject) => (fail = reject));
    mocks.midiOpenInput.mockImplementation(async (port: string, onMessage: (bytes: number[]) => void) => {
      mocks.inputReceiver = onMessage;
      if (port === "A") await stalled;
      return mocks.closeInput;
    });

    dispatch({ type: "port", dir: "in", name: "A" });
    await vi.waitFor(() => expect(mocks.midiOpenInput).toHaveBeenCalledWith("A", expect.any(Function)));
    dispatch({ type: "port", dir: "in", name: "B" });
    fail(new Error("midi-open-failed: busy"));

    await vi.waitFor(() => expect(lastState().input).toBe("B"));
    expect(hooks.onStatus).not.toHaveBeenCalled();
    expect(lastState().status).toBe("");
  });

  it("says nothing about a failed output open the operator has already chosen away from", async () => {
    mocks.midiListOutputs.mockResolvedValue(["X", "Y"]);
    const { hooks } = install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().outputs).toEqual(["X", "Y"]));

    let fail!: (err: Error) => void;
    const stalled = new Promise<never>((_, reject) => (fail = reject));
    mocks.midiOpenOutput.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === "X") await stalled;
    });

    dispatch({ type: "port", dir: "out", name: "X" });
    await vi.waitFor(() => expect(mocks.midiOpenOutput).toHaveBeenCalledWith("X"));
    dispatch({ type: "port", dir: "out", name: "Y" });
    fail(new Error("midi-open-failed: busy"));

    await vi.waitFor(() => expect(lastState().output).toBe("Y"));
    expect(hooks.onStatus).not.toHaveBeenCalled();
    expect(lastState().status).toBe("");
  });

  // The same failure with no later choice behind it is the operator's current one, and
  // it is said.
  it("still says a failed open that is the latest choice, after an earlier one was replaced", async () => {
    mocks.midiListInputs.mockResolvedValue(["A", "B"]);
    const { hooks } = install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["A", "B"]));

    let land!: () => void;
    const stalled = new Promise<void>((r) => (land = r));
    mocks.midiOpenInput.mockImplementation(async (port: string, onMessage: (bytes: number[]) => void) => {
      mocks.inputReceiver = onMessage;
      if (port === "A") await stalled;
      else throw new Error("midi-open-failed: busy");
      return mocks.closeInput;
    });

    dispatch({ type: "port", dir: "in", name: "A" });
    await vi.waitFor(() => expect(mocks.midiOpenInput).toHaveBeenCalledWith("A", expect.any(Function)));
    dispatch({ type: "port", dir: "in", name: "B" });
    land();

    await vi.waitFor(() => expect(mocks.midiOpenInput).toHaveBeenCalledWith("B", expect.any(Function)));
    await vi.waitFor(() => expect(hooks.onStatus).toHaveBeenCalledOnce());
    expect(lastState().status.startsWith(t().midi.inputError(""))).toBe(true);
    expect(lastState().input).toBeNull();
  });

  // The relay's own header says it can deliver a previous session's messages, and
  // `parseRelay` checks the envelope rather than the field vocabulary. The engine reads
  // any non-"pickup" mode as absolute, so an unknown value looked fine for the session
  // and then `sanitizeMappings` dropped the WHOLE binding at the next boot, silently.
  it("refuses a mode or button value this build does not have", async () => {
    seedMappings();
    const { control } = install();
    await attached();
    dispatch({ type: "ready" });

    dispatch({ type: "mode", control: "ch1/level", mode: "relative" } as unknown as MidiUiIntent);
    expect(JSON.parse(localStorage.getItem("urx-midi")!).models.URX44V[0].mode).toBe("absolute");
    dispatch({ type: "button", control: "ch1/level", button: "latch" } as unknown as MidiUiIntent);
    expect(JSON.parse(localStorage.getItem("urx-midi")!).models.URX44V[0].button).toBeUndefined();
    expect(control.isMapped("ch1/level")).toBe(true);
  });

  // Pickup state is owned by the address head, and only the head ever creates it — so a
  // member set to Pickup behind an Absolute head reads `engaged = false` for ever and
  // never moves, with nothing on screen to say why. The mode is a property of the
  // physical control, so setting it sets it for everything on that address.
  it("gives every binding on one address the same take-in mode", async () => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: {
          URX44V: [
            { control: "ch1/level", addr: { type: "cc", channel: 0, controller: 7 }, mode: "absolute" },
            { control: "ch2/level", addr: { type: "cc", channel: 0, controller: 7 }, mode: "absolute" },
            { control: "ch3/level", addr: { type: "cc", channel: 0, controller: 9 }, mode: "absolute" },
          ],
        },
      }),
    );
    install();
    await attached();
    dispatch({ type: "ready" });

    dispatch({ type: "mode", control: "ch2/level", mode: "pickup" });
    const stored = JSON.parse(localStorage.getItem("urx-midi")!).models.URX44V as Array<{
      control: string;
      mode: string;
    }>;
    expect(stored.find((m) => m.control === "ch1/level")!.mode).toBe("pickup");
    expect(stored.find((m) => m.control === "ch2/level")!.mode).toBe("pickup");
    // …and only that address: a binding on another controller is untouched.
    expect(stored.find((m) => m.control === "ch3/level")!.mode).toBe("absolute");
  });

  // Learn is the other writer of the list, and the mode is the address's there too: a control
  // learned onto a Pickup gang takes Pickup, or it jumps to the physical position while every
  // other member waits for the crossing.
  const learnOnto = async (control: MidiControl, id: string, controller: number): Promise<void> => {
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());
    dispatch({ type: "learn", on: true });
    control.arm(id);
    mocks.inputReceiver!([0xb0, controller, 10]);
    mocks.inputReceiver!([0xb0, controller, 11]); // the same CC twice binds a 7-bit CC
  };
  const storedModes = (): Record<string, string> =>
    Object.fromEntries(
      (JSON.parse(localStorage.getItem("urx-midi")!).models.URX44V as Array<{ control: string; mode: string }>).map(
        (m) => [m.control, m.mode],
      ),
    );

  it("gives a control learned onto a gang the take-in mode of that address", async () => {
    const cc7 = { type: "cc", channel: 0, controller: 7 };
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: {
          URX44V: [
            { control: "ch1/level", addr: cc7, mode: "pickup" },
            { control: "ch2/level", addr: cc7, mode: "pickup" },
          ],
        },
      }),
    );
    const { control } = install();
    await attached();
    dispatch({ type: "ready" });
    await learnOnto(control, "ch3/level", 7);
    expect(storedModes()).toEqual({ "ch1/level": "pickup", "ch2/level": "pickup", "ch3/level": "pickup" });
    // A new address has no mode of its own to give, and starts at Absolute.
    await learnOnto(control, "ch4/level", 9);
    expect(storedModes()["ch4/level"]).toBe("absolute");
  });

  // A gang holds one kind of control: a switch at its head never runs the pickup engagement,
  // so a continuous member behind it in Pickup would never move. Refused in either order,
  // and said, since the control simply stays unassigned otherwise.
  it.each([
    ["a continuous control onto a switch", "ch1/mute", "ch2/level", "CH 2 · Level"],
    ["a switch onto a continuous control", "ch1/level", "ch2/mute", "CH 2 · MUTE"],
  ])("refuses learning %s, and says so", async (_label, first, second, secondLabel) => {
    const { control, hooks } = install();
    await attached();
    dispatch({ type: "ready" });
    await learnOnto(control, first, 20);
    expect(control.isMapped(first)).toBe(true);
    await learnOnto(control, second, 20);
    expect(control.isMapped(second)).toBe(false);
    expect(control.armedId()).toBeNull();
    expect(Object.keys(storedModes())).toEqual([first]);
    expect(vi.mocked(hooks.onStatus).mock.calls.at(-1)?.[0]).toBe(
      t().midi.learnKindMismatch(secondLabel, "CH 1 CC 20"),
    );
  });

  // A sentence that names a control by its caption is marked as such on both status lines, so
  // a caption symbol in it is announced by its word; one that names no control is not marked.
  it("marks the status lines that name a control by its caption", async () => {
    const { control, hooks } = install();
    await attached();
    dispatch({ type: "ready" });
    const last = (): unknown[] => vi.mocked(hooks.onStatus).mock.calls.at(-1) ?? [];
    await learnOnto(control, "ch1/phase", 21);
    expect(control.isMapped("ch1/phase")).toBe(true);
    expect(last()).toEqual([t().midi.bound("CH 1 · Ф", "CH 1 CC 21"), true]);
    expect(lastState().statusCaptioned).toBe(true);
    control.arm("ch1/level");
    expect(last()).toEqual([t().midi.hintArmed("CH 1 · Level"), true]);
    dispatch({ type: "learn", on: false });
    expect(last()).toEqual([t().midi.learnOff]);
  });

  // A member the current plan cannot resolve has no kind to compare, so the learn is refused
  // rather than guessed at.
  it("refuses learning onto an address whose binding the plan does not carry", async () => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: {
          URX44V: [{ control: "gone/level", addr: { type: "cc", channel: 0, controller: 20 }, mode: "absolute" }],
        },
      }),
    );
    const { control, hooks } = install();
    await attached();
    dispatch({ type: "ready" });
    await learnOnto(control, "ch2/level", 20);
    expect(control.isMapped("ch2/level")).toBe(false);
    expect(Object.keys(storedModes())).toEqual(["gone/level"]);
    expect(vi.mocked(hooks.onStatus).mock.calls.at(-1)?.[0]).toBe(
      t().midi.learnUnresolved("CH 2 · Level", "CH 1 CC 20"),
    );
  });

  // The armed control itself can stop resolving between the arming and the move — an edit
  // takes away the insert effect its switch belongs to. Bound, it would edit nothing, so it
  // is refused on an address nothing drives as well, for the same reason.
  it("refuses learning an armed control the plan has stopped carrying onto a new address", async () => {
    const { control, hooks, plan } = install();
    await attached();
    dispatch({ type: "ready" });
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: INSERT_FX_OPTIONS[1].value };
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());
    dispatch({ type: "learn", on: true });
    control.arm("ch1/insertFxOn");
    expect(control.armedId()).toBe("ch1/insertFxOn");

    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: INSERT_FX_OPTIONS[0].value };
    mocks.inputReceiver!([0xb0, 30, 10]);
    mocks.inputReceiver!([0xb0, 30, 11]);
    expect(control.isMapped("ch1/insertFxOn")).toBe(false);
    expect(control.armedId()).toBeNull();
    expect(JSON.parse(localStorage.getItem("urx-midi")!).models?.URX44V ?? []).toEqual([]);
    expect(vi.mocked(hooks.onStatus).mock.calls.at(-1)?.[0]).toBe(
      t().midi.learnUnresolved("CH 1 · INS FX", "CH 1 CC 30"),
    );

    // …while the same learn with the effect still held binds, which is what makes the refusal
    // above about the plan rather than about the address.
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: INSERT_FX_OPTIONS[1].value };
    control.arm("ch1/insertFxOn");
    mocks.inputReceiver!([0xb0, 30, 10]);
    mocks.inputReceiver!([0xb0, 30, 11]);
    expect(control.isMapped("ch1/insertFxOn")).toBe(true);
  });

  // A gang that mixes the two kinds was savable before the refusal above existed. On load it is
  // put back to Absolute — the one mode a continuous member can work in there — and said.
  it("sets a saved gang mixing a switch and a continuous control to Absolute, and says so", async () => {
    const cc7 = { type: "cc", channel: 0, controller: 7 };
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: {
          URX44V: [
            { control: "ch1/mute", addr: cc7, mode: "pickup" },
            { control: "ch2/level", addr: cc7, mode: "pickup" },
            { control: "ch3/level", addr: { type: "cc", channel: 0, controller: 9 }, mode: "pickup" },
          ],
        },
      }),
    );
    const { hooks } = install();
    expect(hooks.onStatus).toHaveBeenCalledWith(t().midi.mixedGangAbsolute("CH 1 CC 7"));
    expect(storedModes()).toEqual({ "ch1/mute": "absolute", "ch2/level": "absolute", "ch3/level": "pickup" });
    await attached();
    dispatch({ type: "ready" });
    // The window offers no take-in mode on that gang's continuous row, while the switch keeps
    // its button behaviour and a continuous control on an address of its own keeps its mode.
    const option = (control: string) => lastState().rows.find((r) => r.control === control)?.option;
    expect(option("ch2/level")).toBeUndefined();
    expect(option("ch1/mute")).toBe("button");
    expect(option("ch3/level")).toBe("mode");
    // A Pickup that reaches this side for that row all the same — from a window not yet
    // repainted — changes nothing and says nothing; the window is repainted instead.
    vi.mocked(hooks.onStatus).mockClear();
    mocks.midiUiToWindow.mockClear();
    dispatch({ type: "mode", control: "ch2/level", mode: "pickup" });
    expect(storedModes()["ch2/level"]).toBe("absolute");
    expect(hooks.onStatus).not.toHaveBeenCalled();
    expect(option("ch2/level")).toBeUndefined();
    // …while the same intent on the lone continuous control is taken, which is what makes the
    // refusal above about the gang rather than about the intent.
    dispatch({ type: "mode", control: "ch3/level", mode: "absolute" });
    expect(storedModes()["ch3/level"]).toBe("absolute");
  });

  // A load judges a gang against the plan as it is then, and an insert effect's switch
  // resolves only while its node holds one: with CH 1 holding none, this gang is one
  // continuous control and keeps its Pickup. Selecting an effect later completes the gang,
  // and it is judged then, the way the load judges it.
  const switchGang = (mode: "absolute" | "pickup") => {
    const cc7 = { type: "cc", channel: 0, controller: 7 };
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: {
          URX44V: [
            { control: "ch1/insertFxOn", addr: cc7, mode },
            { control: "ch3/level", addr: cc7, mode },
          ],
        },
      }),
    );
  };
  const option = (control: string) => lastState().rows.find((r) => r.control === control)?.option;
  // Past the port refresh the window's "ready" starts, whose push lands after an await and
  // would otherwise carry the plan change itself.
  const openedWindow = async (): Promise<void> => {
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().outputs).toEqual(["Controller Out"]));
  };

  it("sets a gang a plan change makes mixed to Absolute, says so, and stops offering Pickup", async () => {
    switchGang("pickup");
    const { control, hooks, plan } = install();
    await openedWindow();
    expect(storedModes()).toEqual({ "ch1/insertFxOn": "pickup", "ch3/level": "pickup" });
    expect(option("ch3/level")).toBe("mode");

    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: INSERT_FX_OPTIONS[1].value };
    control.scheduleFeedback();
    await vi.waitFor(() => expect(storedModes()).toEqual({ "ch1/insertFxOn": "absolute", "ch3/level": "absolute" }));
    expect(hooks.onStatus).toHaveBeenCalledWith(t().midi.mixedGangAbsolute("CH 1 CC 7"));
    expect(option("ch3/level")).toBeUndefined();
    // …and the fader behind the switch now follows the physical control, where in Pickup it
    // would wait for an engagement only a continuous head creates.
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());
    mocks.inputReceiver!([0xb0, 7, 100]);
    const moved = vi.mocked(hooks.onApplied).mock.calls.map(([c]) => c.id);
    expect(moved).toContain("ch3/level");
  });

  // Already Absolute, the gang has nothing to set — but the window still has to stop offering
  // the take-in mode on the row the plan change put behind a switch.
  it("repaints the window when a plan change makes an Absolute gang mixed, saying nothing", async () => {
    switchGang("absolute");
    const { control, hooks, plan } = install();
    await openedWindow();
    expect(option("ch3/level")).toBe("mode");

    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: INSERT_FX_OPTIONS[1].value };
    control.scheduleFeedback();
    await vi.waitFor(() => expect(option("ch3/level")).toBeUndefined());
    expect(hooks.onStatus).not.toHaveBeenCalledWith(t().midi.mixedGangAbsolute("CH 1 CC 7"));
  });

  // Judged once a run of edits settles rather than on each one: an incoming sweep reaches the
  // change funnel once per message, and each judgement resolves every binding.
  it("judges the gangs once for a run of plan edits", async () => {
    switchGang("pickup");
    const { control, plan } = install();
    await openedWindow();
    const judged = vi.spyOn(control as unknown as { judgeGangs: () => void }, "judgeGangs");
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: INSERT_FX_OPTIONS[1].value };
    for (let i = 0; i < 20; i++) control.scheduleFeedback();
    await vi.waitFor(() => expect(storedModes()["ch3/level"]).toBe("absolute"));
    // The coercion's own save schedules one more judgement, which finds nothing to do.
    await new Promise((r) => setTimeout(r, 300));
    expect(judged.mock.calls.length).toBeLessThanOrEqual(2);
  });

  // Read before the control's own binding is dropped: re-learning the one control an address
  // carries keeps the mode that address was given.
  it("keeps the take-in mode when the only control on an address is learned onto it again", async () => {
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({
        models: { URX44V: [{ control: "ch1/level", addr: { type: "cc", channel: 0, controller: 7 }, mode: "pickup" }] },
      }),
    );
    const { control } = install();
    await attached();
    dispatch({ type: "ready" });
    await learnOnto(control, "ch1/level", 7);
    expect(storedModes()).toEqual({ "ch1/level": "pickup" });
  });

  // The store is an object the app writes named fields onto. An array stored there (by
  // anything but this app) would take them as named properties, which JSON drops, so every
  // later learn and port pick would read back as nothing at the next launch. It reads as an
  // empty store instead, and the next write replaces it.
  it("reads a stored array as an empty store, so a learned binding and the ports persist", async () => {
    localStorage.setItem("urx-midi", "[]");
    const { control } = install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().inputs).toEqual(["Controller In"]));
    await learnOnto(control, "ch1/level", 7);
    expect(control.isMapped("ch1/level")).toBe(true);
    dispatch({ type: "port", dir: "out", name: "Controller Out" });
    await vi.waitFor(() => expect(lastState().output).toBe("Controller Out"));

    const stored = JSON.parse(localStorage.getItem("urx-midi")!);
    expect(Array.isArray(stored)).toBe(false);
    expect(stored.models.URX44V).toEqual([expect.objectContaining({ control: "ch1/level" })]);
    expect(stored).toMatchObject({ input: "Controller In", output: "Controller Out" });
  });
});

// On a reflecting transport our own feedback comes straight back, and the learn branch
// in `onMessage` runs BEFORE the receive-side echo guard — so the engine took that echo
// as the operator's gesture and bound the armed control to whatever address the
// feedback used. A plan edit from anywhere is enough to start it (device follow, undo,
// a graph-inspector edit), and on a note the bind is instant with no quiet gap.
describe("MidiControl learn and feedback", () => {
  it("sends no feedback while a learn is armed, and resyncs when it ends", async () => {
    seedMappings();
    const { control, plan } = install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().outputs).toEqual(["Controller Out"]));
    dispatch({ type: "port", dir: "out", name: "Controller Out" });
    await vi.waitFor(() => expect(lastState().output).toBe("Controller Out"));
    // Before the clear: the output side stays shut until a readback settles, and this
    // case is about the learn suspension — with it left shut, the silence below would
    // be the other rule's and the arming could stop working unnoticed.
    control.liveReadSettled();
    mocks.midiSend.mockClear();

    // A plan edit from anywhere — this stands for a device-follow apply, an undo, or a
    // graph-inspector drag. Without one the pass has nothing to send and the case would
    // pass whether or not the suspension exists.
    const send = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in")!;
    send.params = { ...send.params, level: -12 };

    dispatch({ type: "learn", on: true });
    control.arm("ch2/level");
    control.scheduleFeedback();
    await new Promise((r) => setTimeout(r, 300));
    expect(mocks.midiSend).not.toHaveBeenCalled();

    // Ending the arming brings the controller back into agreement, which is what makes
    // the suspension free: nothing is lost, only deferred.
    dispatch({ type: "learn", on: false });
    await vi.waitFor(() => expect(mocks.midiSend).toHaveBeenCalled());
  });
});

describe("MidiControl against a control the plan has stopped carrying", () => {
  // A bound control closes over the insert-FX family, the processor and the send it was
  // built for, and a plan is edited IN PLACE. So a resolve that answered once must not keep
  // answering after the node has stopped holding that effect: the write would land on a
  // slot nothing sends and reappear the moment the operator selected it again, and feedback
  // would keep reporting the same stale value to the controller.
  const INSFX = {
    control: "ch1/insfx@insfx.guitar-clean.7",
    addr: { type: "cc", channel: 0, controller: 21 },
    mode: "absolute",
  } as const;

  it("stops applying and stops reporting once the node holds another effect, and resumes", async () => {
    localStorage.setItem("urx-midi", JSON.stringify({ models: { URX44V: [INSFX] } }));
    const { control, plan } = install();
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().outputs).toEqual(["Controller Out"]));
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    dispatch({ type: "port", dir: "out", name: "Controller Out" });
    await vi.waitFor(() => expect(lastState().output).toBe("Controller Out"));
    control.liveReadSettled();
    const send = (v: number): void => {
      if (!mocks.inputReceiver) throw new Error("no MIDI input");
      mocks.inputReceiver([0xb0, 21, v]);
    };
    const slot = (): number | undefined => plan.nodeParams.ch1?.insertFxParams?.["guitar-clean:7"];

    // The node holds the amp: the mapping applies, and that is what warms the resolve.
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: 256 };
    send(100);
    await vi.waitFor(() => expect(slot()).toBeDefined());
    const applied = slot();

    // The same plan OBJECT, now holding a different effect. Nothing announces this to the
    // MIDI surface — it is an ordinary in-place edit.
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: 512 };
    mocks.midiSend.mockClear();
    send(20);
    await new Promise((r) => setTimeout(r, 150));
    expect(slot(), "the amp's slot is not written while the node holds Pitch Fix").toBe(applied);
    control.scheduleFeedback();
    await new Promise((r) => setTimeout(r, 300));
    expect(mocks.midiSend, "and nothing is reported for it either").not.toHaveBeenCalled();

    // …and the mapping is not lost: selecting the amp again brings it back, which is what
    // separates this from a control that stopped working.
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: 256 };
    send(20);
    await vi.waitFor(() => expect(slot()).not.toBe(applied));
  });
});

describe("MidiControl on a stereo channel's displayed side", () => {
  afterEach(() => resetDisplayedSides());

  // One id, the side the channel shows: a side switch is not a plan edit, so the feedback pass
  // the app schedules for it is what brings the controller to the other jack's value.
  it("reports the shown jack's gain, and the other jack's once that side is shown", async () => {
    const GAIN = { control: "ch_5_6/gain", addr: { type: "cc", channel: 0, controller: 30 }, mode: "absolute" };
    localStorage.setItem("urx-midi", JSON.stringify({ models: { URX44V: [GAIN] } }));
    const { control, plan } = install();
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch_5_6:in", "source");
    plan.nodeParams["in.micline_1_2"] = { ...plan.nodeParams["in.micline_1_2"], gainL: -8, gainR: 70 };
    await attached();
    dispatch({ type: "ready" });
    await vi.waitFor(() => expect(lastState().outputs).toEqual(["Controller Out"]));
    dispatch({ type: "port", dir: "out", name: "Controller Out" });
    await vi.waitFor(() => expect(lastState().output).toBe("Controller Out"));
    control.liveReadSettled();
    const sent = (): number[][] => (mocks.midiSend.mock.calls as unknown as number[][][]).map(([bytes]) => bytes);
    control.scheduleFeedback();
    await vi.waitFor(() => expect(sent()).toContainEqual([0xb0, 30, 0]));
    mocks.midiSend.mockClear();
    setDisplayedSide("ch_5_6", "R");
    control.scheduleFeedback();
    await vi.waitFor(() => expect(sent()).toContainEqual([0xb0, 30, 127]));
  });

  // On a URX22 only the second jack carries Hi-Z, so a stereo channel on MIC/LINE 1/2 has the
  // switch on one side and not the other.
  it("says a Hi-Z assignment is inactive while the shown jack has none", async () => {
    const HIZ = { control: "ch_3_4/hiZ", addr: { type: "cc", channel: 0, controller: 31 }, mode: "absolute" };
    localStorage.setItem("urx-midi", JSON.stringify({ models: { URX22: [HIZ] } }));
    const { control, plan } = install("URX22");
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch_3_4:in", "source");
    await attached();
    dispatch({ type: "ready" });
    const inactive = (): string | undefined => lastState().rows.find((r) => r.control === HIZ.control)?.inactive;
    await vi.waitFor(() => expect(inactive()).toBe(t().midi.inactiveNoSwitch("CH 3/4", t().inspector.hiZ)));
    setDisplayedSide("ch_3_4", "R");
    control.scheduleFeedback();
    await vi.waitFor(() => expect(inactive()).toBeUndefined());
  });
});

describe("MidiControl under HI-Z", () => {
  const listen = async (control: string): Promise<ReturnType<typeof install>> => {
    const addr = { type: "cc", channel: 0, controller: 9 };
    localStorage.setItem(
      "urx-midi",
      JSON.stringify({ models: { URX44V: [{ control, addr, mode: "absolute", button: "state" }] } }),
    );
    const rig = install();
    await attached();
    dispatch({ type: "ready" });
    dispatch({ type: "port", dir: "in", name: "Controller In" });
    await vi.waitFor(() => expect(mocks.inputReceiver).toBeDefined());
    return rig;
  };

  // CH 3 reads jack 3, which carries HI-Z.
  const JACK3 = "in.micline_3_4";

  it("says why a +48V write under HI-Z is refused, and edits nothing", async () => {
    const { hooks, plan } = await listen("ch3/phantom");
    plan.nodeParams[JACK3] = { ...plan.nodeParams[JACK3], hiZL: true, phantomL: false };
    mocks.inputReceiver!([0xb0, 9, 127]);
    expect(hooks.onStatus).toHaveBeenCalledWith(t().inspector.phantomLockedByHiZ);
    expect(hooks.onApplied).not.toHaveBeenCalled();
    expect(plan.nodeParams[JACK3]?.phantomL).toBe(false);
  });

  it("asserts A.Gain among the keys of a HI-Z write that lowered it", async () => {
    const { hooks, plan } = await listen("ch3/hiZ");
    plan.nodeParams[JACK3] = { ...plan.nodeParams[JACK3], hiZL: false, phantomL: false, gainL: 60 };
    mocks.inputReceiver!([0xb0, 9, 127]);
    expect(plan.nodeParams[JACK3]).toMatchObject({ hiZL: true, gainL: 40 });
    expect(hooks.onApplied).toHaveBeenCalledWith(expect.anything(), false, [
      nodeParamContestPath(JACK3, "hiZL"),
      nodeParamContestPath(JACK3, "gainL"),
    ]);
  });

  it("leaves A.Gain out of the keys of a HI-Z write that found it at +40 dB", async () => {
    const { hooks, plan } = await listen("ch3/hiZ");
    plan.nodeParams[JACK3] = { ...plan.nodeParams[JACK3], hiZL: false, phantomL: false, gainL: 40 };
    mocks.inputReceiver!([0xb0, 9, 127]);
    expect(plan.nodeParams[JACK3]).toMatchObject({ hiZL: true, gainL: 40 });
    expect(hooks.onApplied).toHaveBeenCalledWith(expect.anything(), false, [nodeParamContestPath(JACK3, "hiZL")]);
  });
});

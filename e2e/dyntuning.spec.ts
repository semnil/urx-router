import { test, expect, colorToken, textContrast, type Page } from "./fixtures";
import { drag, port, selectWire, wire } from "./graph-helpers";
import { panelHeight, pickBand, pickPlot, screenBox, steadySliderTracks } from "./dyn-helpers";
import { chooseOption } from "./choose-option";
import { insertFxSection, openInsertFxSection } from "./insert-fx-section";
import { answerTimingOf, installAnswerQueue, installPackageCalls } from "./tauri-stub";
import {
  EFFECT_FACTORY_RAW_AT,
  FACTORY_RAW_BY_PARAM,
  PROCESSING_FACTORY_TEXT,
} from "../src/core/control/processing-factory.test-util";

// Channel tuning screens (GATE / COMP / EQ). The meter half needs a live session,
// which is desktop-only, so this spec stubs the Tauri IPC bridge before boot — and
// unlike the other specs it keeps the meter channel, so it can push readings in and
// assert what the screen makes of them. That is the only way to cover the parts the
// measurements decided: GR's two idle values, and "no frame yet" printing "—"
// rather than a number. Each command is recorded when it is sent and answered on a
// later task, through the queue the shared stubs settle through, as the shell's IPC answers.
//
// Both processors run on one host, so the two halves below share every helper.

declare global {
  interface Window {
    __dynTest: {
      meterChannel: { onmessage: (batch: Array<{ meter_id: number; x: number; value: number }>) => void } | null;
      paramChannel: {
        onmessage: (batch: Array<{ param_id: number; x: number; y: number; value: number }>) => void;
      } | null;
      meterAddrs: Array<[number, number]>;
      /** The link watch's channel, so a case can report the link lost the way the shell does. */
      linkChannel: { onmessage: (event: { reason: string }) => void } | null;
      mem: Record<string, number>;
      /** Reads the app has issued. The only evidence a test has that a background
       *  reconcile ran at all — it is hundreds of reads and nothing else it does is
       *  observable from here. */
      gets: number;
      subscribes: number;
      unsubscribes: number;
      sets: Array<{ id: number; value: number }>;
      /** Stop the clock the page's animation frames are handed, at the current instant. The
       *  tuning screen times its paints and its peak hold by those frames, so from here a
       *  case moves that clock itself (`advanceClock`) and a wall-clock wait spends none of
       *  it. Frames still run; each is handed the frozen instant. */
      freezeClock: () => void;
      /** Move a frozen clock forward by `ms`; the next frame is handed the new instant. */
      advanceClock: (ms: number) => void;
      /** Run `n` frames on a frozen clock, moving it 40 ms before each — past the screen's
       *  own frame gate, so each of them paints. */
      paintFrames: (n: number) => Promise<void>;
    };
  }
}

const node = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"]`);
const section = (page: Page, title: RegExp) =>
  page.locator("#inspector .insp-section", { has: page.locator("summary", { hasText: title }) });

const readout = (page: Page, label: string) => screenBox(page).locator(".gt-ro", { hasText: label });
const paramRow = (page: Page, label: string) => screenBox(page).locator(".prefs-row", { hasText: label });
/** Push a device-side parameter change, the way turning a knob on the unit does. */
const pushParam = (page: Page, paramId: number, x: number, y: number, value: number) =>
  page.evaluate(
    ([id, xx, yy, v]) => window.__dynTest.paramChannel?.onmessage([{ param_id: id, x: xx, y: yy, value: v }]),
    [paramId, x, y, value],
  );

/** Deliver one batch of meter readings through the captured channel. */
const pushMeters = (page: Page, ...frames: Array<[number, number, number]>) =>
  page.evaluate(
    (list) => window.__dynTest.meterChannel?.onmessage(list.map(([meter_id, x, value]) => ({ meter_id, x, value }))),
    frames,
  );

/** The three taps this screen streams, in the RACK's order — which is not signal order:
 *  the reduction is merged into the output column, so it is registered after it. */
const GATE_TAPS = [
  [106, 0],
  [108, 0],
  [107, 0],
];
const expectGateTaps = (page: Page) =>
  expect.poll(() => page.evaluate(() => window.__dynTest.meterAddrs)).toEqual(GATE_TAPS);

/** Open a screen from the CONSOLE strip (the entry that leaves the console visible).
 *  A mono strip carries one opener per processor, in chip order: GATE then COMP. */
const openFromConsole = async (page: Page, which = 0) => {
  await page.click("#btn-view-console");
  await page.locator(".con-strip").nth(0).locator(".con-chip-open").nth(which).click();
  await expect(screenBox(page)).toBeVisible();
};

/** Open a screen from the inspector's matching section (the GRAPH-side entry).
 *  The disclosure starts folded (both processors ship off) but its state persists
 *  per section kind, so this unfolds only when it is actually closed — a second
 *  call in the same session would otherwise fold it again and hide the launcher. */
const SECTION_OF = { gate: /^GATE$/, comp: /^COMP$/, eq: /^EQ$/, ducker: /^Ducker$/ };
/** The 1-knob section of whichever screen is open, by its heading. COMP's moved out of
 *  Parameters into one of these, so its switch is called ON the way the EQ's is and a row
 *  label no longer names it on its own. */
const oneKnobSection = (page: Page) =>
  screenBox(page)
    .locator(".prefs-section")
    .filter({ has: page.locator("h3", { hasText: "1-knob" }) });

/** …and the switch itself, by its own label rather than by position: Auto Makeup rides
 *  above it in that section and is an ON/OFF pair too, so the section's buttons are not
 *  one control. */
const oneKnobSwitch = (page: Page) =>
  oneKnobSection(page)
    .locator(".prefs-row")
    .filter({ has: page.locator(".lbl", { hasText: /^ON$/ }) });

const openFromInspector = async (page: Page, id: string, kind: keyof typeof SECTION_OF = "gate") => {
  await node(page, id).click();
  const sec = section(page, SECTION_OF[kind]);
  if (!(await sec.evaluate((el) => (el as HTMLDetailsElement).open))) await sec.locator("summary").click();
  await sec.locator(`#btn-${kind}-screen`).click();
  await expect(screenBox(page)).toBeVisible();
};

/** What the stub answers at an address nothing wrote where the control package refuses 0, and at
 *  a string nothing wrote: the factory raws, and the SSMCS preset's factory text. */
const FACTORY = {
  factory: FACTORY_RAW_BY_PARAM,
  factoryAt: EFFECT_FACTORY_RAW_AT,
  factoryText: PROCESSING_FACTORY_TEXT,
};
type Factory = {
  factory: Record<number, number>;
  factoryAt: Record<string, number>;
  factoryText: Record<number, string>;
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(installAnswerQueue);
  await page.addInitScript(installPackageCalls);
  await page.addInitScript(({ factory, factoryAt, factoryText }: Factory) => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
    localStorage.setItem("urx-model", "URX44V");
    localStorage.setItem("urx-disclaimer-accepted", "1"); // skip the consent gate
    // The page fetches the connection's notifications (`vd_notifications`), and the shell answers
    // with every run routed since the last fetch, or waits for one (vd.rs `Outbox`). A case's
    // delivery is routed to the subscription's handler as the shell routes one, and the page's
    // fetch takes it.
    const outbox = {
      open: false,
      runs: [] as unknown[],
      waiter: null as ((runs: unknown[] | null) => void) | null,
      answer(): void {
        const waiter = this.waiter;
        if (waiter === null || (this.open && this.runs.length === 0)) return;
        this.waiter = null;
        const runs = this.runs;
        this.runs = [];
        waiter(this.open ? runs : null);
      },
    };
    const routing = (kind: string, handler: unknown) => ({
      onmessage: (updates: unknown[]) => {
        if (!outbox.open) return;
        outbox.runs.push({ kind, handler, updates });
        outbox.answer();
      },
    });
    const state: Window["__dynTest"] = {
      meterChannel: null,
      paramChannel: null,
      meterAddrs: [],
      linkChannel: null,
      // `vd_get` answers 0 for an address nobody seeded — the factory raw where the control package
      // refuses 0 there (`FACTORY`) — and 0 is a real value for an
      // enum: CH 1's Rec Point (137:0:0) would read as PRE GATE, which the readback
      // then puts in the plan. The DUCKER key lane reads the tap that names, so a case
      // about its address would be measuring the stub. Seed the factory value (4 =
      // PRE FADER) and let a case that cares about another stage set it for itself.
      // STREAMING's source (705 / 706) likewise: 0 is a channel's slot, which its list does
      // not offer, so it starts on the factory STEREO as tagged port refs. And the stereo
      // channels' Rec Point (264): a stereo channel has only PRE EQ and PRE FADER, and the
      // control package reads 0 there as an invalid response, so they start on PRE FADER.
      mem: {
        "137:0:0": 4,
        "264:0:0": 4,
        "264:0:1": 4,
        "264:0:2": 4,
        "264:0:3": 4,
        "705:0:0": 0x80000100,
        "706:0:0": 0x80000101,
      },
      gets: 0,
      subscribes: 0,
      unsubscribes: 0,
      sets: [],
      freezeClock: () => {
        frozenAt = performance.now();
      },
      advanceClock: (ms) => {
        if (frozenAt !== null) frozenAt += ms;
      },
      paintFrames: async (n) => {
        for (let i = 0; i < n; i++) {
          if (frozenAt !== null) frozenAt += 40;
          await new Promise<void>((resolve) => realFrame(() => resolve()));
        }
      },
    };
    let frozenAt: number | null = null;
    const realFrame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => realFrame((now) => cb(frozenAt ?? now));
    window.__dynTest = state;
    class Channel {
      onmessage: (data: unknown) => void = () => {};
    }
    const internals = {
      Channel,
      invoke: (cmd: string, args: Record<string, unknown>): Promise<unknown> => {
        // The control package's calls, answered as every stub answers them (`installPackageCalls`).
        if (cmd.startsWith("vd_package_")) return window.__urxPackageCall(cmd, args);
        switch (cmd) {
          case "self_test_requested":
          case "prepare_modified_requested":
          case "reset_storage_requested":
            return Promise.resolve(false);
          case "plugin:updater|check":
            return Promise.resolve(null);
          case "vd_connect":
            outbox.open = true;
            outbox.runs = [];
            return Promise.resolve({ model: "URX44V", label: "Stub URX", firmware: "", epoch: 1 });
          case "vd_disconnect":
            outbox.open = false;
            outbox.runs = [];
            outbox.answer();
            return Promise.resolve();
          case "vd_notifications":
            if (!outbox.open) return Promise.resolve(null);
            // One fetch outstanding at a time, as the page keeps it; a second one is the page's defect.
            if (outbox.waiter !== null)
              return Promise.reject(new Error("stub: a notification fetch is already outstanding"));
            return new Promise((resolve) => {
              outbox.waiter = resolve;
              outbox.answer();
              // As the shell does, an empty answer when nothing came within a second.
              setTimeout(() => {
                if (outbox.waiter !== resolve) return;
                outbox.waiter = null;
                resolve([]);
              }, 1_000);
            });
          case "vd_get":
            // Answer reads with what was written: a blanket 0 would let a scoped
            // readback undo the state the test just set (1-knob back off, and its
            // level row out from under the pointer).
            state.gets++;
            return Promise.resolve(
              state.mem[`${args.paramId}:${args.x}:${args.y}`] ??
                factoryAt[`${args.paramId}:${args.x}:${args.y}`] ??
                factory[Number(args.paramId)] ??
                0,
            );
          case "vd_get_str":
            return Promise.resolve(factoryText[Number(args?.paramId)] ?? "");
          case "vd_set":
            state.mem[`${args.paramId}:${args.x}:${args.y}`] = args.value as number;
            state.sets.push({ id: args.paramId as number, value: args.value as number });
            return Promise.resolve();
          case "vd_set_str":
            return Promise.resolve();
          // Live sync needs exactly these two beyond the reads.
          case "vd_params_subscribe":
            state.paramChannel = routing("params", args.handler);
            return Promise.resolve();
          case "vd_params_unsubscribe":
            return Promise.resolve();
          case "vd_watch_link":
            state.linkChannel = args.channel as Window["__dynTest"]["linkChannel"];
            return Promise.resolve();
          case "vd_meters_subscribe":
            state.subscribes++;
            state.meterAddrs = args.addrs as Array<[number, number]>;
            state.meterChannel = routing("meters", args.handler);
            return Promise.resolve();
          case "vd_meters_unsubscribe":
            state.unsubscribes++;
            return Promise.resolve();
          case "plugin:dialog|message":
            return Promise.resolve("Ok");
          default:
            return Promise.reject(new Error(`stub: unhandled command ${cmd}`));
        }
      },
    };
    // The switch above records and answers a command when it is sent; the answer itself
    // settles through the queue.
    const answer = internals.invoke;
    internals.invoke = (cmd, args) => window.__urxAnswerLater(cmd, answer(cmd, args));
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = internals;
  }, FACTORY);
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
});

test("this spec's stub answers each command on a later task, in the order asked", async ({ page }) => {
  const cmds = ["self_test_requested", "stub_unknown_command", "vd_get_str"];
  expect(await answerTimingOf(page, cmds)).toEqual({ inSendingTask: [], order: cmds });
});

test("gate: opens from the inspector for a mono channel, scoped to that channel", async ({ page }) => {
  await openFromInspector(page, "ch1");
  await expect(screenBox(page).locator(".gt-ch")).toHaveText("CH 1");
  // No in-screen channel switch: the scope is fixed by where it was opened from.
  await expect(screenBox(page).locator("select")).toHaveCount(0);
  await screenBox(page).locator(".consent-btn-secondary").click();
  await expect(screenBox(page)).toBeHidden();
});

test("has no launcher on a stereo channel, which has no gate", async ({ page }) => {
  await node(page, "ch_5_6").click();
  await expect(section(page, /^GATE$/)).toHaveCount(0);
  await expect(page.locator("#btn-gate-screen")).toHaveCount(0);
});

// The launcher carried no rule at all for a long time, so its whole face was the
// UA's own button — a different one per engine, reading no theme token. The pin is
// relative rather than absolute: it asks that the launcher wear the SAME face as the
// hide button one section below, which is the other inspector control on that recipe.
// An absolute pin would have to be rewritten every time a token moves, and would not
// have caught the original defect any earlier than this one does.
test("the launcher wears the inspector's own button face, and marks itself as an opener", async ({ page }) => {
  await node(page, "ch1").click();
  const sec = section(page, /^GATE$/);
  if (!(await sec.evaluate((el) => (el as HTMLDetailsElement).open))) await sec.locator("summary").click();

  const read = (sel: string) =>
    page.locator(sel).evaluate((el) => {
      const cs = getComputedStyle(el);
      const after = getComputedStyle(el, "::after");
      return {
        face: {
          fontFamily: cs.fontFamily,
          fontSize: cs.fontSize,
          letterSpacing: cs.letterSpacing,
          backgroundImage: cs.backgroundImage,
          borderTopColor: cs.borderTopColor,
          borderRadius: cs.borderTopLeftRadius,
          boxShadow: cs.boxShadow,
        },
        caret: { width: after.width, border: after.borderRightWidth },
      };
    });
  const launcher = await read("#btn-gate-screen");
  const hide = await read("#inspector button.subtle");
  expect(launcher.face).toEqual(hide.face);

  // What the launcher adds on top of that face: a caret at the trailing edge, built
  // exactly like the section's own disclosure chevron — two borders rather than a
  // glyph, which is also what survives forced colors. Compared against that chevron
  // rather than against literals: the engine reports a used border width, so a 1.5px
  // author value comes back as 1px here and would read as a defect in a pin that
  // spelled the authored number out.
  const chevron = await sec.locator("summary").evaluate((el) => {
    const cs = getComputedStyle(el, "::after");
    return { width: cs.width, border: cs.borderRightWidth };
  });
  expect(launcher.caret).toEqual(chevron);
  expect(hide.caret.width).not.toBe(chevron.width);
});

test("opens from the CONSOLE strip, one opener per processor the strip actually has", async ({ page }) => {
  await page.click("#btn-view-console");
  const strips = page.locator(".con-strip");
  // A mono channel has three (GATE / COMP / EQ); a stereo channel has neither gate
  // nor compressor, so its EQ and the ducker hung under it; a MONITOR bus has no
  // processor at all. The ducker's opener sits on the parent strip because a hung
  // node has no strip of its own — but it opens the DUCKER node's screen.
  //
  // Counted apart from the INS FX disclosure, which wears the same glyph and the same
  // class and is the one in the row that does not open a screen: it opens the type
  // popover, because which effect a strip holds decides what a screen would show.
  const screenOpeners = (strip: ReturnType<typeof page.locator>) => strip.locator(".con-chip-open:not(.con-ifxopen)");
  await expect(screenOpeners(strips.nth(0))).toHaveCount(3);
  await expect(screenOpeners(strips.nth(4))).toHaveCount(2);
  await expect(
    page
      .locator(".con-strip", { has: page.getByText("MONITOR 1", { exact: true }) })
      .locator(".con-chip-open:not(.con-ifxopen)"),
  ).toHaveCount(0);
  // The distinction itself, on a strip that has both kinds: the INS FX one opens a
  // popover and no screen.
  await strips.nth(0).locator(".con-ifxopen").click();
  await expect(page.locator(".con-ifxpop")).toBeVisible();
  await expect(screenBox(page)).toBeHidden();
  await page.keyboard.press("Escape");

  await screenOpeners(strips.nth(0)).first().click();
  await expect(screenBox(page)).toBeVisible();
  await expect(screenBox(page).locator(".gt-ch")).toHaveText("CH 1");
});

test("an opener line ends flush with the two-per-row chips above it", async ({ page }) => {
  await page.click("#btn-view-console");
  const strip = page.locator(".con-strip").nth(0);
  // The opener takes a quarter of the row and the pair's gap comes out of its wider
  // neighbour alone, so a GATE + opener line reaches the same right edge as a MUTE / CUE
  // one. Subtracting the gap from both bases instead leaves the openers short by it.
  const pair = await strip.locator(".con-cue").boundingBox();
  const opener = await strip.locator(".con-chip-open").first().boundingBox();
  expect(Math.abs(pair!.x + pair!.width - (opener!.x + opener!.width))).toBeLessThan(1);
});

test("the opener does not toggle the gate it sits beside", async ({ page }) => {
  await page.click("#btn-view-console");
  const gateChip = page.locator(".con-strip").nth(0).locator(".con-chip", { hasText: "GATE" });
  const before = await gateChip.getAttribute("aria-pressed");
  await page.locator(".con-strip").nth(0).locator(".con-chip-open").first().click();
  await expect(screenBox(page)).toBeVisible();
  await screenBox(page).locator(".consent-btn-secondary").click();
  await expect(gateChip).toHaveAttribute("aria-pressed", before ?? "false");
});

test("shows the plot and the lane rack at once, with nothing to choose between them", async ({ page }) => {
  // They were exclusive modes behind a LADDER / CURVE bar. Both are on screen from the
  // open now, so the screen has no state to be in — which is why the three cases that
  // switched modes, pinned the height across a switch and remembered the pick are one.
  await openFromInspector(page, "ch1");
  await expect(screenBox(page).locator(".gt-splitdisplay")).toBeVisible();
  await expect(screenBox(page).locator(".gt-ladders")).toBeVisible();
  await expect(screenBox(page).locator("#dyn-curve")).toBeVisible();
  // The hint says what the plot shows, and it is there from the open rather than arriving
  // with a mode — which is what used to grow the modal under the pointer.
  await expect(screenBox(page).locator(".gt-note")).not.toBeEmpty();
  // The bar's space is still reserved, so this screen starts at the same height as one
  // that has a bar; nothing in it is reachable.
  await expect(screenBox(page).locator(".gt-modes.inert")).toHaveCount(1);
  await expect(screenBox(page).locator(".gt-modes button:not([disabled])")).toHaveCount(0);
});

test("the threshold cap moves with the value and shares its ruler", async ({ page }) => {
  await openFromInspector(page, "ch1");
  const cap = screenBox(page).locator("#dyn-threshold-cap");
  const slider = paramRow(page, "Threshold").locator("input[type=range]");

  const capPos = () =>
    page.evaluate(() => document.getElementById("dyn-threshold-cap")?.style.getPropertyValue("--pos"));

  // -50 dB on a -72..0 ruler sits 22/72 up from the floor, i.e. 69.44% down.
  // The ruler is linear in dB precisely so this stays proportional.
  await expect(cap).toHaveAttribute("aria-valuenow", "-50");
  await expect.poll(capPos).toBe("69.44%");

  await slider.fill("-36"); // half way
  await expect(cap).toHaveAttribute("aria-valuenow", "-36");
  await expect.poll(capPos).toBe("50.00%");

  // The cap is a slider in its own right: arrow keys step it by 1 dB.
  await cap.focus();
  await cap.press("ArrowUp");
  await expect(cap).toHaveAttribute("aria-valuenow", "-35");
  await expect(slider).toHaveValue("-35");
});

// A track is one length whatever reading its row prints, and every row on these screens shares
// it: a track whose length follows its readout puts a different value under a pointer that has
// not moved, and a drag across a reading of another width reads two values in turn.
test("every slider row keeps one track length through every reading", async ({ page }) => {
  const widths = new Set<number>();
  const sweep = async (where: string) => {
    for (const w of await steadySliderTracks(page, where)) widths.add(w);
  };
  const close = () => page.locator("#dyn-screen-modal .consent-btn-secondary").click();
  for (const kind of ["gate", "comp"] as const) {
    await openFromInspector(page, "ch1", kind);
    await sweep(kind);
    await close();
  }
  await openFromInspector(page, "ch1", "eq");
  for (const [i, band] of ["low", "lowmid", "highmid", "high"].entries()) {
    await pickBand(page, i);
    await sweep(`eq ${band}`);
  }
  await close();
  await openFromInspector(page, "out.ducker1", "ducker");
  await sweep("ducker");
  expect([...widths]).toHaveLength(1);
});

// A value row is a native range, so the ENGINE owns its drag: dropping a listener does
// not end it, and a row dragged with the button held goes on writing while another
// application is frontmost. The app ends it by disabling the row, and holds it that way
// until the press is over or the window comes back; `holdInertOnBlur` carries the
// treatment and why the other candidates were dropped — taking the element out of the
// document and putting it back is one of them, and it is the one this case's own
// assertions below are shaped to tell apart.
//
// This is the tier that can hold it, and the split is deliberate: the DRAG here is real
// (Playwright's mouse drives the engine's own slider), while the blur is dispatched,
// because Playwright emulates focus and no tier can take the OS foreground away. The unit
// suite is the opposite pair — a real blur listener, no engine drag — so neither alone
// covers this.
// A time row stops on the unit's own table: a key moves to the neighbouring stop, Home and End
// reach the table's ends, and the readout prints the stop it is on.
test("steps a time row on the unit's stops, both ends included", async ({ page }) => {
  await openFromInspector(page, "ch1");
  const box = screenBox(page);
  const attack = box.locator('input[data-dyn="attack"]');
  const attackVal = box.locator('[data-dyn-val="attack"]');
  await expect(attackVal).toHaveText("20.17 ms");
  await attack.focus();
  await page.keyboard.press("ArrowRight");
  await expect(attackVal).toHaveText("20.78 ms");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(attackVal).toHaveText("19.57 ms");
  await page.keyboard.press("End");
  await expect(attackVal).toHaveText("80.00 ms");
  await page.keyboard.press("Home");
  await expect(attackVal).toHaveText("0.092 ms");

  const holdVal = box.locator('[data-dyn-val="hold"]');
  await expect(holdVal).toHaveText("15.3 ms");
  await box.locator('input[data-dyn="hold"]').focus();
  await page.keyboard.press("End");
  await expect(holdVal).toHaveText("1.96 s");
});

test("a value row stops following the pointer once the window is gone", async ({ page }) => {
  await openFromInspector(page, "ch1");
  const slider = paramRow(page, "Threshold").locator("input[type=range]");
  const value = () => slider.inputValue();

  const b = (await slider.boundingBox())!;
  const y = b.y + b.height / 2;

  // An ordinary drag first: the treatment is for the blur end alone, and applying it to
  // every release left the row disabled after each finished gesture.
  await page.mouse.move(b.x + b.width * 0.3, y);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.4, y);
  await page.mouse.up();
  await expect(slider).toBeEnabled();

  await page.mouse.move(b.x + b.width * 0.2, y);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.35, y);
  const dragged = await value();

  await page.evaluate(() => window.dispatchEvent(new FocusEvent("blur")));
  await page.mouse.move(b.x + b.width * 0.8, y);
  expect(await value()).toBe(dragged);
  // The state itself: a frozen value alone would also pass for the detach treatment,
  // which lets the row resume once focus comes back.
  await expect(slider).toBeDisabled();

  // The half the first attempt got wrong: with the DETACH treatment, coming back with the
  // button still down resumes the row, neither moving smoothly nor held. Disabling does
  // not, so the return releases the hold and the value still does not move under the held
  // pointer.
  await page.evaluate(() => window.dispatchEvent(new FocusEvent("focus")));
  await expect(slider).toBeEnabled();
  await page.mouse.move(b.x + b.width * 0.95, y);
  expect(await value()).toBe(dragged);

  await page.mouse.up();
  // Focus goes back where it was: disabling the row drops it, and a keyboard user must
  // keep the row they were on. (Chromium focuses a range on press; WebKit does not, so
  // there this restores nothing.)
  await expect(slider).toBeFocused();

  // And the row is the same control, in the same place, ready for the next gesture —
  // the requirement is that the operator resumes from where the interrupted press left
  // it, not that the row is rebuilt or disabled.
  await page.mouse.move(b.x + b.width * 0.6, y);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.65, y);
  await page.mouse.up();
  expect(await value()).not.toBe(dragged);
});

// Escape closes the screen from the keyboard while the mouse button is still down on the cap.
// The drag ends with the screen: the moves that follow, button still held, write nothing —
// the threshold the reopened screen reads is the one the cap had when Escape was pressed.
test("Escape mid-drag ends the cap's drag with the screen", async ({ page }) => {
  await openFromInspector(page, "ch1");
  const cap = screenBox(page).locator("#dyn-threshold-cap");
  const box = (await cap.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 30, { steps: 3 });
  const dragged = await cap.getAttribute("aria-valuenow");
  // The premise: the drag moved the value before Escape.
  expect(dragged).not.toBe("-50");

  await page.keyboard.press("Escape");
  await expect(screenBox(page)).toBeHidden();
  await page.mouse.move(x, y + 90, { steps: 3 });
  await page.mouse.up();

  await openFromInspector(page, "ch1");
  await expect(screenBox(page).locator("#dyn-threshold-cap")).toHaveAttribute("aria-valuenow", dragged!);
});

// A finger drags the cap the way a mouse does. The touches go through Chromium's own input
// pipeline over CDP, so the engine decides whether the gesture is the page's or a pan — and
// a pan sends pointercancel after the first move, which leaves the cap where that move put it.
// The mouse drag along the same path is the reference the finger has to end at. The mouse used
// part-way through the finger's drag — moved with no button held, or clicked on the screen's
// title — is not that finger lifting, and the cap stays on the finger.
test.describe("the threshold cap under a finger", () => {
  for (const meanwhile of ["nothing", "a mouse move with no button held", "a mouse click elsewhere"] as const) {
    test(`follows a touch drag to where the finger lifts, with ${meanwhile} part-way`, async ({ page }) => {
      await openFromInspector(page, "ch1");
      const cap = screenBox(page).locator("#dyn-threshold-cap");
      const slider = paramRow(page, "Threshold").locator("input[type=range]");
      await expect(cap).toHaveAttribute("aria-valuenow", "-50");
      const box = (await cap.boundingBox())!;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;

      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 50, { steps: 5 });
      await page.mouse.up();
      const byMouse = (await cap.getAttribute("aria-valuenow"))!;
      // The premise: the path is long enough to take the cap past where one move puts it.
      expect(Number(byMouse)).toBeLessThan(-56);
      await slider.fill("-50");
      await expect(cap).toHaveAttribute("aria-valuenow", "-50");
      // Parked on the screen's title, off every control.
      const title = (await screenBox(page).locator("#dyn-screen-title").boundingBox())!;
      await page.mouse.move(title.x + 5, title.y + title.height / 2);

      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", dy = 0) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" ? [] : [{ x, y: y + dy, radiusX: 1, radiusY: 1 }],
        });
      await touch("touchStart");
      await touch("touchMove", 10);
      if (meanwhile === "a mouse move with no button held")
        await page.mouse.move(title.x + 25, title.y + title.height / 2, { steps: 2 });
      if (meanwhile === "a mouse click elsewhere") await page.mouse.click(title.x + 5, title.y + title.height / 2);
      for (let i = 2; i <= 5; i++) await touch("touchMove", i * 10);
      await touch("touchEnd");
      await expect(cap).toHaveAttribute("aria-valuenow", byMouse);
    });
  }
});

test("prints — for a tap that has not reported, never a floor value", async ({ page }) => {
  await openFromInspector(page, "ch1");
  // Not live: no frame has arrived, and a GR of 0 dB would claim the gate is
  // passing everything.
  for (const label of ["PRE GATE", "GATE GR", "PRE COMP"]) {
    await expect(readout(page, label).locator(".v")).toHaveText("—");
    await expect(readout(page, label).locator(".p")).toHaveText("pk —");
  }
});

/** Link CH1/2 through the inspector, the way the operator does. Seeding it would leave the
 *  screen answering about a plan rather than about a gesture. */
const linkPair = async (page: Page) => {
  await node(page, "ch1").click();
  await chooseOption(page.locator("#inspector .param", { hasText: "Signal Type" }).locator("select"), "1");
};

test("a STEREO-linked MONO IN pair draws both members on every level lane", async ({ page }) => {
  // The unit meters such a pair as one channel: input and output are two bars each while
  // the reduction stays one.
  await linkPair(page);
  await openFromInspector(page, "ch1");
  // Two columns — the reduction merges into the output's — and both of them stereo.
  await expect(screenBox(page).locator(".gt-slot")).toHaveCount(2);
  await expect(screenBox(page).locator(".gt-slot.stereo")).toHaveCount(2);
  await expect(screenBox(page).locator(".gt-slot .gt-side .gt-bar")).toHaveCount(4);
});

test("an unlinked MONO IN channel keeps one bar per lane", async ({ page }) => {
  // The control the case above needs: without it, a rack that drew two bars for every
  // channel would satisfy every assertion there.
  await openFromInspector(page, "ch1");
  await expect(screenBox(page).locator(".gt-slot")).toHaveCount(2);
  await expect(screenBox(page).locator(".gt-slot.stereo")).toHaveCount(0);
  await expect(screenBox(page).locator(".gt-bar")).toHaveCount(2);
});

test.describe("with a live session", () => {
  test.beforeEach(async ({ page }) => {
    await page.click("#btn-device");
    await page.click("#btn-live");
    await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
  });

  test("subscribes to exactly the three taps of the opened channel", async ({ page }) => {
    await openFromInspector(page, "ch1");
    // 106 PRE GATE / 107 GATE GR / 108 PRE COMP, all on CH1's x0.
    await expectGateTaps(page);
  });

  test("paints each member's own level on its own bar", async ({ page }) => {
    // The bar count and the subscribed addresses are both satisfied by a rack that draws
    // the primary's level twice, which is the defect this pair of bars exists to prevent.
    // So drive the two addresses apart and read the bars back.
    await linkPair(page);
    await openFromInspector(page, "ch1");
    await pushMeters(page, [106, 0, -60], [106, 1, -300]);

    // Both sides in ONE reading: a snapshot of the other side taken before the poll starts
    // is the value from before the push, and comparing against it passes on a rack that
    // never moved.
    const louder = () =>
      screenBox(page)
        .locator(".gt-slot.stereo")
        .first()
        .locator(".gt-side .gt-shade")
        .evaluateAll((els) => {
          const [l, r] = els.map((el) => Number(getComputedStyle(el).getPropertyValue("--lvl")));
          return l === r ? "same" : l > r ? "L" : "R";
        });
    await expect.poll(louder).toBe("L");
    // The shared readout prints the louder side, which is the coordinate the pair's own
    // detector works in — so it is CH1's here and CH2's once the two are swapped.
    await expect(readout(page, "PRE GATE").locator(".v")).toHaveText("-6.0");

    await pushMeters(page, [106, 0, -300], [106, 1, -60]);
    await expect.poll(louder).toBe("R");
    await expect(readout(page, "PRE GATE").locator(".v")).toHaveText("-6.0");
  });

  test("streams both members of a STEREO-linked pair, from either member's screen", async ({ page }) => {
    // The bar count says the rack drew two; this says which addresses they are, and that
    // the reduction is still one. Both members open the same pair, in the same order.
    await linkPair(page);
    await openFromInspector(page, "ch1");
    await expect
      .poll(() => page.evaluate(() => window.__dynTest.meterAddrs))
      .toEqual([
        [106, 0],
        [106, 1],
        [108, 0],
        [108, 1],
        [107, 0],
      ]);

    await screenBox(page).locator(".consent-btn-secondary").click();
    await expect(screenBox(page)).toBeHidden();
    await openFromInspector(page, "ch2");
    await expect
      .poll(() => page.evaluate(() => window.__dynTest.meterAddrs))
      .toEqual([
        [106, 0],
        [106, 1],
        [108, 0],
        [108, 1],
        [107, 1],
      ]);
  });

  test("hands the meter slot back when it closes", async ({ page }) => {
    await page.click("#btn-view-console");
    const before = await page.evaluate(() => window.__dynTest.subscribes);
    await page.locator(".con-strip").nth(0).locator(".con-chip-open").first().click();
    await expect(screenBox(page)).toBeVisible();
    // Taking the slot: the console released, this screen registered its three.
    await expect.poll(() => page.evaluate(() => window.__dynTest.unsubscribes)).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => window.__dynTest.subscribes)).toBeGreaterThan(before);

    const taken = await page.evaluate(() => window.__dynTest.subscribes);
    await screenBox(page).locator(".consent-btn-secondary").click();
    await expect(screenBox(page)).toBeHidden();
    // Giving it back: the console re-registers its own set.
    await expect.poll(() => page.evaluate(() => window.__dynTest.subscribes)).toBeGreaterThan(taken);
    await expect.poll(() => page.evaluate(() => window.__dynTest.meterAddrs.length)).toBeGreaterThan(3);
  });

  test("reads both GR idle values as no reduction, and a reduction as itself", async ({ page }) => {
    await openFromInspector(page, "ch1");
    const gr = readout(page, "GATE GR").locator(".v");

    // The unit's gate reports 0 while switched off …
    await pushMeters(page, [107, 0, 0]);
    await expect(gr).toHaveText("0.0");
    // … and the OVER sentinel while switched on and open. Neither is a clip.
    await pushMeters(page, [107, 0, 32767]);
    await expect(gr).toHaveText("0.0");
    // A real reduction is deci-dB.
    await pushMeters(page, [107, 0, -239]);
    await expect(gr).toHaveText("-23.9");
  });

  test("keeps the level taps and the reduction on separate readouts", async ({ page }) => {
    await openFromInspector(page, "ch1");
    await pushMeters(page, [106, 0, -153], [107, 0, -239], [108, 0, -153]);
    await expect(readout(page, "PRE GATE").locator(".v")).toHaveText("-15.3");
    await expect(readout(page, "GATE GR").locator(".v")).toHaveText("-23.9");
    await expect(readout(page, "PRE COMP").locator(".v")).toHaveText("-15.3");
  });

  test("holds the deepest reduction, which the device does not hold itself", async ({ page }) => {
    await openFromInspector(page, "ch1");
    const gr = readout(page, "GATE GR");
    // The hold is timed by the screen's frames from the paint that first draws the peak, so
    // the clock stops before that paint and moves only when the case moves it: the polls
    // between the steps below cost the hold nothing however long they take.
    await page.evaluate(() => window.__dynTest.freezeClock());
    // A single deep frame followed by idle ones: the live value returns to 0 but
    // the peak keeps the reading that arrived, which is the only trace a gate
    // action shorter than a frame leaves.
    // Five paints each time: the readout text is rewritten on one paint in five.
    await pushMeters(page, [107, 0, -400]);
    await page.evaluate(() => window.__dynTest.paintFrames(5));
    await expect(gr.locator(".p")).toHaveText("pk -40.0");
    await pushMeters(page, [107, 0, 32767]);
    await page.evaluate(() => window.__dynTest.paintFrames(5));
    await expect(gr.locator(".v")).toHaveText("0.0");
    await expect(gr.locator(".p")).toHaveText("pk -40.0");
    // …and it is a hold rather than a latch: moved far past it, the next paints let the
    // held reading go to the live one.
    await page.evaluate(() => window.__dynTest.advanceClock(10_000));
    await page.evaluate(() => window.__dynTest.paintFrames(5));
    await expect(gr.locator(".p")).toHaveText("pk 0.0");
  });

  // The meter loop asks for no frame once every lane rests where its reading puts it, and a reading
  // that changes is what starts it again. The frames are counted at the page's requestAnimationFrame,
  // which the screen looks up at each call.
  test("asks for no frame while every reading holds, and a new reading moves the meters again", async ({ page }) => {
    await openFromInspector(page, "ch1");
    await expectGateTaps(page);
    await page.evaluate(() => {
      const w = window as unknown as { __frameAt: number; __frames: number };
      w.__frameAt = performance.now();
      w.__frames = 0;
      const ask = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (cb) => {
        w.__frameAt = performance.now();
        w.__frames++;
        return ask(cb);
      };
    });
    const value = readout(page, "PRE GATE").locator(".v");
    await pushMeters(page, [106, 0, -153]);
    await expect(value).toHaveText("-15.3");
    const quiet = () => page.evaluate(() => performance.now() - (window as unknown as { __frameAt: number }).__frameAt);
    const frames = () => page.evaluate(() => (window as unknown as { __frames: number }).__frames);
    await expect.poll(quiet, { message: "no frame asked for this long", timeout: 10_000 }).toBeGreaterThan(500);
    const before = await frames();
    await pushMeters(page, [106, 0, -100]);
    await expect(value).toHaveText("-10.0");
    expect(await frames()).toBeGreaterThan(before);
    await expect.poll(quiet, { message: "no frame asked for this long", timeout: 10_000 }).toBeGreaterThan(500);
  });

  // A session that ends by itself — here the link reported lost — stops the screen's frame
  // loop, and the screen stays open behind the error. What it shows then is the no-feed
  // state, not the last frame it painted.
  test("drops its readings when the session ends under it", async ({ page }) => {
    await openFromInspector(page, "ch1");
    await pushMeters(page, [106, 0, -153], [107, 0, -239]);
    await expect(readout(page, "GATE GR").locator(".v")).toHaveText("-23.9");
    await expect(readout(page, "PRE GATE").locator(".v")).toHaveText("-15.3");

    await page.evaluate(() => window.__dynTest.linkChannel?.onmessage({ reason: "lost" }));
    await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "false");
    await expect(screenBox(page)).toBeVisible();
    for (const label of ["PRE GATE", "GATE GR"]) {
      await expect(readout(page, label).locator(".v")).toHaveText("—");
      await expect(readout(page, label).locator(".p")).toHaveText("pk —");
    }
  });

  // The compander's reduction meter reads from the flat region's gain, which the unit lifts
  // by -T(1 - 1/R) — 7.1 dB at Compander-H's factory settings — so merged into the output
  // column its bar is shortened by that lift, while the tile prints what the meter reports.
  test("shortens the compander's merged reduction by the lift the unit applies", async ({ page }) => {
    await node(page, "ch1").click();
    await openInsertFxSection(page);
    await chooseOption(insertFxSection(page).locator(".param", { hasText: "EFFECT TYPE" }).locator("select"), {
      label: "Compander-H",
    });
    await insertFxSection(page).locator("#btn-insfx-screen").click();
    await expect(screenBox(page)).toBeVisible();
    const bar = () =>
      screenBox(page)
        .locator(".gt-shade.gr")
        .evaluate((el) => (el as HTMLElement).style.getPropertyValue("--lvl"));

    // 6 dB of reduction is inside the 7.1 dB lift: the tile reads it, the bar is empty.
    await pushMeters(page, [132, 0, -60]);
    await expect(readout(page, "INS FX GR").locator(".v")).toHaveText("-6.0");
    await expect.poll(bar).toBe("0.000");
    // 12 dB reaches past it by 4.9 dB, on a 54 dB ruler.
    await pushMeters(page, [132, 0, -120]);
    await expect(readout(page, "INS FX GR").locator(".v")).toHaveText("-12.0");
    await expect.poll(bar).toBe(((12 - 10 * (1 - 1 / 3.5)) / 54).toFixed(3));
  });

  // A multi-band compressor band's reduction, merged into the output column, is shortened by
  // the gain between the band's input and that column: its make-up and Out Gain, +2 and +4 dB
  // at the factory settings.
  test("shortens a multi-band band's merged reduction by its make-up and Out Gain", async ({ page }) => {
    await node(page, "bus.mix1").click();
    await openInsertFxSection(page);
    await chooseOption(insertFxSection(page).locator(".param", { hasText: "EFFECT TYPE" }).locator("select"), {
      label: "M.B.Comp",
    });
    await insertFxSection(page).locator("#btn-insfx-screen").click();
    await expect(screenBox(page)).toBeVisible();
    await screenBox(page).locator("#dyn-face-insfx-low").click();
    const bar = () =>
      screenBox(page)
        .locator(".gt-shade.gr")
        .evaluate((el) => (el as HTMLElement).style.getPropertyValue("--lvl"));

    await pushMeters(page, [133, 0, -50]);
    await expect(readout(page, "INS FX GR").locator(".v")).toHaveText("-5.0");
    await expect.poll(bar).toBe("0.000");
    await pushMeters(page, [133, 0, -120]);
    await expect(readout(page, "INS FX GR").locator(".v")).toHaveText("-12.0");
    await expect.poll(bar).toBe((6 / 54).toFixed(3));
  });

  test("keeps its meters when the device is operated under it", async ({ page }) => {
    // Opened from the CONSOLE, so that view is visible behind the modal. Turning a
    // knob on the unit arrives as a param notify; follow applies it and, once the
    // device goes quiet, runs a full reconcile as its missed-notify safety net.
    // That reconcile re-renders the console, and a console render re-subscribes —
    // which would take the meter slot back out from under this screen.
    await openFromConsole(page);
    await expectGateTaps(page);

    const getsBefore = await page.evaluate(() => window.__dynTest.gets);
    await pushParam(page, 1, 0, 0, 300); // HA_GAIN on jack 1, which CH1 reads — a direct-follow scalar
    // IDLE_FULL_MS is 900 ms, and the reconcile that follows reads the whole device.
    // Waited for by its READS rather than by a clock: a blind 1800 ms left 900 ms for
    // several hundred sequential commands plus a console re-render, and if that tail
    // had not run the case saw the untouched subscription and passed with the slot
    // theft it exists to catch never having had the chance to happen.
    await expect
      .poll(() => page.evaluate(() => window.__dynTest.gets), { timeout: 30_000 })
      .toBeGreaterThan(getsBefore + 100);
    // …and then for the reads to STOP, because the re-render that could steal the slot
    // is the reconcile's epilogue, not its body.
    let quiet = await page.evaluate(() => window.__dynTest.gets);
    for (let same = 0; same < 3;) {
      await page.waitForTimeout(150);
      const now = await page.evaluate(() => window.__dynTest.gets);
      same = now === quiet ? same + 1 : 0;
      quiet = now;
    }

    // The screen still owns its three addresses, so its meters keep updating.
    await expectGateTaps(page);
    await pushMeters(page, [107, 0, -239]);
    await expect(readout(page, "GATE GR").locator(".v")).toHaveText("-23.9");
  });
});

// ---------------------------------------------------------------------------
// COMP. Same host, same machinery; what differs is what the device says about a
// compressor — the reduction it reports, who owns the values, and the fact that
// SSMCS replaces the compressor outright.

test.describe("comp", () => {
  test("opens from the inspector and from the CONSOLE, scoped to that channel", async ({ page }) => {
    await openFromInspector(page, "ch1", "comp");
    await expect(screenBox(page).locator(".gt-ch")).toHaveText("CH 1");
    await expect(screenBox(page).locator("h2")).toContainText("Comp");
    await screenBox(page).locator(".consent-btn-secondary").click();

    // The strip's second opener is COMP's, in chip order.
    await openFromConsole(page, 1);
    await expect(screenBox(page).locator("h2")).toContainText("Comp");
    await expect(screenBox(page).locator(".gt-ch")).toHaveText("CH 1");
  });

  test("has no launcher where the channel has no compressor, and hands the section over where another bank has one", async ({
    page,
  }) => {
    // Stereo channels have no COMP section at all.
    await node(page, "ch_5_6").click();
    await expect(page.locator("#btn-comp-screen")).toHaveCount(0);
    // The positive control: the inspector really is showing this channel. Without it the
    // count above passes on an inspector that rendered nothing, which is the same reading
    // as the feature being absent.
    await expect(page.locator("#btn-eq-screen")).toHaveCount(1);
    // A mono channel switched to SSMCS keeps the section, because the morphing strip
    // has a compressor of its own — what changes is which screen the launcher opens.
    await node(page, "ch1").click();
    const type = page.locator("#inspector .param", { hasText: "COMP/EQ Type" }).locator("select");
    await chooseOption(type, { label: "SSMCS" });
    await expect(page.locator("#btn-comp-screen")).toHaveCount(0);
    await expect(page.locator("#btn-ssmcsComp-screen")).toHaveCount(1);
    await page.click("#btn-view-console");
    // The CONSOLE does not hand the chip over the way the inspector hands the section
    // over: the bank's COMP face is reached from inside its own screen, so the strip
    // carries GATE's opener and the SSMCS chip's and no more. Named as well as counted —
    // every opener is the same glyph, so a count alone does not say which screen went.
    const strip = page.locator(".con-strip").nth(0);
    await expect(strip.locator('.con-chip-open[aria-label="Comp screen"]')).toHaveCount(0);
    // The INS FX disclosure is out of the count: it opens the type popover rather than a
    // screen, so it is present in both banks and says nothing about this rule.
    await expect(strip.locator(".con-chip-open:not(.con-ifxopen)")).toHaveCount(2);
    await expect(strip.locator(".con-ifxopen")).toHaveCount(1);
  });

  test("carries the compressor's own ladder domain", async ({ page }) => {
    await openFromInspector(page, "ch1", "comp");
    const cap = screenBox(page).locator("#dyn-threshold-cap");
    // -18 dB on the -54..0 ruler the COMP threshold actually spans sits two thirds
    // up, i.e. 33.33% down. On the gate's -72..0 ruler the same value would be 25%.
    await expect(cap).toHaveAttribute("aria-valuenow", "-18");
    await expect
      .poll(() => page.evaluate(() => document.getElementById("dyn-threshold-cap")?.style.getPropertyValue("--pos")))
      .toBe("33.33%");
    await expect(cap).toHaveAttribute("aria-valuemin", "-54");
  });

  test("merges the reduction into the output column, as the gate does", async ({ page }) => {
    // One arrangement across every screen: the reduction reads against the level it was
    // taken off, in that level's own slot, on the shared ruler.
    for (const kind of ["comp", "gate"] as const) {
      await openFromInspector(page, "ch1", kind);
      // Two columns for three lanes — the reduction is drawn in the output lane's slot —
      // and three readout tiles, because a merged lane keeps its own.
      await expect(screenBox(page).locator(".gt-slot"), kind).toHaveCount(2);
      await expect(screenBox(page).locator(".gt-ro"), kind).toHaveCount(3);
      // Merged means one slot holds two shades — the level's and the reduction's. Located
      // by the reduction it carries rather than by position, so a lane inserted ahead of
      // the output repoints nothing.
      const merged = screenBox(page)
        .locator(".gt-slot")
        .filter({ has: page.locator(".gt-shade.gr") });
      await expect(merged, kind).toHaveCount(1);
      await expect(merged.locator(".gt-shade"), kind).toHaveCount(2);
      // And it is the OUTPUT column: its caption is the one the merge names.
      await expect(screenBox(page).locator(".gt-cap-label:not([aria-hidden])"), kind).toHaveText(["Input", "Output"]);
      await screenBox(page).locator(".consent-btn-secondary").click();
    }
  });

  test("hands the values the device drives back to it, read-only", async ({ page }) => {
    await openFromInspector(page, "ch1", "comp");
    const thr = paramRow(page, "Threshold").locator("input[type=range]");
    await expect(thr).toBeEnabled();

    // 1-knob off: the level it would drive is on screen but not editable.
    await expect(page.locator("#dyn-oneknob-level")).toBeDisabled();

    // 1-knob on: the device computes threshold / ratio / gain from one level and
    // announces each recomputation, so they stay on screen and stop being editable.
    const cap = screenBox(page).locator("#dyn-threshold-cap");
    await expect(cap).toHaveAttribute("tabindex", "0");
    await expect(cap).not.toHaveAttribute("aria-disabled", /.*/);
    await oneKnobSwitch(page).locator("button", { hasText: "ON" }).click();
    await expect(page.locator("#dyn-oneknob-level")).toBeEnabled();
    for (const label of ["Threshold", "Ratio", "Gain"]) {
      await expect(paramRow(page, label).locator("input[type=range]")).toBeDisabled();
    }
    // The switch also sets attack and release, to the one pair the knob runs at, and the unit's
    // own COMP screen offers neither while it stays on.
    await expect(paramRow(page, "Attack")).toContainText("24.87 ms");
    await expect(paramRow(page, "Release")).toContainText("295.5 ms");
    for (const label of ["Attack", "Release"]) {
      await expect(paramRow(page, label).locator("input[type=range]")).toBeDisabled();
    }
    // The threshold's cap is a custom slider, so it says the same thing the native row does
    // itself: out of the tab order, and disabled to a reader.
    await expect(cap).toHaveAttribute("tabindex", "-1");
    await expect(cap).toHaveAttribute("aria-disabled", "true");
    // Auto Makeup cannot be operated while 1-knob is on. Its row keeps its place
    // rather than going, so nothing below it moves; it only stops being editable.
    await expect(paramRow(page, "Auto Makeup")).toHaveClass(/locked/);

    await oneKnobSwitch(page).locator("button", { hasText: "OFF" }).click();
    await expect(paramRow(page, "Threshold").locator("input[type=range]")).toBeEnabled();
    // Switched off, the knob leaves attack where it put it, and hands it back.
    await expect(paramRow(page, "Attack").locator("input[type=range]")).toBeEnabled();
    await expect(paramRow(page, "Attack")).toContainText("24.87 ms");

    // Auto Makeup drives the makeup gain alone.
    await paramRow(page, "Auto Makeup").locator("button", { hasText: "On" }).click();
    await expect(paramRow(page, "Gain").locator("input[type=range]")).toBeDisabled();
    await expect(paramRow(page, "Threshold").locator("input[type=range]")).toBeEnabled();
  });

  // The press rebuilds the column under the focused button. From the keyboard, focus stays on
  // the switch that was operated rather than falling to the document.
  test("keeps keyboard focus on the 1-knob switch it rebuilds", async ({ page }) => {
    await openFromInspector(page, "ch1", "comp");
    const on = oneKnobSwitch(page).locator("button", { hasText: "ON" });
    await on.focus();
    await page.keyboard.press("Space");
    await expect(page.locator("#dyn-oneknob-level")).toBeEnabled();
    await expect(on).toHaveAttribute("aria-pressed", "true");
    await expect(on).toBeFocused();
  });

  test("does not move under the pointer that toggles 1-knob", async ({ page }) => {
    await openFromInspector(page, "ch1", "comp");
    // The switch's own row inside the 1-knob section, never the level row below it.
    const knob = oneKnobSwitch(page);
    const geo = async () => ({
      panel: await panelHeight(page),
      knobTop: await knob.evaluate((el) => el.getBoundingClientRect().top),
    });
    const before = await geo();

    // Auto Makeup and the level are alternatives of different shapes — a toggle row
    // against a slider row — so swapping them in and out both shortened the panel and
    // lifted the row being clicked. Both stay, so neither figure moves.
    await knob.locator("button", { hasText: "ON" }).click();
    await expect(page.locator("#dyn-oneknob-level")).toBeEnabled();
    expect(await geo()).toEqual(before);

    await knob.locator("button", { hasText: "OFF" }).click();
    await expect(page.locator("#dyn-oneknob-level")).toBeDisabled();
    expect(await geo()).toEqual(before);
  });

  test.describe("with a live session", () => {
    test.beforeEach(async ({ page }) => {
      await page.click("#btn-device");
      await page.click("#btn-live");
      await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
    });

    test("subscribes to the compressor's own three taps", async ({ page }) => {
      await openFromInspector(page, "ch1", "comp");
      // 108 PRE COMP / 111 PRE EQ / 110 COMP GR, all on CH1's x0 — the rack's order, with
      // the reduction merged into the output column and so registered after it.
      await expect
        .poll(() => page.evaluate(() => window.__dynTest.meterAddrs))
        .toEqual([
          [108, 0],
          [111, 0],
          [110, 0],
        ]);
    });

    test("reads the reduction, and both idle values as none", async ({ page }) => {
      await openFromInspector(page, "ch1", "comp");
      const gr = readout(page, "COMP GR").locator(".v");
      // The unit reports 0 while the compressor is off, the OVER sentinel while it is
      // on with nothing to reduce. Neither is a clip, and neither is a reduction.
      await pushMeters(page, [110, 0, 0]);
      await expect(gr).toHaveText("0.0");
      await pushMeters(page, [110, 0, 32767]);
      await expect(gr).toHaveText("0.0");
      await pushMeters(page, [110, 0, -80]);
      await expect(gr).toHaveText("-8.0");
      // The makeup gain is not in this figure, so the lane reads the same at any
      // makeup setting.
      await expect(readout(page, "PRE EQ").locator(".v")).toHaveText("—");
    });
  });
});

test.describe("comp, dragging while the device follows", () => {
  test.beforeEach(async ({ page }) => {
    await page.click("#btn-device");
    await page.click("#btn-live");
    await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
  });

  test("the 1-knob level survives its own edit and the follow it provokes", async ({ page }) => {
    // The unit answers every level change by recomputing threshold / ratio / gain
    // and announcing all four addresses, which arrives back here as a refresh.
    // Rebuilding the column then — or on the slider's own input event — replaces
    // the element under the pointer, and the drag ends after two or three steps.
    await openFromInspector(page, "ch1", "comp");
    await oneKnobSwitch(page).locator("button", { hasText: "ON" }).click();
    const slider = page.locator("#dyn-oneknob-level");
    await expect(slider).toBeEnabled();
    // The switch's write comes back as a follow that rebuilds the column, so the slider can be
    // replaced while a locator reads its box, and boundingBox() then answers null. Read in one
    // task in the page, the box is the slider on screen at that moment.
    const box = await page.evaluate(() => {
      const r = document.querySelector("#dyn-oneknob-level")!.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });

    await page.mouse.move(box.x + 4, box.y + box.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(box.x + 4 + (box.width - 8) * (i / 10) * 0.8, box.y + box.height / 2);
      if (i % 3 === 0) {
        await pushParam(page, 43, 0, 0, 40);
        await pushParam(page, 35, 0, 0, -3200);
      }
    }
    await page.mouse.up();

    // A drag across 80% of the track lands near 80, not at the two or three steps
    // a rebuild-per-input allows.
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(60);
  });
});

// The EQ is the same host arranged differently: no display-mode choice (its response and
// its levels are not alternatives, so both are on screen), the segmented bar selects a
// band instead, and it exists on four kinds of node rather than only a mono channel.
const params = (page: Page) => screenBox(page).locator(".prefs-section", { hasText: "Parameters" });
const bandRow = (page: Page, label: string) =>
  params(page)
    .locator(".prefs-row")
    .filter({ has: page.getByText(label, { exact: true }) });
/** The band pill on the Parameters heading. Scoped to the heading, since the locked rows
 *  below carry the same tag element. */
const bandPill = (page: Page) => params(page).locator("h3 .prefs-lock");

// The GR readout prints the reduction as text on the tile beside the lanes, which in the
// light theme is a light ground — not the dark groove the GR colour is drawn on.
test("the GR readout's value clears AA in the light theme", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("urx-theme", "light"));
  await page.reload();
  await openFromInspector(page, "ch1", "gate");
  const value = screenBox(page).locator(".gt-ro.gr .v");
  await expect(value).toBeVisible();
  expect(await textContrast(page, value)).toBeGreaterThanOrEqual(4.5);
});

// The threshold cap and the range thumbs are one handle: one fill, one rim, one relief.
// `pnpm test lit-face` holds the stylesheet's rules; this holds what the cap is drawn with
// once the cascade has run, which a later rule naming the cap would change without touching
// those. A thumb's own computed style is not readable from the page, so the cap is held to
// the tokens the thumbs read.
for (const theme of ["dark", "light"] as const) {
  test(`the threshold cap draws the range thumb's rim and relief (${theme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("urx-theme", t), theme);
    await page.reload();
    await openFromInspector(page, "ch1", "gate");
    const cap = screenBox(page).locator("#dyn-threshold-cap");
    await expect(cap).toBeVisible();
    const drawn = await cap.evaluate((el) => {
      const s = getComputedStyle(el);
      return { rim: s.borderTopColor, relief: s.boxShadow };
    });
    const relief = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.style.boxShadow = "var(--seg-shadow)";
      document.body.append(probe);
      const resolved = getComputedStyle(probe).boxShadow;
      probe.remove();
      return resolved;
    });
    expect(relief, "--seg-shadow resolves to a shadow").not.toBe("none");
    expect(drawn.rim).toBe(await colorToken(page, "--seg-border"));
    expect(drawn.relief).toBe(relief);
  });
}

test.describe("eq", () => {
  test("shows the response and the levels at once, with the plot selecting a band", async ({ page }) => {
    await openFromInspector(page, "ch1", "eq");
    await expect(screenBox(page).locator("#dyn-curve")).toBeVisible();
    await expect(screenBox(page).locator(".gt-ladders")).toBeVisible();
    // Nothing to switch between, so no bar has a reachable button.
    await expect(screenBox(page).locator(".gt-modes button:not([disabled])")).toHaveCount(0);
    // The plot itself takes the press, and says so by being in the tab order.
    await expect(pickPlot(page)).toHaveAttribute("tabindex", "0");
    await expect(bandPill(page)).toHaveText("LOW");
    // …and it is a slider whose value is the band, by name, so the band it is set to is
    // stated on the control being operated rather than only on the heading below it.
    await expect(pickPlot(page)).toHaveAttribute("role", "slider");
    await expect(pickPlot(page)).toHaveAttribute("aria-valuetext", "LOW");
    await pickBand(page, 1);
    await expect(bandPill(page)).toHaveText("LOW MID");
    await expect(pickPlot(page)).toHaveAttribute("aria-valuetext", "LOW MID");
    await expect(pickPlot(page)).toHaveAttribute("aria-valuenow", "1");
  });

  // The plot is a focus stop inside a box that clips its overflow, so its ring is drawn
  // inside the canvas; a ring outside would be cut off by the box.
  test("draws the plot's focus ring inside it when the keyboard reaches it", async ({ page }) => {
    await openFromInspector(page, "ch1", "eq");
    await pickBand(page, 0);
    const plot = pickPlot(page);
    await expect(plot).toBeFocused();
    const ring = await plot.evaluate((el) => {
      const s = getComputedStyle(el);
      return {
        visible: el.matches(":focus-visible"),
        style: s.outlineStyle,
        color: s.outlineColor,
        offset: s.outlineOffset,
      };
    });
    expect(ring.visible, "the premise: a keyboard focus").toBe(true);
    expect(ring.style).toBe("solid");
    expect(ring.color).toBe(await colorToken(page, "--led"));
    expect(parseFloat(ring.offset)).toBeLessThan(0);
  });

  test("says which values the filter type does not read, and never drops their rows", async ({ page }) => {
    await openFromInspector(page, "ch1", "eq");
    // Band / Type / Q / Freq / Gain, whatever is selected. A row that disappeared would
    // take the panel's height with it and move every row below under the pointer, which
    // is the same reason the 1-knob's own rows stay when 1-knob is off.
    const rows = ["Band", "Type", "Q", "Freq", "Gain"];
    for (const r of rows) await expect(bandRow(page, r)).toHaveCount(1);

    // A shelf reads no Q; the LOW band ships as one.
    await expect(bandRow(page, "Q")).toHaveClass(/locked/);
    await expect(bandRow(page, "Q").locator(".prefs-lock")).toHaveText("Unused by this type");
    await expect(bandRow(page, "Gain").locator("input[type=range]")).toBeEnabled();

    // A pass filter reads neither Q nor gain, so both lock — and both rows stay.
    await chooseOption(bandRow(page, "Type").locator("select"), "2");
    for (const r of rows) await expect(bandRow(page, r)).toHaveCount(1);
    await expect(bandRow(page, "Gain")).toHaveClass(/locked/);
    await expect(bandRow(page, "Freq").locator("input[type=range]")).toBeEnabled();

    // Peaking reads all three.
    await chooseOption(bandRow(page, "Type").locator("select"), "0");
    await expect(bandRow(page, "Q").locator("input[type=range]")).toBeEnabled();
    await expect(bandRow(page, "Gain").locator("input[type=range]")).toBeEnabled();

    // The two mid bands have no filter type at all — the device rejects the write — so
    // the row offers that one value, locked.
    await pickBand(page, 1);
    await expect(bandRow(page, "Type")).toHaveClass(/locked/);
    await expect(bandRow(page, "Type").locator(".prefs-lock")).toHaveText("Fixed on this band");
    await expect(bandRow(page, "Type").locator("option")).toHaveText(["Peaking"]);
    await expect(bandRow(page, "Q").locator("input[type=range]")).toBeEnabled();
  });

  // A band's Q turns along the unit's knob stops, twelve an octave, not in 0.1s.
  test("turns a band's Q one knob stop a key", async ({ page }) => {
    await openFromInspector(page, "ch1", "eq");
    await pickBand(page, 1); // a mid band is peaking, so Q is offered
    const q = bandRow(page, "Q");
    const readout = q.locator(".param-val");
    await expect(readout, "the premise: the default Q").toHaveText("0.71");
    await q.locator("input[type=range]").focus();
    await page.keyboard.press("ArrowRight");
    await expect(readout).toHaveText("0.75");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await expect(readout).toHaveText("0.67");
  });

  test("keeps the panel exactly as tall through every band and every type", async ({ page }) => {
    await openFromInspector(page, "ch1", "eq");
    const height = () => panelHeight(page);
    const first = await height();
    for (const [i, band] of ["low", "lowmid", "highmid", "high"].entries()) {
      await pickBand(page, i);
      expect(await height(), `band ${band}`).toBe(first);
    }
    await pickBand(page, 0);
    for (const type of ["0", "1", "2"]) {
      await chooseOption(bandRow(page, "Type").locator("select"), type);
      expect(await height(), `LOW type ${type}`).toBe(first);
    }
    // Including the state where the whole band block is reserved out of sight.
    // By heading: the reserved note in the Parameters section names the 1-knob too.
    const oneKnob = screenBox(page)
      .locator(".prefs-section")
      .filter({ has: page.locator("h3", { hasText: "1-knob" }) });
    await oneKnob.locator("button", { hasText: "ON" }).click();
    expect(await height(), "1-knob on").toBe(first);
    await oneKnob.locator("button", { hasText: "OFF" }).click();
    expect(await height(), "1-knob off again").toBe(first);
  });

  test("the selected band survives a row that rebuilds the screen", async ({ page }) => {
    await openFromInspector(page, "ch1", "eq");
    await pickBand(page, 2);
    // Band ON changes which rows exist, so it rebuilds — the band must not snap back.
    await bandRow(page, "Band").locator("button", { hasText: "OFF" }).click();
    await expect(bandPill(page)).toHaveText("HIGH MID");
  });

  // The band's own ON / OFF changes which inspector rows exist, so the panel — and the
  // launcher in it — is rebuilt while the screen is open. Closing still hands focus back to
  // the launcher, as the panel draws it now.
  test("gives focus back to the launcher the screen's own edit rebuilt", async ({ page }) => {
    await node(page, "ch1").click();
    const sec = section(page, SECTION_OF.eq);
    if (!(await sec.evaluate((el) => (el as HTMLDetailsElement).open))) await sec.locator("summary").click();
    await page.locator("#btn-eq-screen").focus();
    await page.keyboard.press("Enter");
    await expect(screenBox(page)).toBeVisible();
    const marked = await page.locator("#btn-eq-screen").evaluate((el) => ((el as HTMLElement).dataset.probe = "1"));
    expect(marked).toBe("1");
    await bandRow(page, "Band").locator("button", { hasText: "OFF" }).click();
    // The premise: the launcher on the panel now is not the element that opened the screen.
    await expect(page.locator("#btn-eq-screen")).not.toHaveAttribute("data-probe", "1");
    await page.keyboard.press("Escape");
    await expect(screenBox(page)).toBeHidden();
    await expect(page.locator("#btn-eq-screen")).toBeFocused();
  });

  test("reopens on LOW, because the band is a cursor rather than a way of reading", async ({ page }) => {
    await openFromInspector(page, "ch1", "eq");
    await pickBand(page, 3);
    await expect(bandPill(page)).toHaveText("HIGH");
    await screenBox(page).locator(".consent-btn-secondary").click();
    await openFromInspector(page, "ch1", "eq");
    // A cursor into the parameters resets per open, where the SSMCS bank's segment — a way
    // of READING the processor — persists (`ssmcs.spec.ts`).
    await expect(bandPill(page)).toHaveText("LOW");
  });

  // The captions name the POSITION — this screen is one processor, so "the input" is
  // unambiguous — and the tile below each lane names the tap. The meter ADDRESS used to be
  // printed under each caption and is not any more, so the addresses in the comments are
  // what the tile names below stand for.
  test("carries the taps that bracket the EQ on this kind of node", async ({ page }) => {
    // Mono channel: PRE EQ (111) -> PRE INS FX (112), one bar each.
    await openFromInspector(page, "ch1", "eq");
    await expect(screenBox(page).locator(".gt-cap-label:not([aria-hidden])")).toHaveText(["Input", "Output"]);
    await expect(screenBox(page).locator(".gt-ro .k")).toHaveText(["PRE EQ", "PRE INS FX"]);
    await expect(screenBox(page).locator(".gt-slot.stereo")).toHaveCount(0);
    await screenBox(page).locator(".consent-btn-secondary").click();

    // Stereo channel: its INPUT tap (101) is the pre-EQ point, PRE FADER (114) the post,
    // and both carry L and R — two bars in one lane, under one caption.
    await openFromInspector(page, "ch_5_6", "eq");
    await expect(screenBox(page).locator(".gt-cap-label:not([aria-hidden])")).toHaveText(["Input", "Output"]);
    await expect(screenBox(page).locator(".gt-ro .k")).toHaveText(["INPUT", "PRE FADER"]);
    await expect(screenBox(page).locator(".gt-slot.stereo")).toHaveCount(2);
    await expect(screenBox(page).locator(".gt-slot.stereo").first().locator(".gt-side")).toHaveCount(2);
    await screenBox(page).locator(".consent-btn-secondary").click();

    // An output bus: the sum (104) and post-EQ (121) taps of the STEREO master. The
    // captions are the positions on every kind of node; only the tiles name the taps.
    await openFromInspector(page, "bus.stereo", "eq");
    await expect(screenBox(page).locator(".gt-cap-label:not([aria-hidden])")).toHaveText(["Input", "Output"]);
    await expect(screenBox(page).locator(".gt-ro .k")).toHaveText(["PRE EQ", "PRE FADER"]);
  });

  test("has no gain-reduction lane, because an EQ has no reduction to meter", async ({ page }) => {
    await openFromInspector(page, "ch1", "eq");
    // The reduction's own shade, which every screen that HAS one draws — asserted rather
    // than a class only a reduction would carry, so the count is about this screen rather
    // than about a selector nothing produces.
    await expect(screenBox(page).locator(".gt-shade.gr")).toHaveCount(0);
    await expect(screenBox(page).locator(".gt-ro")).toHaveCount(2);
    // The positive control, on the screen next door: the same selector finds one where a
    // reduction IS metered.
    await screenBox(page).locator(".consent-btn-secondary").click();
    await openFromInspector(page, "ch1", "gate");
    await expect(screenBox(page).locator(".gt-shade.gr")).toHaveCount(1);
  });

  test.describe("with a live session", () => {
    test.beforeEach(async ({ page }) => {
      await page.click("#btn-device");
      await page.click("#btn-live");
      await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
    });

    test("subscribes to both sides of a stereo node's EQ, L and R", async ({ page }) => {
      await openFromInspector(page, "ch_5_6", "eq");
      const addrs = await page.evaluate(() => window.__dynTest.meterAddrs);
      expect(addrs).toEqual([
        [101, 0],
        [101, 1],
        [114, 0],
        [114, 1],
      ]);
    });
  });
});

// DUCKER. The one screen that does not open on the node it tunes: it opens on the
// ducker, reads its key from wherever the key wire starts, and brackets the reduction
// with the HOST channel's meters. Three cases below pin what the unit does — the key
// lane's source and its one bar, and the reduction drawn in the POST lane — and two pin
// the screen's own conventions: the host channel's name in the title, and the opener on
// that channel's CONSOLE strip. Each is a plausible thing to "tidy" back the other way.
test.describe("ducker", () => {
  const openDucker = (page: Page, id = "out.ducker1") => openFromInspector(page, id, "ducker");

  test("titles itself with the host channel, not with the node it opened on", async ({ page }) => {
    await openDucker(page);
    // The ducker node's own canvas label is "Ducker", which beside a title reading
    // Ducker names nothing. CH 5/6 is what it attenuates.
    await expect(screenBox(page).locator("#dyn-screen-title .gt-ch")).toHaveText("CH 5/6");
  });

  test("the key lane names its source, and says so when there is none", async ({ page }) => {
    await openDucker(page);
    // `:not([aria-hidden])` because the tick column leads with a two-line spacer
    // carrying this very class, so `.first()` would read the spacer's blank text.
    const keyCaption = screenBox(page).locator(".gt-cap-label:not([aria-hidden])").first();
    // The factory plan keys every ducker from CH 1.
    await expect(keyCaption).toContainText("KEY");
    await expect(keyCaption).toContainText("CH 1");
    await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

    await selectWire(page, "ch1:out", "out.ducker1:in");
    await page.keyboard.press("Delete");
    await openDucker(page);
    // A keyless ducker is engaged at unity on the unit, so the lane says there is no
    // key rather than drawing an empty bar that would read as silence.
    await expect(screenBox(page).locator(".gt-cap-label:not([aria-hidden])").first()).toContainText("NONE");
  });

  test("the key lane draws ONE bar, whatever the key source's width", async ({ page }) => {
    // Key it from a stereo bus, whose tap has two sides. The unit sums them before
    // its detector, and the threshold cap can only ride a ruler in its own
    // coordinate — so the lane folds to that one number instead of drawing L and R.
    await selectWire(page, "ch1:out", "out.ducker1:in");
    await page.keyboard.press("Delete");
    await drag(page, port(page, "bus.stereo:out"), port(page, "out.ducker1:in"));
    // The premise: the key is wired from the stereo bus, and the screen names it.
    await expect(wire(page, "bus.stereo:out", "out.ducker1:in")).toHaveCount(1);
    await openDucker(page);
    await expect(screenBox(page).locator(".gt-cap-label:not([aria-hidden])").first()).toContainText("STEREO");
    const keySlot = screenBox(page).locator(".gt-slot").first();
    await expect(keySlot.locator(".gt-bar")).toHaveCount(1);
  });

  test("opens from the CONSOLE strip of the channel it hangs under", async ({ page }) => {
    await page.click("#btn-view-console");
    // Strip 4 is CH 5/6 — the first stereo channel, and ducker 1's host. Its second
    // opener is the ducker's; the first is the EQ's.
    const strip = page.locator(".con-strip").nth(4);
    await strip.locator(".con-chip-open").nth(1).click();
    await expect(screenBox(page)).toBeVisible();
    await expect(screenBox(page).locator("#dyn-screen-title")).toContainText("Ducker");
    // Opened on the ducker node, so its values are the ducker's: the screen writes
    // through `nodeParams["out.ducker1"].ducker`, not through the strip's channel.
    await expect(screenBox(page).locator(".gt-cap-label:not([aria-hidden])").first()).toContainText("KEY");
  });

  test("shows the envelope and the lanes at once, with nothing to choose between them", async ({ page }) => {
    await openDucker(page);
    // Both, as the EQ does. The envelope's live overlay is a reduction depth, which is
    // read against the meter carrying the same quantity rather than instead of it.
    await expect(screenBox(page).locator("canvas")).toBeVisible();
    // THREE slots for four lanes: the reduction is drawn in the POST lane's, because
    // over a LEVEL that is still at operating level the two fight for the same pixels
    // (on PRE DUCKER at -6 dBFS a -24 dB block buries the bar's top entirely), while
    // over POST they are complementary — they meet only if the pre-ducker signal
    // reaches 0 dBFS, and the gap between them IS that signal's headroom.
    await expect(screenBox(page).locator(".gt-slot")).toHaveCount(3);
    await expect(screenBox(page).locator(".gt-ro")).toHaveCount(4);
    await expect(screenBox(page).locator(".gt-readouts")).toHaveCSS("grid-template-columns", /^\S+ \S+$/);
    // The reduction rides the shared ruler, which stays on the threshold's domain. Exactly
    // one slot carries it, and that slot carries a level shade too — which is what merged
    // means, and what a reduction drawn in a column of its own would not satisfy.
    await expect(
      screenBox(page)
        .locator(".gt-slot")
        .filter({ has: page.locator(".gt-shade.gr") }),
    ).toHaveCount(1);
    // Counted as "at least one" rather than exactly one: this lane's tap is stereo, so it
    // draws a shade per side.
    expect(
      await screenBox(page)
        .locator(".gt-slot")
        .filter({ has: page.locator(".gt-shade.gr") })
        .locator(".gt-shade:not(.gr)")
        .count(),
    ).toBeGreaterThanOrEqual(1);
    // And nothing to pick: the bar's space is reserved so this screen starts at the same
    // height as one that has a bar, but a heading over a segment with nothing in it would
    // name a choice that does not exist — so it is inert and out of the tab order.
    await expect(screenBox(page).locator(".gt-modes.inert")).toHaveCount(1);
    await expect(screenBox(page).locator(".gt-modes button:not([disabled])")).toHaveCount(0);
  });

  test.describe("with a live session", () => {
    test.beforeEach(async ({ page }) => {
      await page.click("#btn-device");
      await page.click("#btn-live");
      await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
    });

    test("subscribes to the key tap, the host's pair and its own reduction", async ({ page }) => {
      await openDucker(page);
      // CH 1's Rec Point tap (113) for the key — ahead of that channel's own fader,
      // so the source's fader does not move the trigger. Then CH 5/6's PRE DUCKER
      // (116) and POST (120) pairs, and 119:0 — ducker 1's own reduction, measured
      // as the index of the ducker rather than of its host channel.
      await expect
        .poll(() => page.evaluate(() => window.__dynTest.meterAddrs))
        .toEqual([
          [113, 0],
          [116, 0],
          [116, 1],
          [120, 0],
          [120, 1],
          [119, 0],
        ]);
    });

    // The block diagram makes the `Rec Point` selector's output the signal it labels
    // `CH OUT`, and `DUCKER 1-4 SOURCE` takes `CH n OUT` — so the key tap moves with
    // the source channel's Rec Point. The registered address is the only tell: the
    // lane's caption names the source channel, not the stage.
    test("registers the key tap the source's Rec Point names", async ({ page }) => {
      await page.locator(`#graph-host g.node[data-id="ch1"]`).click();
      await chooseOption(page.locator("#inspector").getByLabel("Rec Point", { exact: true }), {
        label: "PRE GATE",
      });
      await openDucker(page);
      // 106 = CH 1 PRE GATE, in place of 113 PRE FADER. The rest is unchanged.
      await expect.poll(() => page.evaluate(() => window.__dynTest.meterAddrs[0])).toEqual([106, 0]);
    });

    test("ducker 3 meters its own reduction, not its host channel's pair index", async ({ page }) => {
      await openDucker(page, "out.ducker3");
      const addrs = await page.evaluate(() => window.__dynTest.meterAddrs);
      // 119:2 for ducker 3. On a URX44V that is also CH 9/10's pair index, which is
      // the coincidence this asserts against: the address comes from the ducker.
      expect(addrs).toContainEqual([119, 2]);
    });
  });
});

// The note under the display is a FIXED three lines with `overflow: hidden`, so the
// panel keeps its height whatever the display shows. That makes a note too long for it get
// cut with nothing to say so — which is what shipped: the COMP and EQ notes already
// wrapped at narrow windows, sooner in Japanese, and the ducker's second line was gone.
//
// The display inventory cannot catch this class. It answers presence, and a clipped
// element whose text still renders passes. So this measures the geometry, at the
// narrowest window the shell allows (tauri.conf.json minWidth 960) because that is
// the width that decides it.
test.describe("the note under the display fits the space reserved for it", () => {
  test.use({ viewport: { width: 960, height: 700 } });

  // What has to stay inside the box is the text: the area each line's glyphs are drawn in.
  // The leading below the last line holds no ink, and with `line-height: normal` a font whose
  // own line spacing is wider than the box allows overflows by that leading alone — which
  // `scrollHeight` counts as overflow although nothing is cut.
  const noteOverflow = (page: Page) =>
    screenBox(page)
      .locator(".gt-note")
      .evaluate((n) => {
        const range = document.createRange();
        range.selectNodeContents(n);
        const rects = [...range.getClientRects()];
        return {
          text: (n.textContent ?? "").trim(),
          rects: rects.length,
          over: Math.max(...rects.map((r) => r.bottom)) - n.getBoundingClientRect().bottom,
        };
      });

  for (const lang of ["en", "ja"] as const) {
    test(`in ${lang}, on every screen`, async ({ page }) => {
      await page.addInitScript((l) => localStorage.setItem("urx-lang", l), lang);
      await page.reload();
      await expect(page.locator("#model-picker")).toHaveValue("URX44V");

      const check = async (): Promise<void> => {
        const { text, rects, over } = await noteOverflow(page);
        expect(rects, `no text to measure in the note: "${text}"`).toBeGreaterThan(0);
        expect(over, `clipped: "${text}"`).toBeLessThanOrEqual(0);
      };
      for (const [nodeId, kind] of [
        ["ch1", "gate"],
        ["ch1", "comp"],
        ["ch1", "eq"],
      ] as const) {
        await openFromInspector(page, nodeId, kind);
        await check();
        await screenBox(page).locator(".consent-btn-secondary").click();
      }

      await openFromInspector(page, "out.ducker1", "ducker");
      await check();
      await screenBox(page).locator(".consent-btn-secondary").click();

      // The multi-band compressor with its 1-knob on, whose line is the longest the INS FX
      // screen prints.
      await node(page, "bus.mix1").click();
      await openInsertFxSection(page);
      await chooseOption(insertFxSection(page).locator(".param", { hasText: "EFFECT TYPE" }).locator("select"), {
        label: "M.B.Comp",
      });
      await insertFxSection(page).locator("#btn-insfx-screen").click();
      await expect(screenBox(page)).toBeVisible();
      await oneKnobSwitch(page).locator("button", { hasText: "ON" }).click();
      await expect(screenBox(page).locator(".gt-note")).toContainText("Out Gain");
      await check();
    });
  }
});

// The envelope carries NO live overlay, deliberately. It had a dashed rule at the live
// reduction while that reduction lived in a column of its own; once the reduction
// became a block on the POST bar beside this plot, the rule was a second display of one
// quantity, and the weaker of the two — a time axis gives a live reading no position.
// So the plot shows what the settings do, and the meter shows what is happening.
test.describe("ducker envelope", () => {
  const openDucker = async (page: Page): Promise<void> => {
    await page.click("#btn-device");
    await page.click("#btn-live");
    await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
    await openFromInspector(page, "out.ducker1", "ducker");
  };

  test("does not repaint when only a meter moves, since nothing on it is live", async ({ page }) => {
    await openDucker(page);
    const before = await screenBox(page).locator("canvas").screenshot();
    await pushMeters(page, [119, 0, -240], [120, 0, -300], [120, 1, -300]);
    await expect(readout(page, "DUCKER GR").locator(".v")).toHaveText("-24.0");
    // The reduction reached the readout and the meter; the plot is unchanged.
    expect(await screenBox(page).locator("canvas").screenshot()).toEqual(before);
  });

  test("at unity the readout still separates no reduction from no feed", async ({ page }) => {
    await openDucker(page);
    await pushMeters(page, [119, 0, 0]);
    await expect(readout(page, "DUCKER GR").locator(".v")).toHaveText("0.0");
  });
});

import { test, expect, colorToken, contrastRatio, type Locator, type Page } from "./fixtures";
import { planParamZ } from "./plan-param";
import { LIVE_COMMANDS, answerTimingOf, installAnswerQueue, installPackageCalls, untilAnswered } from "./tauri-stub";
import { pickBand, screenBox } from "./dyn-helpers";
import {
  EFFECT_FACTORY_RAW_AT,
  FACTORY_RAW_BY_PARAM,
  PROCESSING_FACTORY_TEXT,
} from "../src/core/control/processing-factory.test-util";
import { chooseOption } from "./choose-option";
import { selectWire } from "./graph-helpers";
import { en } from "../src/i18n/en";
import { ja } from "../src/i18n/ja";

// External MIDI control is desktop-only (isTauri gate), so these tests stub the
// Tauri IPC bridge before the app boots: invoke() answers the boot-time queries,
// captures the MIDI input channel (so the test can push messages into the app),
// and records outgoing midi_send bytes (so feedback is observable). Each command is
// recorded when it is sent and answered on a later task, through the queue the shared
// stubs settle through, as the shell's IPC answers.
//
// MIDI control is a second OS window, which is a second PAGE here. The stub is
// installed on the context rather than the page so both get it, and the relay the
// Rust side provides between the two webviews is faked over a BroadcastChannel —
// which, like the real relay, never delivers a message back to its sender.

declare global {
  interface Window {
    __midiTest: {
      inChannel: { onmessage: (batch: Array<{ bytes: number[] }>) => void } | null;
      inputPort: string | null;
      outputPort: string | null;
      sent: number[][];
      /** Set once open_midi_window is invoked, so the menu entry is observable. */
      windowOpened: boolean;
      /** How long `midi_open_ports` holds its answer before delivering it. */
      openPortsDelayMs: number;
      /** How many held answers have actually been delivered. A test that opens a port
       *  "inside the round trip" has to show the trip had not ended yet; a clock cannot
       *  show it, and if the trip ended first the race is simply absent and every
       *  assertion after it passes for the wrong reason. */
      openPortsAnswered: number;
    };
  }
}

const strip = (page: Page, name: string) => page.locator(".con-strip", { has: page.getByText(name, { exact: true }) });

/** A tuning screen's parameter row, by the label it prints. */
const screenRow = (page: Page, label: string) =>
  screenBox(page)
    .locator(".prefs-row")
    .filter({ has: page.getByText(label, { exact: true }) });

/** The strip's set-level readout cell (not the live-meter cell). */
const readLevel = (page: Page, name: string) => strip(page, name).locator(".con-readout .rd:not(.mtr) .rv");

/** Push raw MIDI messages into the app through the captured input channel. */
const sendMidi = (page: Page, ...msgs: number[][]) =>
  page.evaluate((list) => {
    window.__midiTest.inChannel!.onmessage(list.map((bytes) => ({ bytes })));
  }, msgs);

/** Wait page-side for the NEXT feedback message (the caller having cleared `sent`) and
 *  echo it straight back in, in the same task — no driver round trip, so it lands inside
 *  the engine's guard window the way a reflecting transport's does. Answers with the
 *  bytes it echoed, so a case can drive the same message again as a real press without
 *  assuming which value the surface was showing. */
const echoNextFeedback = (page: Page): Promise<number[]> =>
  page.evaluate(async () => {
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      const last = window.__midiTest.sent.at(-1);
      if (last) {
        window.__midiTest.inChannel!.onmessage([{ bytes: last }]);
        return last;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("no feedback went out");
  });

/** Open the MIDI control window from the Device menu and attach to it. The shell
 *  command is stubbed, so the second page is opened here — the app's own state
 *  reaches it over the faked relay exactly as it would over the real one. */
const openMidiWindow = async (page: Page): Promise<Page> => {
  await page.click("#btn-device");
  await page.click("#btn-midi");
  await expect.poll(() => page.evaluate(() => window.__midiTest.windowOpened)).toBe(true);
  const win = await page.context().newPage();
  await win.goto("/midi.html");
  await expect(win.locator("#midi-window")).toBeVisible();
  // The window asks for state on boot; nothing it shows is its own.
  await expect(win.locator(".mw-title")).toHaveText("MIDI CONTROL");
  return win;
};

/** Wait until the window offers the stub's input ports, which it does once the refresh that
 *  lists them has been answered. */
const portsListed = (win: Page) => expect(win.locator(".mw-in option")).toHaveCount(3); // None + Stub In + Broken In

const pickInputPort = async (page: Page, win: Page) => {
  await portsListed(win);
  await chooseOption(win.locator(".mw-in"), "Stub In");
  await expect.poll(() => page.evaluate(() => window.__midiTest.inputPort)).toBe("Stub In");
};

const pickOutputPort = async (page: Page, win: Page) => {
  await chooseOption(win.locator(".mw-out"), "Stub Out");
  await expect.poll(() => page.evaluate(() => window.__midiTest.outputPort)).toBe("Stub Out");
};

const setLearn = async (page: Page, win: Page, on: boolean) => {
  const btn = win.locator(".mw-learnbtn");
  if ((await btn.getAttribute("aria-pressed")) !== String(on)) await btn.click();
  if (on) await expect(page.locator("#console-host")).toHaveClass(/midi-learn/);
  // The window holds none of this state: the click only sends an intent, and the
  // button flips when the answering push has been rendered. That render replaces
  // the whole body, so every node resolved before it is detached — and a later
  // measurement that lands on one reads as an element with no layout box. Waiting
  // for the flip is what orders the two.
  await expect(btn).toHaveAttribute("aria-pressed", String(on));
};

/** Learn one binding: arm a control (a locator inside the app window), then move
 *  the given MIDI control (two messages settle a plain CC without the flush timer). */
const learnBinding = async (page: Page, win: Page, arm: () => Promise<void>, ...msgs: number[][]) => {
  await setLearn(page, win, true);
  await arm();
  await sendMidi(page, ...msgs);
};

/** One assignment row in the MIDI window's table. */
const mapRow = (win: Page, control: string) => win.locator(`.mw-list tr[data-control="${control}"]`);

/** Every control that must be unusable while a destructive run holds the device link
 *  (the self-test entry is not here — it is that run's own cancel). */
const LOCKED_UNDER_A_RUN = [
  "#btn-live",
  "#btn-fetch",
  "#btn-write",
  "#btn-compare",
  "#btn-device-setup",
  "#btn-open-settings",
  "#follow-usb",
  "#rate-picker",
];

/** The Live-sync registrations the shared stub answers, and what the stub answers at an address
 *  nothing wrote where the control package refuses 0 and at a string nothing wrote: the factory
 *  raws, and the SSMCS preset's factory text. */
const STUB = {
  extra: LIVE_COMMANDS,
  factory: FACTORY_RAW_BY_PARAM,
  factoryAt: EFFECT_FACTORY_RAW_AT,
  factoryText: PROCESSING_FACTORY_TEXT,
};
type Stub = {
  extra: Record<string, unknown>;
  factory: Record<number, number>;
  factoryAt: Record<string, number>;
  factoryText: Record<number, string>;
};

test.beforeEach(async ({ page }) => {
  // The Live-sync registrations are taken from the shared stub rather than copied,
  // so this stub cannot fall behind what a session actually asks the shell for.
  await page.context().addInitScript(installAnswerQueue);
  await page.context().addInitScript(installPackageCalls);
  await page.context().addInitScript(({ extra, factory, factoryAt, factoryText }: Stub) => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
    localStorage.setItem("urx-model", "URX44V");
    localStorage.setItem("urx-disclaimer-accepted", "1"); // skip the consent gate
    const state: Window["__midiTest"] = {
      inChannel: null,
      inputPort: null,
      outputPort: null,
      sent: [],
      windowOpened: false,
      openPortsDelayMs: 0,
      openPortsAnswered: 0,
    };
    window.__midiTest = state;
    class Channel {
      onmessage: (data: unknown) => void = () => {};
    }
    // What the vd stub below has been written, by parameter instance.
    // STREAMING's source (705 / 706) starts on the factory STEREO as tagged port refs: 0 is a
    // channel's slot, which its list does not offer.
    const written = new Map<string, number>([
      ["705/0/0", 0x80000100],
      ["706/0/0", 0x80000101],
    ]);
    // The UI relay: each side registers a receiver, and a post reaches the other
    // page only (BroadcastChannel does not echo to its sender, and neither does
    // the Rust relay it stands in for).
    let toMain: Channel | null = null;
    let toWindow: Channel | null = null;
    const relay = new BroadcastChannel("urx-midi-ui");
    relay.onmessage = (e: MessageEvent<{ dir: string; payload: string }>) => {
      if (e.data.dir === "main") toMain?.onmessage(e.data.payload);
      else toWindow?.onmessage(e.data.payload);
    };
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
          // The "Broken" ports refuse to open (a WinMM-style exclusive port
          // already held by another app), for the failed-open UI tests.
          case "midi_list_inputs":
            return Promise.resolve(["Stub In", "Broken In"]);
          case "midi_list_outputs":
            return Promise.resolve(["Stub Out", "Broken Out"]);
          // What the shell actually holds. The app checks its own idea of the
          // chosen ports against this on every refresh, so a test can close a
          // port "from the shell" the way the page-load teardown once did.
          case "midi_open_ports": {
            // The answer describes the moment it is taken, and the app receives it
            // later: `openPortsDelayMs` holds it before it joins the queue, so a test can
            // let a port be opened inside the round trip and see whether the stale answer
            // wins. Zero by default, which leaves the queue's own later task.
            const answer: [string | null, string | null] = [state.inputPort, state.outputPort];
            return new Promise((r) => setTimeout(() => r(answer), state.openPortsDelayMs));
          }
          case "midi_open_input":
            if (args.port === "Broken In") return Promise.reject(new Error("port busy"));
            state.inChannel = args.channel as Window["__midiTest"]["inChannel"];
            state.inputPort = args.port as string;
            return Promise.resolve();
          case "midi_close_input":
            state.inChannel = null;
            state.inputPort = null;
            return Promise.resolve();
          case "midi_open_output":
            if (args.port === "Broken Out") return Promise.reject(new Error("port busy"));
            state.outputPort = args.port as string;
            return Promise.resolve();
          case "midi_close_output":
            state.outputPort = null;
            return Promise.resolve();
          case "midi_send":
            state.sent.push(args.bytes as number[]);
            return Promise.resolve();
          // The window itself is opened by the test (Playwright drives the second
          // page); the shell command only has to succeed and be observable.
          // The shell owns the window's existence, which is why it survives a
          // reload of THIS page: localStorage stands in for that, so
          // midi_window_open can still answer "there is a window".
          case "open_midi_window":
            state.windowOpened = true;
            localStorage.setItem("urx-test-midiwin", "1");
            return Promise.resolve();
          case "close_midi_window":
            localStorage.removeItem("urx-test-midiwin");
            return Promise.resolve();
          case "focus_midi_window":
            return Promise.resolve();
          case "midi_window_open":
            return Promise.resolve(!!localStorage.getItem("urx-test-midiwin"));
          case "midi_ui_attach_main":
            toMain = args.channel as Channel;
            return Promise.resolve();
          case "midi_ui_attach_window":
            toWindow = args.channel as Channel;
            return Promise.resolve();
          case "midi_ui_to_main":
            // The window going away is the shell's business too: once it is
            // destroyed, get_webview_window answers None. Modelling that is what
            // makes "reopen after a reload" and "still open across a reload" two
            // different situations here, as they are in the app.
            if (String(args.payload).includes('"closed"')) localStorage.removeItem("urx-test-midiwin");
            relay.postMessage({ dir: "main", payload: args.payload });
            return Promise.resolve();
          case "midi_ui_to_window":
            relay.postMessage({ dir: "window", payload: args.payload });
            return Promise.resolve();
          // Minimal vd surface for the fetch feedback test: a matching device with
          // no firmware gate, every parameter read answering 0 (CH levels = 0.0 dB) but
          // STREAMING's source (`written` above).
          case "vd_connect":
            // Held open while the flag is set, and failed the moment it is cleared. A
            // self-test is minutes of round-trips against real hardware and cannot be
            // played out here; holding it at its first await is what makes the window
            // it keeps open observable, and releasing it is what shows the window ends.
            if (localStorage.getItem("urx-test-vd-hold")) {
              return new Promise((_resolve, reject) => {
                const tick = setInterval(() => {
                  if (localStorage.getItem("urx-test-vd-hold")) return;
                  clearInterval(tick);
                  reject(new Error("link lost"));
                }, 20);
              });
            }
            return Promise.resolve({ model: "URX44V", label: "Stub URX", firmware: "", epoch: 1 });
          case "vd_disconnect":
            return Promise.resolve();
          // A write is readable afterwards, the way main.test-util's device stub is:
          // feedback needs a live session to flow at all now, and inside one an edit
          // writes and the follow layer reads back. Answering 0 to that read would
          // undo every edit these cases make — the converge would report the value it
          // just wrote as refused and put the old one back.
          case "vd_get":
            // A stereo channel's Rec Point is PRE EQ or PRE FADER on the unit, and the control
            // package reads 0 there as an invalid response: unwritten, it answers PRE FADER. A
            // processing address whose 0 the package refuses answers its factory raw, and an FX
            // array slot its factory type's (`STUB`).
            return Promise.resolve(
              written.get(`${args.paramId}/${args.x}/${args.y}`) ??
                (Number(args.paramId) === 264
                  ? 4
                  : (factoryAt[`${args.paramId}:${args.x}:${args.y}`] ?? factory[Number(args.paramId)] ?? 0)),
            );
          case "vd_set":
            written.set(`${args.paramId}/${args.x}/${args.y}`, args.value as number);
            return Promise.resolve();
          case "vd_set_str":
            return Promise.resolve();
          case "vd_get_str":
            return Promise.resolve(factoryText[Number(args?.paramId)] ?? "");
          case "plugin:dialog|message":
            return Promise.resolve("Ok"); // confirm dialogs (discard edits): proceed
          default:
            return cmd in extra
              ? Promise.resolve(extra[cmd])
              : Promise.reject(new Error(`stub: unhandled command ${cmd}`));
        }
      },
    };
    // The switch above records and answers a command when it is sent; the answer itself
    // settles through the queue.
    const answer = internals.invoke;
    internals.invoke = (cmd, args) => {
      const settled = window.__urxAnswerLater(cmd, answer(cmd, args));
      // Counted as the answer reaches the app, ahead of the app's own continuation.
      if (cmd === "midi_open_ports")
        settled.then(
          () => state.openPortsAnswered++,
          () => {},
        );
      return settled;
    };
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = internals;
  }, STUB);
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-view-console");
  await expect(page.locator("#console-host")).toBeVisible();
});

test("MIDI control is available with experimental mode off; only the self-test is gated", async ({ page }) => {
  // The beforeEach stub starts the page with experimental mode off, so opening
  // the Device menu surfaces MIDI as a first-class entry while the self-test
  // (still behind the mode) stays hidden.
  await page.click("#btn-device");
  await expect(page.locator("#btn-fetch")).toBeVisible(); // the menu itself is open
  await expect(page.locator("#btn-midi")).toBeVisible();
  // A start with the mode off answers the headless launch flags once its gate has decided,
  // which is where a start with it on reveals the self-test.
  await untilAnswered(page, "self_test_requested");
  await expect(page.locator("#btn-selftest")).toBeHidden();
});

test("this spec's stub answers each command on a later task, in the order asked", async ({ page }) => {
  const cmds = ["midi_list_inputs", "stub_unknown_command", "midi_window_open"];
  expect(await answerTimingOf(page, cmds)).toEqual({ inSendingTask: [], order: cmds });
});

// Learn mode's marks are state graphics on the panel, so each reads at 3:1 there in the
// light theme too: the dashed ring on an armable control, the armed ring and the dot on a
// control that is already bound, all in the accent's ink. Reduced motion holds the armed
// ring still, so the one colour it has is the one measured.
// The MIDI window's own buttons take the app's focus rings: amber on Learn and on a row's remove
// button, and the white ring with its halo on a lit Learn, where amber would vanish.
test("the MIDI window's Learn and remove buttons take the app's focus rings", async ({ page }) => {
  await page.click("#btn-view-console");
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);
  const fader = strip(page, "CH 1").locator(".con-fader");
  await fader.click();
  await sendMidi(page, [0xb0, 7, 100], [0xb0, 7, 101]);
  await expect(fader).toHaveClass(/\bmidi-mapped\b/);
  const ring = async (el: Locator) => {
    await win.keyboard.press("Shift");
    await el.focus();
    return el.evaluate((e) => ({ fv: e.matches(":focus-visible"), color: getComputedStyle(e).outlineColor }));
  };
  const amber = await colorToken(win, "--led");
  const learn = win.locator(".mw-learnbtn");
  await expect(learn).toHaveAttribute("aria-pressed", "true");
  expect(await ring(learn)).toEqual({ fv: true, color: "rgb(255, 255, 255)" });
  await setLearn(page, win, false);
  await expect(learn).toHaveAttribute("aria-pressed", "false");
  expect(await ring(learn)).toEqual({ fv: true, color: amber });
  expect(await ring(win.locator(".mw-del").first())).toEqual({ fv: true, color: amber });
});

test("learn mode's rings and dot read on the light panel", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("urx-theme", "light"));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await page.click("#btn-view-console");
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const panel = await colorToken(page, "--panel");
  const fader = strip(page, "CH 1").locator(".con-fader");
  const ring = () => fader.evaluate((el) => getComputedStyle(el).outlineColor);
  await setLearn(page, win, true);
  await expect(fader).toHaveClass(/\bmidi-target\b/);
  expect(await contrastRatio(page, await ring(), panel), "an armable control's ring").toBeGreaterThanOrEqual(3);
  await fader.click();
  await expect(fader).toHaveClass(/\bmidi-armed\b/);
  expect(await contrastRatio(page, await ring(), panel), "the armed ring").toBeGreaterThanOrEqual(3);
  await sendMidi(page, [0xb0, 7, 100], [0xb0, 7, 101]);
  await expect(fader).toHaveClass(/\bmidi-mapped\b/);
  const dot = await fader.evaluate((el) => getComputedStyle(el, "::before").backgroundColor);
  expect(dot).toBe(await colorToken(page, "--led-ink"));
  expect(await contrastRatio(page, dot, panel), "the bound dot").toBeGreaterThanOrEqual(3);
});

// Every intent comes back as a state push that repaints the window. Keyboard focus stays on
// the control the operator used, and the status line stays the one live region.
test("the MIDI window keeps keyboard focus and its status line across a state push", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await win.locator(".mw-status").evaluate((node) => node.setAttribute("data-probe", "kept"));

  const learn = win.locator(".mw-learnbtn");
  await learn.focus();
  await win.keyboard.press("Space");
  await expect(learn).toHaveAttribute("aria-pressed", "true");
  await expect(learn).toBeFocused();
  await win.keyboard.press("Space"); // lands only because focus came back to the button
  await expect(learn).toHaveAttribute("aria-pressed", "false");
  await expect(learn).toBeFocused();

  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  await expect(win.locator(".mw-status")).toContainText("Assigned");
  await expect(win.locator('.mw-status[data-probe="kept"]')).toHaveCount(1);

  const mode = mapRow(win, "ch1/level").locator(".mw-mode");
  await chooseOption(mode, "pickup");
  await expect(mode).toHaveValue("pickup");
  await expect(mode).toBeFocused();
});

// The armed ring is a picture: what it means — this control's keys now arm rather than
// edit — is said on the main window's status line, whose live region announces it.
test("learn on, the armed control and learn off are said on the main status line", async ({ page }) => {
  const win = await openMidiWindow(page);
  const status = page.locator("#statusbar");
  const said = page.locator("#statusbar-said");
  await expect(said).toHaveAttribute("role", "status");
  await setLearn(page, win, true);
  await expect(status).toHaveText("Click a control on the console or a tuning screen to arm it for binding.");
  await strip(page, "CH 1").locator(".con-fader").click();
  await expect(status).toHaveText("Move a MIDI control to bind CH 1 · Level…");
  await expect(said).toHaveText("Move a MIDI control to bind C H 1 dot Level…");
  await expect(said, "the region is named by the text it holds").toHaveAccessibleName(
    "Move a MIDI control to bind C H 1 dot Level…",
  );
  await setLearn(page, win, false);
  await expect(status).toHaveText("Learn is off: the console and the tuning screens edit again.");
});

// The hint beside LEARN changes wording with the learn state, and at the width the window
// opens at each wording wraps to its own number of lines. The hint keeps the height of the
// tallest one, so turning learn on, arming a control and turning learn off move nothing below.
for (const lang of ["en", "ja"] as const) {
  test(`the learn hint keeps one height through idle, learn and armed (${lang}) @webkit`, async ({ page }) => {
    const win = await openMidiWindow(page);
    if (lang === "ja") {
      await page.click("#btn-prefs");
      await chooseOption(page.locator("#prefs-lang"), "ja");
      await page.keyboard.press("Escape");
      await expect(page.locator("#prefs-modal")).toBeHidden();
      await expect(win.locator(".mw-title")).toHaveText(ja.midi.title);
    }
    // The inner size the shell opens the window at (src-tauri/src/midiwin.rs).
    await win.setViewportSize({ width: 440, height: 620 });
    const hint = win.locator(".mw-hint");
    const below = win.locator(".mw-sec").nth(2);
    // One wording is painted at a time, and it is the one the state calls for. A wording whose
    // spoken form differs prints in a part hidden from assistive technology.
    const painted = hint.locator(":scope > *").filter({ visible: true });
    const printed = (): Promise<string | null> =>
      painted.evaluate((l) => (l.querySelector(":scope > [aria-hidden='true']") ?? l).textContent);
    const read = async (wording: string): Promise<{ hint: number; below: number }> => {
      await expect(painted).toHaveCount(1);
      await expect.poll(printed).toBe(wording);
      return { hint: (await hint.boundingBox())!.height, below: (await below.boundingBox())!.y };
    };
    const m = (lang === "ja" ? ja : en).midi;
    const idle = await read(m.hintIdle);
    await setLearn(page, win, true);
    const learn = await read(m.hintLearn);
    await strip(page, "CH 1").locator(".con-fader").click();
    const armed = await read(m.hintArmed(`CH 1 · ${m.param.level}`));
    await expect(painted.locator(":scope > .sr-only")).toHaveText(
      m.hintArmed(`C H 1 ${lang === "ja" ? ja.speech.dot : en.speech.dot} ${m.param.level}`),
    );
    await setLearn(page, win, false);
    const back = await read(m.hintIdle);
    expect({ learn, armed, back }).toEqual({ learn: idle, armed: idle, back: idle });
  });
}

test("closing the MIDI window drops learn mode", async ({ page }) => {
  const win = await openMidiWindow(page);
  await setLearn(page, win, true);
  await expect(page.locator("#console-host")).toHaveClass(/midi-learn/);
  // The window is an OS window: it goes away with its own chrome, and the app has
  // to hear about it — a learn left armed would swallow the next console click.
  await win.close();
  await expect(page.locator("#console-host")).not.toHaveClass(/midi-learn/);
});

test("a click on a console control arms instead of editing while learn is on", async ({ page }) => {
  const win = await openMidiWindow(page);
  const before = await readLevel(page, "CH 1").textContent();
  await setLearn(page, win, true);
  await strip(page, "CH 1").locator(".con-fader").click();
  // Armed, not moved: the window names what it is waiting for.
  await expect(win.locator(".mw-hint")).toContainText("CH 1 · Level");
  expect(await readLevel(page, "CH 1").textContent()).toBe(before);
});

test("learn binds a CC to a fader and incoming CC moves it", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  // The binding lands in the assignment list, keyed by the console wording.
  const row = mapRow(win, "ch1/level");
  await expect(row).toBeVisible();
  await expect(row).toContainText("CH 1 · Level");
  await expect(row).toContainText("CH 1 CC 7");
  // The name cell ellipsizes long labels; the title carries the full wording.
  // It sits on the printed part, under the pointer — on the cell VoiceOver would read it too.
  await expect(row.locator(".mw-ctl > [aria-hidden='true']")).toHaveAttribute("title", "CH 1 · Level");
  await expect(row.locator(".mw-ctl")).not.toHaveAttribute("title");
  const hovered = await row.locator(".mw-ctl > [aria-hidden='true']").evaluate((shown) => {
    const r = shown.getBoundingClientRect();
    return document
      .elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      ?.closest("[title]")
      ?.getAttribute("title");
  });
  expect(hovered).toBe("CH 1 · Level");
  // Learn stays on for the next binding; the mapped control shows its dot.
  await expect(strip(page, "CH 1").locator(".con-fader")).toHaveClass(/midi-mapped/);
  await setLearn(page, win, false);

  await sendMidi(page, [0xb0, 7, 127]);
  await expect(readLevel(page, "CH 1")).toHaveText("10.00");
  await sendMidi(page, [0xb0, 7, 0]);
  await expect(readLevel(page, "CH 1")).toHaveText("-∞");
});

test("a running self-test freezes incoming MIDI, and releases it when the run ends", async ({ page }) => {
  // The self-test perturbs the unit and then verifies address by address that it
  // holds what was written, so a controller move landing inside that window is
  // reported as a write the device refused. It owns its own connection, which is why
  // nothing about the app's own session state can stand in for this latch.
  // Experimental mode is read at the page's start, so the row is stored on and the page started again.
  await page.evaluate(() => localStorage.setItem("urx-settings", JSON.stringify({ experimental: true })));
  await page.reload();
  await expect(page.locator("#console-host")).toBeVisible();

  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  await setLearn(page, win, false);
  await sendMidi(page, [0xb0, 7, 127]);
  await expect(readLevel(page, "CH 1")).toHaveText("10.00");

  // Start a run and hold it at its connect (see the vd_connect case in the stub).
  await page.evaluate(() => localStorage.setItem("urx-test-vd-hold", "1"));
  await page.click("#btn-device");
  await page.click("#btn-selftest"); // its confirm is answered Ok by the stub
  await expect(page.locator("#statusbar")).toContainText("Running device self-test");

  // The refusal is what orders this: asserting the level alone would be satisfied by
  // its first sample, taken before the message had been decoded at all.
  await sendMidi(page, [0xb0, 7, 0]);
  await expect(page.locator("#statusbar")).toContainText("incoming MIDI is ignored");
  await expect(readLevel(page, "CH 1")).toHaveText("10.00");

  // Everything that would take the connection away is locked for the same window —
  // the shell has one slot, so a second connect does not run beside the run, it
  // replaces it. Follow USB is here too: a live SESSION lends it the session's link,
  // but a run does not, so its handler would open one. The self-test entry stays
  // live because it IS the cancel.
  for (const id of LOCKED_UNDER_A_RUN) await expect(page.locator(id)).toBeDisabled();
  await expect(page.locator("#btn-selftest")).toBeEnabled();

  // Release the connect: the run fails, and the window it held closes with it.
  await page.evaluate(() => localStorage.removeItem("urx-test-vd-hold"));
  await expect(page.locator("#btn-selftest")).toHaveText("Self-test (experimental)"); // over, not cancelling
  for (const id of LOCKED_UNDER_A_RUN) await expect(page.locator(id)).toBeEnabled();
  await sendMidi(page, [0xb0, 7, 0]);
  await expect(readLevel(page, "CH 1")).toHaveText("-∞");
});

test("an action already holding the link locks the self-test, not the other way round", async ({ page }) => {
  // The mirror of the case above, and the order that used to be open: the lock was
  // applied by whoever started LAST, so a self-test begun during a Fetch or a
  // Live-sync readback took the connection off it — and, when that live start then
  // completed, disabled both its own cancel and the toggle that would have stopped
  // the session.
  await page.evaluate(() => {
    localStorage.setItem("urx-settings", JSON.stringify({ experimental: true }));
    localStorage.setItem("urx-test-vd-hold", "1");
  });
  await page.reload();
  await expect(page.locator("#console-host")).toBeVisible();

  await page.click("#btn-device");
  await page.click("#btn-fetch"); // holds at its connect, exactly as a real read holds for seconds
  await expect(page.locator("#statusbar")).toContainText("Connecting");

  // Fetch keeps its own entry (it is its cancel) and every other holder is refused.
  await expect(page.locator("#btn-fetch")).toBeEnabled();
  for (const id of ["#btn-selftest", "#btn-live", "#btn-write", "#btn-compare", "#follow-usb"]) {
    await expect(page.locator(id)).toBeDisabled();
  }

  await page.evaluate(() => localStorage.removeItem("urx-test-vd-hold"));
  await expect(page.locator("#btn-selftest")).toBeEnabled();
  await expect(page.locator("#btn-live")).toBeEnabled();
});

test("one physical control can gang several console controls", async ({ page }) => {
  // Assigning the same MIDI control to a second console control links them: one
  // CC drives both at once, and the later row is tagged as linked to the first
  // (which owns the feedback). Saves learning every send source individually.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 2").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  await setLearn(page, win, false);

  const head = mapRow(win, "ch1/level");
  const member = mapRow(win, "ch2/level");
  // The head shows the shared MIDI address ("CH 1 CC 7" = MIDI channel 1, CC 7);
  // the member drops the repeated address for a "Linked" marker and is grouped
  // under the head (the .linked row class rails + indents it).
  await expect(head).toContainText("CH 1 · Level");
  await expect(head).toContainText("CH 1 CC 7");
  await expect(head).not.toHaveClass(/\blinked\b/);
  await expect(member).toContainText("CH 2 · Level");
  await expect(member).toHaveClass(/\blinked\b/);
  await expect(member.locator(".mw-addr, .mw-linked")).toHaveText("Linked");
  await expect(member).not.toContainText("CC 7"); // no repeated code address
  // The rail is a fill, which a Windows contrast theme forces to the background; there
  // it becomes an edge of the same place.
  await win.emulateMedia({ forcedColors: "active" });
  const rail = await member
    .locator("td")
    .first()
    .evaluate((td) => {
      const s = getComputedStyle(td, "::before");
      return { edge: s.borderLeftStyle, fill: s.backgroundColor };
    });
  expect(rail.edge).toBe("solid");
  expect(rail.fill).toMatch(/, 0\)$|^transparent$/);
  await win.emulateMedia({ forcedColors: "none" });
  // The reported bug: the marker must not shift the mode/behavior select column.
  // Head and member selects stay left-aligned.
  const headSel = await head.locator(".mw-mode, .mw-btn").boundingBox();
  const memberSel = await member.locator(".mw-mode, .mw-btn").boundingBox();
  expect(memberSel!.x).toBeCloseTo(headSel!.x, 0);

  // One incoming CC moves both faders together.
  await sendMidi(page, [0xb0, 7, 127]);
  await expect(readLevel(page, "CH 1")).toHaveText("10.00");
  await expect(readLevel(page, "CH 2")).toHaveText("10.00");
  await sendMidi(page, [0xb0, 7, 0]);
  await expect(readLevel(page, "CH 1")).toHaveText("-∞");
  await expect(readLevel(page, "CH 2")).toHaveText("-∞");
});

// A gang holds one kind of control: a fader learned onto the MIDI control a MUTE chip is
// bound to is refused, on both status lines, and the list stays as it was.
test("a fader cannot join the MIDI control a switch is bound to", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const muteChip = () => strip(page, "CH 1").locator(".con-chip", { hasText: "MUTE" });
  await learnBinding(page, win, () => muteChip().click(), [0xb0, 20, 127], [0xb0, 20, 127]);
  await expect(mapRow(win, "ch1/mute")).toContainText("CH 1 CC 20");
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 20, 100],
    [0xb0, 20, 101],
  );
  await expect(win.locator(".mw-status")).toContainText("Not assigned: CH 1 CC 20");
  await expect(page.locator("#statusbar")).toContainText("Not assigned: CH 1 CC 20");
  await expect(mapRow(win, "ch1/level")).toHaveCount(0);
  await expect(win.locator(".mw-list tbody tr")).toHaveCount(1);
  // Nothing is left armed: the next click arms afresh.
  await expect(strip(page, "CH 1").locator(".con-fader")).not.toHaveClass(/\bmidi-armed\b/);
});

// A gang saved before that rule existed can still mix the two kinds. Its fader row offers no
// take-in mode — Absolute is the one a fader works in behind a switch — while the switch keeps
// its button behaviour and a fader on a MIDI control of its own keeps the select.
test("the MIDI window offers no take-in mode on a fader that shares a switch's MIDI control", async ({ page }) => {
  await page.addInitScript(() => {
    const cc = (controller: number) => ({ type: "cc", channel: 0, controller });
    const URX44V = [
      { control: "ch1/mute", addr: cc(20), mode: "pickup" },
      { control: "ch2/level", addr: cc(20), mode: "pickup" },
      { control: "ch3/level", addr: cc(21), mode: "pickup" },
    ];
    localStorage.setItem("urx-midi", JSON.stringify({ models: { URX44V } }));
  });
  await page.reload();
  const win = await openMidiWindow(page);
  await expect(mapRow(win, "ch2/level")).toHaveClass(/\blinked\b/);
  await expect(mapRow(win, "ch2/level").locator(".mw-mode, .mw-btn")).toHaveCount(0);
  await expect(mapRow(win, "ch1/mute").locator(".mw-btn")).toHaveCount(1);
  await expect(mapRow(win, "ch3/level").locator(".mw-mode")).toHaveValue("pickup");
});

// An insert effect's switch is a control only while its strip holds an effect, so a gang
// saved with one beside a fader is no mix of kinds until an effect is chosen. Choosing one
// makes it one, and it is set to Absolute and said then, as a load does.
test("choosing an insert effect sets a fader ganged with its switch to Absolute", async ({ page }) => {
  await page.addInitScript(() => {
    const addr = { type: "cc", channel: 0, controller: 22 };
    const URX44V = [
      { control: "ch1/insertFxOn", addr, mode: "pickup" },
      { control: "ch3/level", addr, mode: "pickup" },
    ];
    localStorage.setItem("urx-midi", JSON.stringify({ models: { URX44V } }));
  });
  await page.reload();
  await page.click("#btn-view-console");
  const win = await openMidiWindow(page);
  await expect(mapRow(win, "ch3/level").locator(".mw-mode")).toHaveValue("pickup");

  await strip(page, "CH 1").locator(".con-ifxopen").click();
  await page.locator(".con-ifxpop .irow", { hasText: "Clean" }).first().click();
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();
  const said = "Take-in mode set to Absolute on CH 1 CC 22";
  await expect(win.locator(".mw-status")).toContainText(said);
  await expect(page.locator("#statusbar")).toContainText(said);
  await expect(mapRow(win, "ch3/level").locator(".mw-mode, .mw-btn")).toHaveCount(0);
});

test("learn binds a note to MUTE and note-on toggles it", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const muteChip = () => strip(page, "CH 1").locator(".con-chip", { hasText: "MUTE" });
  await learnBinding(page, win, () => muteChip().click(), [0x90, 60, 127]); // a note binds on its first message
  await expect(mapRow(win, "ch1/mute")).toContainText("CH 1 NOTE 60");
  await setLearn(page, win, false);

  await expect(muteChip()).not.toHaveClass(/\bon\b/);
  await sendMidi(page, [0x90, 60, 127]);
  await expect(muteChip()).toHaveClass(/\bon\b/); // highlighted = muted
  await sendMidi(page, [0x80, 60, 0], [0x90, 60, 127]); // release, press again
  await expect(muteChip()).not.toHaveClass(/\bon\b/);
});

test("learn binds STREAMING's DELAY chip and TIME knob, and incoming MIDI drives both", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const strm = strip(page, "STREAMING");
  const delay = () => strm.getByRole("button", { name: "DELAY", exact: true });
  const time = () => strm.locator(".con-knob[aria-label='TIME']");
  await learnBinding(page, win, () => delay().click(), [0x90, 64, 127]);
  await expect(mapRow(win, "bus.stream/delayOn")).toContainText("STREAMING · DELAY");
  await learnBinding(page, win, () => time().click(), [0xb0, 21, 100], [0xb0, 21, 101]);
  await expect(mapRow(win, "bus.stream/delayTime")).toContainText("STREAMING · Delay Time");
  await setLearn(page, win, false);

  await expect(delay()).toHaveAttribute("aria-pressed", "false"); // delay off at the factory
  await sendMidi(page, [0x90, 64, 127]);
  await expect(delay()).toHaveAttribute("aria-pressed", "true");
  await sendMidi(page, [0xb0, 21, 127]);
  await expect(time()).toHaveAttribute("aria-valuenow", "1000");
  await sendMidi(page, [0xb0, 21, 0]);
  await expect(time()).toHaveAttribute("aria-valuenow", "1");
});

test("an incoming DUCKER toggle repaints the parent strip's chip in place", async ({ page }) => {
  // Regression: the ducker is a node hung under its stereo channel, so it has no
  // strip of its own — its DUCKER chip lives on the parent strip. A MIDI edit
  // records the ducker node as dirty, and refreshStrip must retarget that to the
  // parent strip; otherwise the refs lookup misses and the chip stays stale until
  // a full re-render (switching GRAPH ↔ CONSOLE), which is exactly the reported bug.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const duckChip = () => strip(page, "CH 5/6").getByRole("button", { name: "DUCKER", exact: true });
  await learnBinding(page, win, () => duckChip().click(), [0x90, 62, 127]); // a note binds on its first message
  const duckRow = mapRow(win, "out.ducker1/duckerOn");
  await expect(duckRow).toContainText("CH 1 NOTE 62");
  // A hung ducker names its parent channel (not the bare "Ducker"), so the
  // assignment says which channel the ducker belongs to.
  await expect(duckRow.locator(".mw-ctl > [aria-hidden='true']")).toHaveText("CH 5/6 · DUCKER");
  await setLearn(page, win, false);

  // Still in CONSOLE view (no view switch): the chip must flip in place.
  await expect(duckChip()).not.toHaveClass(/\bon\b/);
  await sendMidi(page, [0x90, 62, 127]);
  await expect(duckChip()).toHaveClass(/\bon\b/);
  await sendMidi(page, [0x80, 62, 0], [0x90, 62, 127]); // release, press again
  await expect(duckChip()).not.toHaveClass(/\bon\b/);
});

test("an incoming DUCKER toggle repaints the inspector's PRE-send note in place", async ({ page }) => {
  // The other half of the case above: the same MIDI edit, read by the panel rather than
  // by a strip. The panel's repaint is scoped to the nodes `inspectorNodes` names, and a
  // ducker is not one the SELECTION names — the wire's source is the host CHANNEL, and
  // the ducker hangs off it as a node of its own.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const duckChip = () => strip(page, "CH 5/6").getByRole("button", { name: "DUCKER", exact: true });
  await learnBinding(page, win, () => duckChip().click(), [0x90, 62, 127]);
  await setLearn(page, win, false);

  // The send the note is about, put on its PRE tap. Selected for the rest of the case —
  // the panel must never change subject, or a note that went away went away with it.
  await page.click("#btn-view-graph");
  await selectWire(page, "ch_5_6:out", "bus.mix1:in");
  const panel = page.locator("#inspector");
  await panel.getByRole("button", { name: "PRE", exact: true }).click();
  const note = panel.getByText(/PRE \(pre-fader\) send taps ahead of it/);
  await expect(note).toHaveCount(0);

  // On, then off, with no click on anything the panel draws in between.
  await sendMidi(page, [0x90, 62, 127]);
  await expect(note).toHaveCount(1);
  await sendMidi(page, [0x80, 62, 0], [0x90, 62, 127]); // release, press again
  await expect(note).toHaveCount(0);
  // Still the same selection, so the note followed the Ducker rather than the panel
  // being rebuilt for something else.
  await expect(panel.getByRole("button", { name: "PRE", exact: true })).toHaveCount(1);
});

test("the SENDS rack controls arm with send-scoped control ids", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const m1 = strip(page, "CH 1").locator(".con-scol", {
    has: page.getByRole("button", { name: "M1", exact: true }),
  });
  // The MIX 1 enable chip reuses the send-scoped mute id (old send-tab mappings work).
  await learnBinding(
    page,
    win,
    () => m1.getByRole("button", { name: "M1", exact: true }).click(),
    [0xb0, 30, 100],
    [0xb0, 30, 101],
  );
  await expect(mapRow(win, "ch1/mute@bus.mix1")).toBeVisible();
  // The MIX 1 PRE button binds the send tap (a new toggle control).
  await learnBinding(page, win, () => m1.locator(".con-slp").click(), [0x90, 61, 127]);
  await expect(mapRow(win, "ch1/tap@bus.mix1")).toBeVisible();
  // The MIX 1 column fader binds the send level.
  await learnBinding(page, win, () => m1.locator(".con-vfad").click(), [0xb0, 31, 100], [0xb0, 31, 101]);
  await expect(mapRow(win, "ch1/level@bus.mix1")).toBeVisible();
  await setLearn(page, win, false);

  // The bound note flips the PRE tap on.
  const pre = m1.locator(".con-slp");
  await expect(pre).toHaveAttribute("aria-pressed", "false");
  await sendMidi(page, [0x90, 61, 127]);
  await expect(pre).toHaveAttribute("aria-pressed", "true");
});

test("the scribble power LED arms the node master (chOn) and a note toggles it", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const power = () => strip(page, "CH 1").locator(".con-power");
  await learnBinding(page, win, () => power().click(), [0x90, 62, 127]);
  await expect(mapRow(win, "ch1/chOn")).toBeVisible();
  await setLearn(page, win, false);

  await expect(power()).toHaveAttribute("aria-pressed", "true"); // CH_ON ships on
  await sendMidi(page, [0x90, 62, 127]);
  await expect(power()).toHaveAttribute("aria-pressed", "false"); // toggled off
});

test("a MIX strip's Pan Link chip arms its switch and a note toggles it", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const link = () => strip(page, "MIX 1").locator('.con-chip[data-ctl="bus.mix1/panLink"]');
  await learnBinding(page, win, () => link().click(), [0x90, 63, 127]);
  const row = mapRow(win, "bus.mix1/panLink");
  await expect(row).toContainText("CH 1 NOTE 63");
  await expect(row.locator(".mw-ctl > [aria-hidden='true']")).toHaveText("MIX 1 · Pan Link");
  await setLearn(page, win, false);

  await expect(link()).not.toHaveClass(/\bon\b/);
  await sendMidi(page, [0x90, 63, 127]);
  await expect(link()).toHaveClass(/\bon\b/);
  await sendMidi(page, [0x80, 63, 0], [0x90, 63, 127]); // release, press again
  await expect(link()).not.toHaveClass(/\bon\b/);
});

// A stereo strip's one Ф arms the id of the side it shows, and its name, which arms nothing,
// still switches that side while learn is on.
test("learn on a stereo strip's Ф binds the side it shows", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const s = strip(page, "CH 5/6");
  await setLearn(page, win, true);
  await s.getByRole("button", { name: "C H 5 slash 6, showing C H 5 (L)", exact: true }).click();
  await expect(s.getByRole("button", { name: "C H 5 slash 6, showing C H 6 (R)", exact: true })).toBeVisible();
  await s.getByRole("button", { name: "Phase", exact: true }).click();
  // Both lines that name the armed control print its caption and announce the sentence's
  // spoken form: the caption by its word, the pair as its halves around the slash's word.
  const heard = "C H 5 slash 6 dot Phase R";
  await expect(page.locator("#statusbar")).toContainText("CH 5/6 · ФR");
  await expect(page.locator("#statusbar-said")).toContainText(heard);
  await expect(win.locator(".mw-hint > :not([aria-hidden]) > .sr-only")).toContainText(heard);
  // No part of a line is announced through a role of its own (Narrator names it after each part).
  await expect(page.locator(".statusbar-row [role='img']")).toHaveCount(0);
  await sendMidi(page, [0x90, 64, 127]);
  await expect(mapRow(win, "ch_5_6/phaseR")).toBeVisible();
  await expect(page.locator("#statusbar")).toContainText("CH 5/6 · ФR");
  await expect(page.locator("#statusbar-said")).toContainText(heard);
  await expect(win.locator(".mw-said")).toContainText(heard);
  await expect(mapRow(win, "ch_5_6/phaseL")).toHaveCount(0);
  // The row prints the caption and reads the word it stands for — as the cell's content, since
  // VoiceOver reads a table cell's content and not its aria-label.
  await expect(mapRow(win, "ch_5_6/phaseR").locator(".mw-ctl > [aria-hidden='true']")).toHaveText("CH 5/6 · ФR");
  await expect(mapRow(win, "ch_5_6/phaseR").locator(".mw-ctl")).not.toHaveAttribute("aria-label");
  await expect(
    mapRow(win, "ch_5_6/phaseR").getByRole("cell", { name: "C H 5 slash 6 dot Phase R", exact: true }),
  ).toBeVisible();
});

test("learn mode ignores a wheel over a fader so a stray scroll never edits it", async ({ page }) => {
  // The console fader/knob wheel handlers bail while learn is active, so scrolling
  // over an armable control neither edits its level nor consumes the arm gesture.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);
  await expect(page.locator("#console-host")).toHaveClass(/midi-learn/);

  const fader = strip(page, "CH 1").locator(".con-fader");
  await expect(readLevel(page, "CH 1")).toHaveText("0.00");
  const box = await fader.boundingBox();
  if (!box) throw new Error("fader has no bounding box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -100); // a wheel notch up — would be +0.4 dB outside learn
  await expect(readLevel(page, "CH 1")).toHaveText("0.00"); // unchanged: learn swallowed it

  // The control is still armable by click, proving the wheel did not consume learn.
  await fader.click();
  await expect(fader).toHaveClass(/midi-armed/);
});

test("edge-mode MUTE flips on every CC press even with no release-to-0 between", async ({ page }) => {
  // Regression for a Stream Deck "Push" button set to send 127 only (no 0 on
  // release): edge mode must flip on every press, not just the first — a
  // rising-edge test would stick after the first press.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const muteChip = () => strip(page, "CH 1").locator(".con-chip", { hasText: "MUTE" });
  await learnBinding(page, win, () => muteChip().click(), [0xb0, 20, 127], [0xb0, 20, 127]);
  await setLearn(page, win, false);
  // Default button behavior is Momentary (edge).
  await expect(mapRow(win, "ch1/mute").locator(".mw-btn")).toHaveValue("edge");

  await expect(muteChip()).not.toHaveClass(/\bon\b/);
  await sendMidi(page, [0xb0, 20, 127]); // press 1
  await expect(muteChip()).toHaveClass(/\bon\b/);
  await sendMidi(page, [0xb0, 20, 127]); // press 2 — same value, no 0 between
  await expect(muteChip()).not.toHaveClass(/\bon\b/);
  await sendMidi(page, [0xb0, 20, 127]); // press 3
  await expect(muteChip()).toHaveClass(/\bon\b/);
});

test("assignment rows form aligned columns whatever each row's option is", async ({ page }) => {
  // A continuous row carries a take-in mode and a toggle row a button behavior —
  // two vocabularies of different widths in one column. The table is what keeps
  // them aligned, so the cells are pinned rather than the controls: a hand-built
  // row (the old flex layout) needed a fixed select width to hold this, and lost
  // it the moment a label grew.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-chip", { hasText: "MUTE" }).click(),
    [0x90, 60, 127],
  );
  await setLearn(page, win, false);

  // Both rows first: the window renders from a relayed state push, and a column
  // measured while the table still holds one row is measuring a different table.
  await expect(win.locator(".mw-list tbody tr")).toHaveCount(2);
  // `boundingBox()` returning null here was this suite's open flake for five
  // occurrences, and it was the learn-off push arriving between a locator's resolve
  // and the measurement built on it: the node measured had been detached by the
  // rebuild, while a fresh query of the same selector kept answering the healthy
  // rect every dump showed. `setLearn` now waits for that push, which is the fix.
  // The dump stays because it is what settled it, and because a null that survives
  // the ordering is a different mechanism and has to say so. The reproduction and
  // the five occurrences are in the project's private notes; read them first.
  const boxOf = async (cell: ReturnType<typeof mapRow>, control: string, what: string) => {
    const box = await cell.boundingBox();
    if (box) return box;
    const dump = await win.evaluate((c) => {
      const tr = document.querySelector(`tr[data-control="${c}"]`);
      const td = tr?.querySelector("td.mw-opt") as HTMLElement | null;
      const host = document.querySelector("#midi-window");
      return {
        hidden: document.hidden,
        visibility: document.visibilityState,
        rows: document.querySelectorAll(".mw-list tbody tr").length,
        row: tr?.outerHTML ?? "(no row)",
        tdRect: td ? JSON.stringify(td.getBoundingClientRect()) : "(no td)",
        tdDisplay: td ? getComputedStyle(td).display : "(no td)",
        hostRect: host ? JSON.stringify(host.getBoundingClientRect()) : "(no host)",
        viewport: `${innerWidth}x${innerHeight}`,
      };
    }, control);
    // And the layer the DOM dump above cannot see. Asked directly, `DOM.getBoxModel`
    // answered a healthy box for the node this selector matches — which is how the
    // null was pinned on the handle rather than on the element: Playwright measures
    // what it resolved, and this resolves again. Keep both readings, since a
    // recurrence is only informative if it shows which of the two moved.
    let boxModel: string;
    try {
      const cdp = await win.context().newCDPSession(win);
      const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
      const { nodeId } = await cdp.send("DOM.querySelector", {
        nodeId: root.nodeId,
        selector: `tr[data-control="${control}"] ${what}`,
      });
      boxModel = nodeId
        ? JSON.stringify(await cdp.send("DOM.getBoxModel", { nodeId }))
        : "(DOM.querySelector matched nothing)";
      await cdp.detach();
    } catch (e) {
      // The throw IS the reading here — the protocol error names why the box is absent.
      boxModel = `threw: ${e instanceof Error ? e.message : String(e)}`;
    }
    throw new Error(`no bounding box for ${what} (${control}): ${JSON.stringify({ ...dump, boxModel })}`);
  };
  const optCell = (control: string) => boxOf(mapRow(win, control).locator("td.mw-opt"), control, "td.mw-opt");
  const delCell = (control: string) => boxOf(mapRow(win, control).locator(".mw-del"), control, ".mw-del");
  const level = await optCell("ch1/level");
  const mute = await optCell("ch1/mute");
  expect(level.x).toBeCloseTo(mute.x, 0);
  expect(level.width).toBeCloseTo(mute.width, 0);
  // And the delete button stays in its own column rather than being pushed by the
  // wider of the two option labels.
  expect((await delCell("ch1/level")).x).toBeCloseTo((await delCell("ch1/mute")).x, 0);
});

test("every assignment row prints its control, address and behavior", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-chip", { hasText: "MUTE" }).click(),
    [0x90, 60, 127],
  );
  await setLearn(page, win, false);

  // The name is not ellipsized away: the window is where the operator reads what
  // is bound to what, so the whole control name is in the cell.
  const level = mapRow(win, "ch1/level");
  await expect(level.locator(".mw-ctl > [aria-hidden='true']")).toHaveText("CH 1 · Level");
  await expect(level.locator(".mw-addr > [aria-hidden='true']")).toHaveText("CH 1 CC 7");
  await expect(level.locator(".mw-mode")).toBeVisible(); // continuous → take-in mode
  const mute = mapRow(win, "ch1/mute");
  await expect(mute.locator(".mw-addr > [aria-hidden='true']")).toHaveText("CH 1 NOTE 60");
  await expect(mute.locator(".mw-btn")).toBeVisible(); // toggle → button behavior
  // The same select repeats down the column, so it announces its own row too.
  await expect(level.locator(".mw-mode")).toHaveAttribute("aria-label", "Take-in mode — C H 1 dot Level");
  await expect(mute.locator(".mw-btn")).toHaveAttribute("aria-label", "Button behavior — C H 1 dot MUTE");
});

test("the behavior column prints a key for the vocabularies the list uses", async ({ page }) => {
  // What a native dropdown cannot say about its own options. The regression ground
  // is the window move, which dropped the panel's hover-revealed card and left the
  // notes in the i18n table with nothing reading them: every select then offered
  // Momentary / Toggle with no way to find out what either does.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const legend = win.locator(".mw-legend");
  await expect(legend).toHaveCount(0); // nothing bound: nothing to explain

  // A continuous control brings the take-in vocabulary, and only that one — the key
  // describes the selects on screen, not every select the window can build.
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  await expect(legend.locator("h4")).toHaveText(["Take-in mode"]);
  await expect(legend.locator("dt")).toHaveText(["Absolute", "Pickup"]);
  await expect(legend.locator("dd").first()).toContainText("Applies the received value as-is");

  // A toggle adds the second vocabulary beside it.
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-chip", { hasText: "MUTE" }).click(),
    [0x90, 60, 127],
  );
  await expect(legend.locator("h4")).toHaveText(["Take-in mode", "Button behavior"]);
  await expect(legend.locator("dt")).toHaveText(["Absolute", "Pickup", "Momentary", "Toggle"]);
  await expect(legend.locator("dd").last()).toContainText("64 and above = on");

  // Removing the only continuous binding takes its half of the key with it.
  await setLearn(page, win, false);
  await mapRow(win, "ch1/level").locator(".mw-del").click();
  await expect(legend.locator("h4")).toHaveText(["Button behavior"]);
  await expect(legend.locator("dt")).toHaveText(["Momentary", "Toggle"]);
});

test("a follow-value toggle responds to every press of an alternating button", async ({ page }) => {
  // Stream Deck style: the MIDI plugin's toggle button sends one CC per press,
  // alternating 127 / 0. Default edge mode flips on the 127 presses only; the
  // per-mapping "Follow value" behavior must respond to every press.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const muteChip = () => strip(page, "CH 1").locator(".con-chip", { hasText: "MUTE" });
  await learnBinding(page, win, () => muteChip().click(), [0xb0, 20, 127], [0xb0, 20, 127]);
  await setLearn(page, win, false);

  const row = mapRow(win, "ch1/mute");
  // The labels name the SENDER's button type (what the user reads on the
  // Stream Deck side): edge = "Momentary", state = "Toggle".
  await expect(row.locator('.mw-btn option[value="edge"]')).toHaveText("Momentary");
  await expect(row.locator('.mw-btn option[value="state"]')).toHaveText("Toggle");
  await chooseOption(row.locator(".mw-btn"), "state");
  await sendMidi(page, [0xb0, 20, 127]);
  await expect(muteChip()).toHaveClass(/\bon\b/); // 127 = muted
  await sendMidi(page, [0xb0, 20, 0]);
  await expect(muteChip()).not.toHaveClass(/\bon\b/); // 0 = unmuted — the press edge mode misses
  await sendMidi(page, [0xb0, 20, 127]);
  await expect(muteChip()).toHaveClass(/\bon\b/);
});

test("feedback follows UI edits out of the output port", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(page, win, () => strip(page, "CH 1").locator(".con-fader").click(), [0xb0, 7, 64], [0xb0, 7, 65]);
  await setLearn(page, win, false);

  // Opening the output port sends nothing on its own: what a pass would carry is the
  // PLAN's values, and until a Live-sync readback settles those are whatever was loaded
  // rather than what the unit holds. On a shared bus that push is another listener's
  // incoming gesture, which is how a second instance of this app rewrote CH 1's gain.
  // The open's answer has reached the app, and a pass the open sends goes out with it.
  await pickOutputPort(page, win);
  await untilAnswered(page, "midi_open_output");
  expect(await page.evaluate(() => window.__midiTest.sent.length)).toBe(0);

  // The session's readback is what opens it, and every binding is resynced there.
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => page.evaluate(() => window.__midiTest.sent.length)).toBeGreaterThan(0);
  const synced = await page.evaluate(() => window.__midiTest.sent.at(-1));
  expect(synced?.[0]).toBe(0xb0);
  expect(synced?.[1]).toBe(7);

  // A console edit feeds back the new value (debounced off markChanged).
  await page.evaluate(() => (window.__midiTest.sent.length = 0));
  const fader = strip(page, "CH 1").locator(".con-fader");
  await fader.click();
  await fader.press("End"); // fader to -∞ → CC value 0
  await expect.poll(() => page.evaluate(() => window.__midiTest.sent.at(-1))).toEqual([0xb0, 7, 0]);
});

test("a toggle ignores the echo of its own feedback", async ({ page }) => {
  // A controller that reflects feedback back (a shared virtual MIDI bus, or a
  // plugin that re-sends its state when feedback changes it) returns the value
  // just sent; the mute must stay put instead of flipping straight back.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const muteChip = () => strip(page, "CH 1").locator(".con-chip", { hasText: "MUTE" });
  await learnBinding(page, win, () => muteChip().click(), [0xb0, 20, 127], [0xb0, 20, 127]);
  await setLearn(page, win, false);
  await pickOutputPort(page, win);
  // Feedback reaches the wire only while a session holds the plan to the unit, and this
  // case is about what comes BACK off that wire.
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
  // Waited on the send itself rather than on the session: the port's own open and the
  // session's readback race here, and whichever runs second is the pass that carries
  // the state out. Moving on before one of them has is what leaves the guard unarmed.
  await expect.poll(() => page.evaluate(() => window.__midiTest.sent.length)).toBeGreaterThan(0);
  await page.evaluate(() => (window.__midiTest.sent.length = 0));

  // The readback leaves this chip muted (the stub answers the send's ON with 0, which is the
  // send switched off). Unmute first, so the edit under test feeds back the ON value:
  // an edge toggle ignores a repeat of a release, and the second half below presses the
  // fed message again as a real press.
  if (/\bon\b/.test((await muteChip().getAttribute("class")) ?? "")) {
    await muteChip().click();
    await expect.poll(() => page.evaluate(() => window.__midiTest.sent.length)).toBeGreaterThan(0);
    await page.evaluate(() => (window.__midiTest.sent.length = 0));
  }
  await expect(muteChip()).not.toHaveClass(/\bon\b/);
  await muteChip().click(); // mute via the UI
  await expect(muteChip()).toHaveClass(/\bon\b/);

  // Echoed page-side, in the task that sees the feedback go out. Bridging that over the
  // driver — poll for `sent`, then send — puts the echo well past the engine's 50 ms
  // guard, so the case asserted the guard against a message it is not meant to catch and
  // failed wherever the poll was slower than the window. A reflecting transport answers
  // in 0.13-5 ms, which is what the guard is sized from and what this reproduces.
  const echoed = await echoNextFeedback(page);
  await page.waitForTimeout(150);
  await expect(muteChip()).toHaveClass(/\bon\b/); // still muted
  // The echo is consumed one-shot: the same message right after it is a real press and
  // still unmutes (a blanket window would eat it).
  await sendMidi(page, echoed);
  await expect(muteChip()).not.toHaveClass(/\bon\b/);
});

test("a device fetch does not open the output port; the live session does", async ({ page }) => {
  // A fetch reads the whole unit, and the plan is the unit's state for that instant —
  // but nothing holds the two together afterwards, and on a shared bus a push is
  // another listener's incoming gesture. So the output side stays shut through a
  // fetch, and the values reach the controller when a session opens it.
  //
  // What that costs is real and accepted: between the fetch and the session the
  // controller shows what it was last told, and a motorised fader touched there sends
  // its stale position back into the plan. Pickup mode is the per-mapping answer.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(page, win, () => strip(page, "CH 1").locator(".con-fader").click(), [0xb0, 7, 64], [0xb0, 7, 65]);
  await setLearn(page, win, false);
  await pickOutputPort(page, win);

  // Park the fader at -∞ so the stubbed readback (CH 1's level reads 0 → 0.0 dB) is a real
  // change rather than a value that would go out as itself.
  const fader = strip(page, "CH 1").locator(".con-fader");
  await fader.click();
  await fader.press("End");

  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(readLevel(page, "CH 1")).toHaveText("0.00"); // the fetch landed
  // The fetch has released the link and that answer has reached the app. The output side
  // opens only with a pass that re-sends every binding at once, so a fetch that opened it
  // has sent by now.
  await untilAnswered(page, "vd_disconnect");
  expect(await page.evaluate(() => window.__midiTest.sent.length)).toBe(0);

  // The positive control: the same value goes out the moment a session establishes it,
  // so the silence above is the gate rather than a rig that never sends.
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
  await expect
    .poll(() => page.evaluate(() => window.__midiTest.sent.find((b) => b[0] === 0xb0 && b[1] === 7)?.[2] ?? -1))
    .toBeGreaterThan(0);
});

test("Live sync start pushes every assignment to the controller, not just what changed", async ({ page }) => {
  // The session's starting readback makes the plan the unit's own state, and the
  // debounced pass carries only what CHANGED in the plan — here nothing does: the
  // stub answers CH 1's level with 0, which the plan already holds. That is exactly
  // the value a controller replugged (or moved to another bank) since the sent
  // cache was filled would still be showing wrong, so the session start re-sends
  // every binding once. It is also the only moment that does: the port opening states
  // nothing, since before a readback the plan is not the unit's state to state.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(page, win, () => strip(page, "CH 1").locator(".con-fader").click(), [0xb0, 7, 64], [0xb0, 7, 65]);
  await setLearn(page, win, false);
  await pickOutputPort(page, win);

  // Nothing at all until the session: the port opening states no values of its own. The
  // open's answer has reached the app, and a pass the open sends goes out with it.
  await untilAnswered(page, "midi_open_output");
  expect(await page.evaluate(() => window.__midiTest.sent.length)).toBe(0);

  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#live-tally")).toBeVisible(); // the session is up
  // Nothing in the plan moved — the stub answers CH 1's level with 0, which the plan
  // already holds — and the binding is sent anyway.
  await expect(readLevel(page, "CH 1")).toHaveText("0.00");
  await expect
    .poll(() => page.evaluate(() => window.__midiTest.sent.filter((b) => b[0] === 0xb0 && b[1] === 7).length))
    .toBeGreaterThan(0);
});

test("assignments and the port choice survive a reload", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );

  // Closed first, so this is about what localStorage carries across a restart. A
  // window left OPEN across the reload is a different situation — the app finds it
  // still there and speaks to it again (see the reattach test below).
  await setLearn(page, win, false);
  await win.close();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("urx-test-midiwin"))).toBeNull();

  await page.reload();
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  // The saved input port reopens on boot, without touching the MIDI window.
  await expect.poll(() => page.evaluate(() => window.__midiTest.inputPort)).toBe("Stub In");
  await page.click("#btn-view-console");
  await sendMidi(page, [0xb0, 7, 127]);
  await expect(readLevel(page, "CH 1")).toHaveText("10.00");
  const reopened = await openMidiWindow(page);
  await expect(mapRow(reopened, "ch1/level")).toBeVisible();
});

test("an open SEND PAN popover follows an incoming mapped pan CC", async ({ page }) => {
  // Regression: an external edit repaints through refreshStrip, which used to
  // swap the strip without touching an open SEND PAN popover — the knob kept its
  // stale value and the fresh PAN ▾ button came up unmarked (no .open) while the
  // popover stayed on screen.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  const panBtn = () => strip(page, "CH 1").locator(".con-panbtn");
  const pop = page.locator(".con-spop");
  const mix1 = () => pop.locator(".pcol", { hasText: "MIX 1" });
  // The pan knob lives inside the popover, so open it under learn to arm it.
  await learnBinding(
    page,
    win,
    async () => {
      await panBtn().click();
      await mix1().locator(".con-knob").click();
    },
    [0xb0, 21, 60],
    [0xb0, 21, 61],
  );
  await expect(mapRow(win, "ch1/pan@bus.mix1")).toBeVisible();
  await setLearn(page, win, false);

  await panBtn().click(); // reopen the popover, then push an external pan edit
  await expect(pop).toBeVisible();
  await sendMidi(page, [0xb0, 21, 127]);
  // The popover follows: its knob shows the new value, and the rebuilt strip's
  // PAN ▾ button still owns it.
  await expect(mix1().locator(".rv")).toHaveText("R63");
  await expect(pop).toBeVisible();
  await expect(pop.locator(".ph .who")).toHaveText("CH 1");
  await expect(panBtn()).toHaveClass(/\bopen\b/);
  await expect(panBtn()).toHaveAttribute("aria-expanded", "true");
});

test("switching the model cancels an armed learn instead of persisting a dead mapping", async ({ page }) => {
  // While learn is on the panel ignores outside presses, so the toolbar model
  // picker stays reachable; committing the old model's armed id after the
  // switch would store a mapping under the new model's key that may never bind.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);
  const fader = strip(page, "CH 1").locator(".con-fader");
  await fader.click(); // armed
  await expect(fader).toHaveClass(/midi-armed/);

  await chooseOption(page.locator("#model-picker"), "URX22");
  await expect(page.locator("#model-picker")).toHaveValue("URX22");
  // The switch dropped learn mode and the armed control with it.
  await expect(page.locator("#console-host")).not.toHaveClass(/midi-learn/);
  await expect(win.locator(".mw-learnbtn")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".midi-armed")).toHaveCount(0);
  // The messages that would have completed the learn create no mapping.
  await sendMidi(page, [0xb0, 7, 100], [0xb0, 7, 101]);
  await expect(win.locator(".mw-empty")).toBeVisible();
  await expect(win.locator(".mw-list tbody tr")).toHaveCount(0);
});

test("a port that fails to open reverts its select to none and reports the error", async ({ page }) => {
  // The stub's "Broken" ports reject midi_open_* (an exclusive port held by
  // another app); the select must fall back to "none" instead of keeping a
  // choice that is not actually open.
  const win = await openMidiWindow(page);
  await portsListed(win);
  await chooseOption(win.locator(".mw-in"), "Broken In");
  await expect(page.locator("#statusbar")).toContainText("MIDI input error");
  await expect(win.locator(".mw-in")).toHaveValue("");
  expect(await page.evaluate(() => window.__midiTest.inputPort)).toBe(null);
  await chooseOption(win.locator(".mw-out"), "Broken Out");
  await expect(page.locator("#statusbar")).toContainText("MIDI output error");
  await expect(win.locator(".mw-out")).toHaveValue("");
  // A working port still opens normally afterwards.
  await pickInputPort(page, win);
});

test("a port closed from the shell stops being offered as the chosen one", async ({ page }) => {
  // The shell can close a port under a page that is still running: the page-load
  // teardown in lib.rs did exactly that for every webview, so opening the MIDI
  // window closed the input the main window had restored. Nothing was reported —
  // the app kept naming the port, the window kept showing it selected, and
  // re-picking the same entry fires no `change`, so there was no way back through
  // the UI. The app now reads what the shell actually holds on every port refresh.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await expect(win.locator(".mw-in")).toHaveValue("Stub In");

  // Close it the way the shell would, without telling the page.
  await page.evaluate(() => {
    window.__midiTest.inputPort = null;
    window.__midiTest.inChannel = null;
  });

  // Reopening the window is a refresh (the app answers "ready" with one).
  await win.close();
  await expect.poll(() => page.evaluate(() => window.__midiTest.windowOpened)).toBe(true);
  const again = await openMidiWindow(page);
  // The window paints an empty state before any push reaches it, and every push ahead of
  // the open-ports answer still names the closed port, so the selection is read once the
  // ports are listed.
  await portsListed(again);
  await expect(again.locator(".mw-in")).toHaveValue("");

  // And the choice is live again: picking the port reopens it for real.
  await chooseOption(again.locator(".mw-in"), "Stub In");
  await expect.poll(() => page.evaluate(() => window.__midiTest.inputPort)).toBe("Stub In");
  await sendMidi(page, [0xb0, 7, 100]);
});

test("a port opened while the shell is being asked survives the answer", async ({ page }) => {
  // The reconcile adopts what the shell reports, and that report describes the moment
  // it was taken. Opening a port INSIDE that round trip leaves an answer that predates
  // it, and adopting it would close what the operator just opened — the same silence
  // this reconcile exists to remove, caused by the reconcile. Standing down while an
  // open is in flight is not enough on its own: an open that begins and ends inside the
  // round trip puts the in-flight count back to zero before the answer lands.
  const answeredAtOpen = await page.evaluate(() => window.__midiTest.openPortsAnswered);
  const win = await openMidiWindow(page);
  // The window's first refresh is answered before the hold is set, so the answer held below
  // is the reopen's own, and the ports that refresh listed are what the reopened window offers.
  await expect.poll(() => page.evaluate(() => window.__midiTest.openPortsAnswered)).toBeGreaterThan(answeredAtOpen);
  await page.evaluate(() => {
    window.__midiTest.openPortsDelayMs = 600;
  });

  // Provoke a refresh with the answer held: the window announcing itself is what asks.
  await win.close();
  const answeredBefore = await page.evaluate(() => window.__midiTest.openPortsAnswered);
  const again = await openMidiWindow(page);

  // …and open a port while it is held. The pick completes long before the answer,
  // which still says "nothing is open".
  await chooseOption(again.locator(".mw-in"), "Stub In");
  await expect.poll(() => page.evaluate(() => window.__midiTest.inputPort)).toBe("Stub In");
  // The 600 ms hold really did still contain the pick. The window's whole boot plus
  // three or four round trips sit inside it, and on a slow enough machine the answer
  // lands first — at which point there is no race left and every line below passes
  // for the wrong reason.
  expect(await page.evaluate(() => window.__midiTest.openPortsAnswered)).toBe(answeredBefore);

  // Outlast the held answer — by watching for it to be delivered rather than by a
  // clock — then check the port is still the chosen one on both sides, since the
  // window renders what the app pushes.
  await expect.poll(() => page.evaluate(() => window.__midiTest.openPortsAnswered)).toBeGreaterThan(answeredBefore);
  expect(await page.evaluate(() => window.__midiTest.inputPort)).toBe("Stub In");
  await expect(again.locator(".mw-in")).toHaveValue("Stub In");
  await sendMidi(page, [0xb0, 7, 100]); // and it is still a port that delivers
});

test("None chosen while the shell is being asked survives the answer", async ({ page }) => {
  // The other half of the case above. The answer held here was taken while the port was
  // open, and the operator closes the port before it arrives: adopted, it puts the port
  // back as the chosen one in a window whose shell holds nothing.
  const answeredAtOpen = await page.evaluate(() => window.__midiTest.openPortsAnswered);
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await expect.poll(() => page.evaluate(() => window.__midiTest.openPortsAnswered)).toBeGreaterThan(answeredAtOpen);
  await page.evaluate(() => {
    window.__midiTest.openPortsDelayMs = 600;
  });

  // Provoke a refresh with the answer held: the window announcing itself is what asks.
  await win.close();
  const answeredBefore = await page.evaluate(() => window.__midiTest.openPortsAnswered);
  const again = await openMidiWindow(page);
  await expect(again.locator(".mw-in")).toHaveValue("Stub In");

  // Choose None while it is held.
  await chooseOption(again.locator(".mw-in"), "");
  await expect.poll(() => page.evaluate(() => window.__midiTest.inputPort)).toBe(null);
  await expect(again.locator(".mw-in")).toHaveValue("");
  // The hold really did still contain the choice — the same guard as the case above.
  expect(await page.evaluate(() => window.__midiTest.openPortsAnswered)).toBe(answeredBefore);

  await expect.poll(() => page.evaluate(() => window.__midiTest.openPortsAnswered)).toBeGreaterThan(answeredBefore);
  // The stub counts the answer ahead of the app's own continuation, and the push that
  // continuation sends is what would put the port back. A learn round trip is sent after
  // that push and rendered after it, so the select is read once it has come back.
  await setLearn(page, again, true);
  await expect(again.locator(".mw-in")).toHaveValue("");
  expect(await page.evaluate(() => window.__midiTest.inputPort)).toBe(null);
});

test("removing an assignment stops the control from responding", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  await setLearn(page, win, false);

  const before = await readLevel(page, "CH 1").textContent();
  await mapRow(win, "ch1/level").locator(".mw-del").click();
  await expect(win.locator(".mw-empty")).toBeVisible();
  await sendMidi(page, [0xb0, 7, 127]);
  await expect(readLevel(page, "CH 1")).toHaveText(before ?? "");
});

test("a tuning screen's controls arm under processor and band scopes", async ({ page }) => {
  // The tuning screens are the second arming surface. Their ids carry a scope —
  // a node has one fader but three thresholds — and a band binds to THAT band,
  // not to whichever the screen's bar happens to have selected.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);

  // GATE, opened from the CONSOLE strip. The opener still opens while learn is on.
  await strip(page, "CH 1").locator(".con-chip-open").first().click();
  const box = screenBox(page);
  await expect(box).toBeVisible();
  await screenRow(page, "Threshold").locator(".ctl").click();
  await expect(win.locator(".mw-hint")).toContainText("CH 1 · GATE · Threshold");
  await sendMidi(page, [0xb0, 40, 100], [0xb0, 40, 101]);
  await expect(mapRow(win, "ch1/threshold@gate")).toBeVisible();
  await expect(mapRow(win, "ch1/threshold@gate").locator(".mw-ctl > [aria-hidden='true']")).toHaveText(
    "CH 1 · GATE · Threshold",
  );

  // An incoming value moves the screen's own slider, on the field table's grid.
  await setLearn(page, win, false);
  await sendMidi(page, [0xb0, 40, 0], [0xb0, 40, 0]);
  await expect(screenRow(page, "Threshold").locator(".gt-val")).toHaveText("-72 dB");
  await box.locator(".consent-btn-secondary").click();
});

test("the DUCKER screen's sliders arm under the ducker's own scope", async ({ page }) => {
  // A ducker is a node of its own, hung under a stereo channel, so its screen is where its
  // four values are edited and the strip's DUCKER chip is its on/off. Threshold stands for
  // the four in the learn gesture; that all four offer themselves is the count below, which
  // is what a locked row would take away without moving the contract sweep's equality.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);

  // The opener sits on the host channel's strip, since a hung node has no strip of its own.
  await strip(page, "CH 5/6").locator('.con-chip-open[aria-label="Ducker screen"]').click();
  const box = screenBox(page);
  await expect(box).toBeVisible();
  // Range, Attack, Decay and Threshold — the whole field table, none of them locked.
  await expect(box.locator(".midi-target")).toHaveCount(4);
  await screenRow(page, "Threshold").locator(".ctl").click();
  await expect(win.locator(".mw-hint")).toContainText("CH 5/6 · DUCKER · Threshold");
  await sendMidi(page, [0xb0, 45, 100], [0xb0, 45, 101]);
  const bound = mapRow(win, "out.ducker1/threshold@ducker");
  await expect(bound).toBeVisible();
  await expect(bound.locator(".mw-ctl > [aria-hidden='true']")).toHaveText("CH 5/6 · DUCKER · Threshold");

  // An incoming value moves the screen's own slider, on the field table's grid — the
  // ducker's threshold floor is -60 dB, where the GATE's is -72.
  await setLearn(page, win, false);
  await sendMidi(page, [0xb0, 45, 0], [0xb0, 45, 0]);
  await expect(screenRow(page, "Threshold").locator(".gt-val")).toHaveText("-60 dB");
  await box.locator(".consent-btn-secondary").click();
});

// A split ON / OFF switch on a tuning screen is a group of buttons. Once it is mapped its tooltip
// carries the MIDI address, and the tooltip has to sit on each button rather than over the whole
// group: a zone over the group takes the press and the switch stops switching.
test("a mapped split switch on a tuning screen still switches, and carries the address on each button", async ({
  page,
}) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);
  await strip(page, "CH 1").locator('.con-chip-open[aria-label="Comp screen"]').click();
  const box = screenBox(page);
  await expect(box).toBeVisible();
  const section = box.locator(".prefs-section").filter({ has: page.locator("h3", { hasText: /^1-knob$/ }) });
  const toggle = section.locator(".prefs-row").first().locator(".prefs-toggle");
  await toggle.click();
  await sendMidi(page, [0xb0, 46, 100], [0xb0, 46, 101]);
  await expect(win.locator(".mw-ctl", { hasText: "1-knob" })).toBeVisible();
  await setLearn(page, win, false);

  const on = toggle.getByRole("button", { name: "ON" });
  await expect(on).toHaveAttribute("aria-pressed", "false");
  const r = (await on.boundingBox())!;
  const at = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  await page.mouse.click(at.x, at.y);
  await expect(toggle.getByRole("button", { name: "ON" })).toHaveAttribute("aria-pressed", "true");
  const tip = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest("[title]")?.getAttribute("title"),
    at,
  );
  expect(tip, "the address shows from the button the pointer rests on").toBe("CH 1 CC 46");
  await expect(on).toHaveAttribute("aria-description", "C H 1 CC 46");
  await box.locator(".consent-btn-secondary").click();
});

test("an EQ band binds to that band, not to the selected one", async ({ page }) => {
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);

  await page.click("#btn-view-graph");
  await page.locator('#graph-host g.node[data-id="ch1"]').click();
  const sec = page.locator("#inspector .insp-section", { has: page.locator("#btn-eq-screen") });
  if (!(await sec.evaluate((el) => (el as HTMLDetailsElement).open))) await sec.locator("summary").click();
  await sec.locator("#btn-eq-screen").click();
  const row = (label: string) => screenRow(page, label);

  // LOW is selected on open and ships as a shelf. The enum row has no control at
  // all, and Q is locked because a shelf does not read it — neither is offered.
  await expect(row("Type").locator(".midi-target")).toHaveCount(0);
  await expect(row("Q").locator(".midi-target")).toHaveCount(0);
  await expect(row("Gain").locator(".midi-target")).toHaveCount(1);

  await row("Gain").locator(".ctl").click();
  await sendMidi(page, [0xb0, 41, 100], [0xb0, 41, 101]);
  await expect(mapRow(win, "ch1/gain@eq.low")).toBeVisible();
  await expect(mapRow(win, "ch1/gain@eq.low").locator(".mw-ctl > [aria-hidden='true']")).toHaveText(
    "CH 1 · EQ LOW · Gain",
  );

  // HIGH MID is fixed peaking, which does read Q — the lock follows the type, not
  // the row. Its gain binds under its own scope, leaving LOW's binding alone.
  await pickBand(page, 2);
  await expect(row("Q").locator(".midi-target")).toHaveCount(1);
  await row("Gain").locator(".ctl").click();
  await sendMidi(page, [0xb0, 42, 100], [0xb0, 42, 101]);
  await expect(mapRow(win, "ch1/gain@eq.highMid")).toBeVisible();
  await expect(mapRow(win, "ch1/gain@eq.low")).toBeVisible();
});

test("a MIDI window that outlives a reload of the app is spoken to again", async ({ page }) => {
  // The window announces itself with "ready" on ITS boot, not on the app's. Reload
  // the app with the window still up and nothing would make it speak again, so the
  // app asks the shell whether a window is there and pushes its state at it —
  // otherwise the window sits holding the previous session's list.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-fader").click(),
    [0xb0, 7, 100],
    [0xb0, 7, 101],
  );
  await setLearn(page, win, false);
  await expect(mapRow(win, "ch1/level")).toBeVisible();

  await page.reload();
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  // Same window object, never reloaded: what it shows now came from the new session.
  await expect(win.locator(".mw-in")).toHaveValue("Stub In");
  await expect(mapRow(win, "ch1/level")).toBeVisible();
  // And it still drives the app: learn from the surviving window binds a second one.
  await page.click("#btn-view-console");
  await learnBinding(
    page,
    win,
    () => strip(page, "CH 1").locator(".con-chip", { hasText: "MUTE" }).click(),
    [0x90, 60, 127],
  );
  await expect(mapRow(win, "ch1/mute")).toBeVisible();
});

test("a MIDI window following the app's language leaves the stored preference alone", async ({ page }) => {
  // The window shares the app's origin and so its storage. With no language stored the
  // app follows the browser's, and a window that stored what it was handed would pin
  // that choice for the operator — here across a reload that leaves the window up.
  const auto = await page.evaluate(() => (navigator.language.toLowerCase().startsWith("ja") ? "ja" : "en"));
  const pinned = auto === "ja" ? "en" : "ja";
  const catalog = { en, ja };
  // The shared stub stores English on every load. A flag in THIS page's session storage
  // takes that back on the reload below, which is how the app boots with nothing stored.
  await page.addInitScript(() => {
    if (sessionStorage.getItem("urx-test-unset-lang") === "1") localStorage.removeItem("urx-lang");
  });
  const win = await openMidiWindow(page);
  if (pinned !== "en") {
    await page.click("#btn-prefs");
    await chooseOption(page.locator("#prefs-lang"), pinned);
    await page.keyboard.press("Escape");
    await expect(page.locator("#prefs-modal")).toBeHidden();
  }
  await expect(win.locator(".mw-title")).toHaveText(catalog[pinned].midi.title);
  expect(await page.evaluate(() => localStorage.getItem("urx-lang"))).toBe(pinned);

  await page.evaluate(() => sessionStorage.setItem("urx-test-unset-lang", "1"));
  await page.reload();
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  expect(await page.evaluate(() => document.documentElement.lang)).toBe(auto);
  // The window has been handed the app's language and shows it ...
  await expect(win.locator(".mw-title")).toHaveText(catalog[auto].midi.title);
  // ... and the preference is still unset, so the next launch follows the browser again.
  expect(await page.evaluate(() => localStorage.getItem("urx-lang"))).toBeNull();
  expect(await win.evaluate(() => localStorage.getItem("urx-lang"))).toBeNull();
});

test("the FX strip's EFFECT face arms nothing, and a screen knob's assignment reads as words", async ({ page }) => {
  // The face is drawn lit and is not a control, so learn has nothing to take from it. An FX
  // scope carries the PLAN KEY, so an assignment made on the screen printed that key —
  // "FX 1 · fx.reverbTime · fx", three tokens the operator has seen on no surface.
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);

  await expect(strip(page, "FX 1").locator(".con-fxface")).toBeVisible();
  await expect(strip(page, "FX 1").locator(".con-fxface.midi-target")).toHaveCount(0);
  // Nor does its pointer offer an assignment, while the disclosure beside it does.
  const cursorOf = (sel: string) =>
    strip(page, "FX 1")
      .locator(sel)
      .evaluate((n) => getComputedStyle(n).cursor);
  expect(await cursorOf(".con-fxopen"), "learn's pointer").toBe("copy");
  expect(await cursorOf(".con-fxface")).toBe("not-allowed");

  // A row of the screen itself, which is where a plan key would show: the same id syntax,
  // resolved through the catalogue rather than printed.
  await strip(page, "FX 1").locator(".con-fxopen").click();
  await page.locator(".con-ifxpop .iopen").click();
  const box = screenBox(page);
  await expect(box).toBeVisible();
  const card = box.locator(".gt-knob").filter({ has: page.getByText("Rev.Time", { exact: true }) });
  // The pointer over a knob card's face is learn's too. Read off whatever the pointer is
  // over at the face's centre rather than off the face: the range under it used to sit on
  // top and showed its own drag cursor there, while the face's computed style said `copy`.
  expect(
    await card.locator(".con-knob").evaluate((face) => {
      const r = face.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)!;
      return getComputedStyle(hit).cursor;
    }),
    "learn's pointer on a knob card",
  ).toBe("copy");
  await card.locator(".midi-target").first().click();
  await expect(win.locator(".mw-hint")).toContainText("FX 1 · FX EFFECT · Rev.Time");
  await box.locator(".consent-btn-secondary").click();
});

test("the INS FX face arms, and its assignment names the strip and the insert", async ({ page }) => {
  // The other face in that row, and the last chip the CONSOLE drew without a control id. It
  // needs a strip HOLDING an effect: with none there is no insert to switch, so the strip
  // draws an opener where the face would be and the catalogue offers nothing.
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { ch1: { insertFx: 512, insertFxOn: true } },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await page.click("#btn-view-console");
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);

  await strip(page, "CH 1").locator(".con-ifxface").click();
  await expect(win.locator(".mw-hint")).toContainText("CH 1 · INS FX");
  await sendMidi(page, [0xb0, 42, 127]);
  await expect(mapRow(win, "ch1/insertFxOn").locator(".mw-ctl > [aria-hidden='true']")).toHaveText("CH 1 · INS FX");

  // …and it drives the value it names. A toggle takes the EDGE behaviour by default, so each
  // value at or above 64 FLIPS it and anything below is not a state to take but a release the
  // engine ignores — which is why the presses below are all 127 and there is no 0 among them.
  await setLearn(page, win, false);
  const face = strip(page, "CH 1").locator(".con-ifxface");
  await expect(face, "the seeded state the flips are counted from").toHaveAttribute("aria-pressed", "true");
  await sendMidi(page, [0xb0, 42, 127]);
  await expect(face, "one press bypasses it").toHaveAttribute("aria-pressed", "false");
  await sendMidi(page, [0xb0, 42, 127]);
  await expect(face, "and the next brings it back").toHaveAttribute("aria-pressed", "true");
});

// The face is a control only while its strip holds an effect. Armed, and then left with no
// effect to switch, it is not bound to the MIDI control moved next — even one nothing drives
// yet — and both status lines say why.
test("an armed INS FX face whose effect is released is not bound", async ({ page }) => {
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { ch1: { insertFx: 256, insertFxOn: true } },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await page.click("#btn-view-console");
  const win = await openMidiWindow(page);
  await pickInputPort(page, win);
  await setLearn(page, win, true);
  await strip(page, "CH 1").locator(".con-ifxface").click();
  await expect(win.locator(".mw-hint")).toContainText("CH 1 · INS FX");

  await strip(page, "CH 1").locator(".con-ifxopen").click();
  await page.locator(".con-ifxpop .irow", { hasText: "No Effect" }).click();
  await expect(strip(page, "CH 1").locator(".con-ifxface")).toHaveClass(/\bvacant\b/);
  await sendMidi(page, [0xb0, 30, 10], [0xb0, 30, 11]);
  const said = "Not assigned: CH 1 · INS FX, or something CH 1 CC 30 already drives, is not in the current plan";
  await expect(win.locator(".mw-status")).toContainText(said);
  await expect(page.locator("#statusbar")).toContainText(said);
  await expect(mapRow(win, "ch1/insertFxOn")).toHaveCount(0);
});

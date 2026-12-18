import { test, expect } from "./fixtures";
import { allItems, composedKey, Inventory, itemsFor, itemsUnder, type ComposedEntry, type Item } from "./inventory";
import { pickBand } from "./dyn-helpers";
import { en } from "../src/i18n/en";
import {
  LIVE_COMMANDS,
  answerTimingOf,
  installAnswerQueue,
  notifyParam,
  setDeviceValue,
  stubTauriBoot,
  stubTauriDevice,
} from "./tauri-stub";
import { planParam, planParamZ } from "./plan-param";
import { listControls } from "../src/core/midi/controls";
import { getModel } from "../src/models";
import { defaultPlan } from "../src/models/initial-state";
import { selectWire } from "./graph-helpers";
import { COMP_EQ_SSMCS, INSERT_FX_OPTIONS, PARAMS } from "../src/core/control/params";
import { fxParams } from "../src/core/control/fx-effect";
import { chooseOption } from "./choose-option";
import { insertFxSection, openInsertFxSection } from "./insert-fx-section";

// Display-item coverage for every dialog, window, menu and popover: each one is
// driven through the states it has, and everything the message catalog holds for
// it must be on screen in at least one of them.
//
// The defect this answers is an item that silently stopped being displayed — the
// MIDI window's Behavior key, dropped along with the overlay panel it used to
// live on, its two catalog entries left behind with nothing reading them. Per-item
// assertions cannot catch that class: the item nobody thought to assert is the one
// nobody notices is gone. So the expected set is DERIVED from the catalog, and the
// ledger below refuses a message that nothing accounts for.
//
// **Scope is stated, not implied.** The ledger runs over the WHOLE catalog, not
// over the namespaces the surfaces happen to name, because a namespace nobody has
// thought about is exactly the case that needs to fail loudly. A message is
// accounted for in one of four ways, each of which has to be written down:
// a surface claims it; a surface hands it to a named other one (`elsewhere`); a
// surface pins that it is never shown here (`neverShown`, asserted as ABSENT); or
// its namespace is not a dialog at all (OUT_OF_SCOPE).

interface Surface {
  /** Message roots this surface answers for, whole. */
  roots?: string[];
  /** Individual messages it shows from another namespace. */
  keys?: string[];
  /** Messages under those roots that a DIFFERENT, NAMED surface prints. The ledger
   *  holds that surface to it, so a rename cannot leave the note quietly false. */
  elsewhere?: Record<string, SurfaceName>;
  /** Messages this surface never prints, with what does print them instead. Pinned
   *  rather than merely skipped: `wronglyShown` fails if one turns up here after all. */
  neverShown?: Record<string, string>;
  /** Messages the app shows only through a label attribute (see InventoryOptions). */
  viaAttribute?: string[];
  /** Messages rendered inside a larger run, with the separators their composer joins
   *  with where those are not the default ones (see InventoryOptions). */
  composed?: ComposedEntry[];
}

// Named up front so `elsewhere` can be typed by them: a note that hands a message
// to another surface names that surface, and the ledger holds it to that rather
// than trusting prose a rename would leave quietly false.
const SURFACE_NAMES = [
  "consent",
  "dropzone",
  "loadReport",
  "loadStatus",
  "rateChoice",
  "licenses",
  "errorBox",
  "deviceSetup",
  "dynScreen",
  "prefs",
  "midiWindow",
  "toolbar",
  "consolePopovers",
] as const;
type SurfaceName = (typeof SURFACE_NAMES)[number];

// The load's notes and its own message, joined with " — " into one status run.
const LOAD_STATUS = [
  "status.booleanParamsConverted",
  "status.paramsBounded",
  "status.paramsDropped",
  "status.streamingSourceSupplied",
  "status.sendLevelsSupplied",
  "status.linkedPairsAligned",
  "status.linkedSendPansAligned",
  "status.compOneKnobsAligned",
  "status.mbcOneKnobAligned",
  "status.colorsDropped",
  "status.textsRewritten",
  "status.planLoaded",
];

const SURFACES: Record<SurfaceName, Surface> = {
  consent: {
    roots: ["consent"],
  },
  dropzone: {
    roots: ["dropzone"],
    neverShown: {
      // The .urxf caption needs the settings-file import registered, which needs
      // the Tauri shell; and under Tauri the drop arrives as a shell event, so the
      // DOM drag events this suite dispatches never reach the overlay at all.
      "dropzone.planOrSettings": "the .urxf registration and the DOM drag path exclude each other",
    },
  },
  loadReport: {
    roots: ["loadReport", "compareReport"],
  },
  // What the status line says about a document the load repaired. The namespace as a whole is
  // OUT_OF_SCOPE; these are the notes a load leads the line with, each said nowhere else, joined
  // into one run ahead of the load's own message — so every one of them is composed.
  loadStatus: {
    keys: LOAD_STATUS,
    composed: LOAD_STATUS,
  },
  rateChoice: {
    roots: ["rateChoice"],
  },
  licenses: {
    roots: ["licenses"],
    neverShown: {
      // An unparseable notice is a packaging defect, so the box is never opened at
      // all and the shell's own error dialog carries it (main.ts, showError).
      "licenses.error": "the shell's native error dialog",
    },
  },
  errorBox: {
    roots: ["errorBox"],
  },
  deviceSetup: {
    roots: ["deviceSetup"],
    elsewhere: { "deviceSetup.menuItem": "toolbar" },
    // The Date/Time section prints its two notes as one paragraph.
    composed: [
      { key: "deviceSetup.clockNote", sep: [" "] },
      { key: "deviceSetup.timeZoneNote", sep: [" "] },
    ],
  },
  dynScreen: {
    roots: ["dynTuning"],
    // The peak readout is the prefix in front of its own value ("pk -12.0"), and the INS
    // FX screen's name is the first half of its heading ("INS FX — Compander-H"): that
    // screen shows whichever effect the node holds, so the effect's own name is part of
    // the title rather than something else on the panel. The FX EFFECT screen's name is
    // the same shape ("FX EFFECT — Rev-X Hall") for the same reason, and unlike INS FX it
    // is not also a chip label anywhere: the strip's face reads EFFECT, since the scribble
    // above it already says which FX channel this is.
    composed: [{ key: "dynTuning.peakPrefix", sep: [" "] }, "dynTuning.insfx.title", "dynTuning.fx.title"],
    // A GEQ fader is one card wide, so why it is shut has no room as a tag beside it: the card
    // carries it as its tooltip and the fader as its description.
    viaAttribute: ["dynTuning.geq.full", "dynTuning.geq.unwritable"],
  },
  prefs: {
    roots: ["prefs"],
    // The gear button carries the modal's own title as its tooltip; the heading
    // inside prints it as text, so this only says which channel is enough.
    viaAttribute: ["prefs.title"],
    // Under experimental mode the scope note gains a sentence about the diagnostics,
    // printed as one paragraph with the note it extends.
    composed: [{ key: "prefs.diagNote", sep: [" "] }],
    neverShown: {
      "prefs.planNoteShare": "the demo bundle only, and this suite serves the desktop-shaped one",
    },
  },
  midiWindow: {
    roots: ["midi"],
    elsewhere: { "midi.menuItem": "toolbar" },
    // The delete button is an icon with its meaning in the tooltip, and the Linked
    // marker explains itself the same way — both by design, in a table that has no
    // room for the sentence.
    // A symbol caption's word (Ф → Phase) is what the row and its controls are NAMED by,
    // never what the row prints.
    viaAttribute: ["midi.remove", "midi.linkedHint", "midi.paramSpoken"],
    // The control vocabularies are composed into one label per assignment
    // ("CH 1 · GATE · Threshold"), never printed alone.
    composed: [
      "midi.param",
      "midi.scope",
      "midi.scopedParam",
      { key: "midi.paramSpoken", sep: [" · ", " — ", " dot "] },
    ],
    neverShown: {
      // ui/midi.ts routes all four through the MAIN window's status line.
      "midi.windowError": "the main window's status line",
      "midi.inputError": "the main window's status line",
      "midi.outputError": "the main window's status line",
      "midi.outputStalled": "the main window's status line",
      "midi.learnOff": "the main window's status line",
    },
  },
  toolbar: {
    roots: ["toolbar"],
    keys: ["midi.menuItem", "deviceSetup.menuItem", "licenses.title", "prefs.title"],
    // The toolbar is a strip of short labels, so what each control means is in its
    // tooltip. The live tally is the tag alone — the model it used to name is the
    // model picker's, which locks for the session rather than repeating itself here.
    viaAttribute: [
      "toolbar.viewGraphHint",
      "toolbar.viewConsoleHint",
      "toolbar.viewSimHint",
      "toolbar.viewHint",
      "toolbar.hideOffSendsHint",
      "toolbar.labelsHint",
      "toolbar.liveSyncHint",
      "toolbar.followUsbOnHint",
      "toolbar.followUsbOffHint",
      "toolbar.followUsbUnknownHint",
      "prefs.title",
    ],
    neverShown: {
      // The View toggles keep one label each and carry their state in aria-checked; the
      // message for the state each turns away from is the status line's.
      "toolbar.showOffSends": "the status line, when Hide off sends is turned off",
      "toolbar.labelsModel": "the status line, when Device names is turned off",
      "toolbar.desktopApp": "the demo bundle only",
      "toolbar.desktopAppHint": "the demo bundle only",
      "toolbar.shareUrl": "the demo bundle only",
      "toolbar.shareUrlHint": "the demo bundle only",
      "toolbar.downloadJson": "the demo bundle only",
      "toolbar.downloadJsonHint": "the demo bundle only",
      "toolbar.selfTestRestore":
        "the Device menu, only while a self-test Console Lock stopped is waiting to be put back (main.device.lock.test.ts)",
    },
  },
  consolePopovers: {
    keys: [
      "console.meterPoint",
      "console.meterPointHint",
      "console.sendPan",
      // The INS FX type popover. `insFxInUse` and `insFxRemove` need a state to be true
      // in — one strip has to be holding an effect before another can be told the slot
      // is taken, and before releasing is a thing to offer — so the run below takes one.
      // `insFxMonoOnly` needs a STEREO-linked pair, and one of its OWN: linking the pair
      // those two are said with would take the effect they are said about.
      "console.insFxType",
      "console.insFxInUse",
      "console.insFxMonoOnly",
      "console.insFxRemove",
    ],
    // Said on whichever of the two inert controls under the list is hovered, and only
    // there: it is the reason they are inert, and a strip that has chosen something has
    // no reason to be given.
    viaAttribute: ["console.insFxPickFirst"],
  },
};

/**
 * Namespaces this suite does not answer for, and why. Not a convenience list: it
 * is the countable statement of what a green run does NOT prove, and it is what
 * makes a namespace added tomorrow fail here instead of passing unnoticed.
 */
const OUT_OF_SCOPE: Record<string, string> = {
  appMenu: "the macOS application menu — native chrome, outside the webview",
  console: "the CONSOLE view — a view, not a dialog (its two popovers are claimed above)",
  inspector: "the inspector — an always-on panel, not a dialog",
  sim: "the SIM view's lock reasons — tooltips the LCD draws on a held control, a view and not a dialog, covered by sim.spec.ts",
  shelf: "the graph's hidden-node shelf — canvas chrome, not a dialog",
  selbar: "the graph's multi-selection bar — canvas chrome, not a dialog",
  tooltip: "canvas tooltips — hover affordances on the graph",
  warning: "the warning cards — inline on the graph and the inspector",
  status: "the status line — one strip below every view, driven by most other specs",
  linkStats:
    "the link ledger — a status-bar readout and its panel, covered field by field in linkstats.spec.ts, whose expectation tables are typed over the view's own key lists",
  cueBar:
    "the status bar's CUE readout and its Clear CUE — a status-bar strip shown only while something is cued, covered by cue.spec.ts",
  lock: "the Console Lock strip — shown above the board only while Console Lock holds a live session, covered by console-lock.spec.ts",
  confirm: "the shell's native confirm dialogs — outside the webview",
  filter: "EQ filter-type names — a value vocabulary, printed wherever a band is",
  speech: "the words a mark is read as — inside a name a screen reader is handed, never printed",
  error: "error text — routed to the status line or a native dialog by its caller",
};

const names = SURFACE_NAMES;

/** Everything a surface's roots and keys hold, before either excuse applies. */
function allItemsOf(name: SurfaceName): Item[] {
  const s = SURFACES[name];
  return [...itemsUnder(...(s.roots ?? [])), ...itemsFor(...(s.keys ?? []))];
}

const excusedOf = (name: SurfaceName): Item[] => itemsFor(...Object.keys(SURFACES[name].neverShown ?? {}));

/** The items one surface must show: its roots and keys, less what it hands to
 *  another surface and what it pins as never shown here. */
function itemsOf(name: SurfaceName): Item[] {
  const s = SURFACES[name];
  return allItemsOf(name).filter((i) => !s.elsewhere?.[i.key] && !s.neverShown?.[i.key]);
}

function inventoryOf(name: SurfaceName): Inventory {
  const s = SURFACES[name];
  return new Inventory(itemsOf(name), { viaAttribute: s.viaAttribute, composed: s.composed });
}

/** Assert a surface showed everything it claims, and nothing it swore it would not. */
function expectComplete(name: SurfaceName, inv: Inventory): void {
  expect(inv.missing()).toEqual([]);
  expect(inv.wronglyShown(excusedOf(name))).toEqual([]);
}

// ---- the ledger -------------------------------------------------------------

test("every message in the catalog is claimed by a surface or excused by name", () => {
  const claimed = new Set(names.flatMap((n) => itemsOf(n).map((i) => i.key)));
  const excused = new Set(names.flatMap((n) => Object.keys(SURFACES[n].neverShown ?? {})));

  // Over the WHOLE catalog: a new namespace is unaccounted for until someone says
  // what shows it, or says in OUT_OF_SCOPE that this suite does not.
  const unaccounted = allItems()
    .map((i) => i.key)
    .filter((k) => !claimed.has(k) && !excused.has(k) && !(k.split(".")[0] in OUT_OF_SCOPE));
  expect(unaccounted).toEqual([]);

  // An `elsewhere` note names the surface that takes over, so the ledger can hold
  // that one to it rather than trusting the prose.
  for (const n of names)
    for (const [key, owner] of Object.entries(SURFACES[n].elsewhere ?? {}))
      expect(itemsOf(owner).map((i) => i.key)).toContain(key);

  // An excuse for a message that has left the catalog must not still be listed;
  // one that has stopped being true is caught in that surface's own run, by
  // `wronglyShown`, which is the only place the answer can be observed.
  const live = new Set(allItems().map((i) => i.key));
  expect([...excused].filter((k) => !live.has(k))).toEqual([]);
  // The same for the other two escapes: a key a surface reads from an attribute, or
  // composes into a larger run, has to be one the catalog still carries — a message, or
  // a namespace of them (a composed vocabulary is named by its namespace).
  const escapes = names.flatMap((n) => [
    ...(SURFACES[n].viaAttribute ?? []),
    ...(SURFACES[n].composed ?? []).map(composedKey),
  ]);
  const carried = (k: string): boolean => live.has(k) || [...live].some((l) => l.startsWith(`${k}.`));
  expect(escapes.filter((k) => !carried(k))).toEqual([]);
  expect(Object.keys(OUT_OF_SCOPE).filter((ns) => !(ns in en))).toEqual([]);
});

// ---- the surfaces -----------------------------------------------------------

test("the consent gate shows its disclaimer, both actions and the acceptance line", async ({ page }) => {
  await stubTauriBoot(page);
  // The shared stub pre-accepts so every other spec skips the gate; this is the
  // one that wants it, so drop the flag after the stub has written it.
  await page.addInitScript(() => localStorage.removeItem("urx-disclaimer-accepted"));
  await page.goto("/");
  await expect(page.locator("#consent")).toBeVisible();
  // Focus opens on Agree, so the description is what tells a screen reader what agreeing accepts.
  await expect(page.locator("#consent")).toHaveAccessibleDescription(
    /^URX Router can write settings .* By continuing, you accept this risk\.$/,
  );

  const inv = inventoryOf("consent");
  await inv.take(page, "#consent");
  expectComplete("consent", inv);
});

test("the drag & drop overlay names what it takes", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["{}"], "plan.json", { type: "application/json" }));
    window.dispatchEvent(new DragEvent("dragenter", { dataTransfer: transfer, bubbles: true, cancelable: true }));
  });
  await expect(page.locator("#dropzone")).toBeVisible();

  const inv = inventoryOf("dropzone");
  await inv.take(page, "#dropzone");
  expectComplete("dropzone", inv);
});

test("the load report shows all three framings and both Copy faces", async ({ page }) => {
  const inv = inventoryOf("loadReport");
  // Clipboard access is unavailable in this context, and the modal falls back to
  // selecting the report instead of reporting "Copied" — so the write is stubbed
  // to resolve, which is the state a desktop press is in.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.resolve() } });
  });

  // A refusal: the plan is not loaded, and nothing offers to load it anyway.
  await page.goto("/?plan=z!!!not-deflate");
  await expect(page.locator("#load-report")).toBeVisible();
  await inv.take(page, "#load-report");
  await page.click("#load-report-copy");
  await expect(page.locator("#load-report-copy")).toHaveText("Copied");
  await inv.take(page, "#load-report");

  // A warning: an insert-FX slot collision, which the plan can be opened despite.
  const slotPlan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { ch1: { insertFx: 256 }, ch2: { insertFx: 256 } },
  };
  await page.goto(`/?plan=${planParam(slotPlan)}`);
  await expect(page.locator("#load-report-proceed")).toBeVisible();
  await inv.take(page, "#load-report");

  // The read-only device comparison borrows the same modal under its own framing.
  await stubTauriDevice(page, { experimental: true });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-device");
  await page.click("#btn-compare");
  await expect(page.locator("#load-report-title")).toHaveText("Device comparison");
  await inv.take(page, "#load-report");

  expectComplete("loadReport", inv);
});

// One document the load repairs every way it can: two on/off values written as numbers, two FX
// values bounded and two dropped, no STREAMING source, sends listed without a level, two
// STEREO-linked pairs whose members disagree, two send pans into a MIX whose Pan Link is on, two
// COMP 1-knobs that are on beside an attack they never run with (the pair copy carries CH 1's
// onto CH 2), an M.B.Comp 1-knob that is on beside an Out Gain it never runs with (one, since the
// output dynamics slot is one), two node colours that are not the unit's, and two names the load rewrites — two or
// more of each,
// since a counted note is read in its plural wording. The Pan Link is one of
// the numbers, so the send pans are set only because the conversion ran first.
test("the status line after a load names every repair the load made", async ({ page }) => {
  const revxLpf = fxParams(0).find((d) => d.key === "revxLpf")!;
  const delayLpf = fxParams(1024).find((d) => d.key === "delayLpf")!;
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [
      { from: "ch1:out", to: "bus.stereo:in", kind: "send", params: { pan: -13 } },
      { from: "ch2:out", to: "bus.stereo:in", kind: "send", params: { pan: 20 } },
      { from: "ch1:out", to: "bus.mix1:in", kind: "send", params: { pan: 40 } },
      { from: "ch2:out", to: "bus.mix1:in", kind: "send", params: { pan: 40 } },
    ],
    nodeParams: {
      "bus.fx1": { fxEffect: { type: 0, params: { revxLpf: revxLpf.rawMin! - 1, revxHpf: false } } },
      "bus.fx2": { fxEffect: { type: 1024, params: { delayLpf: delayLpf.rawMin! - 1, delayHiRatio: false } } },
      "bus.mix1": { panLink: 1 },
      "bus.stereo": { insertFx: 1792, insertFxOn: true, insertFxParams: { "mbc:6": 1, "mbc:26": 59 } },
      ch1: { stereoLink: true, panBal: 0, comp: { oneKnob: true, attack: 10 } },
      ch2: { hpf: true },
      ch3: { hpf: 0, stereoLink: true, panBal: 0 },
      ch4: { hpf: true },
    },
    nodeColors: { ch1: "#ff0000", ch2: "url(https://example.invalid/x)" },
    nodeNames: { ch1: "Long name past eight", ch2: "Vo\u0001x" },
  };
  await page.goto(`/?plan=${planParam(plan)}`);
  await expect(page.locator("#statusbar")).toContainText(en.status.planLoaded);

  const inv = inventoryOf("loadStatus");
  await inv.take(page, "#statusbar");
  expectComplete("loadStatus", inv);
});

test("the rate-choice modal shows all three answers and the high-rate note", async ({ page }) => {
  const inv = inventoryOf("rateChoice");
  const startWrite = async (): Promise<void> => {
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await page.click("#btn-device");
    await page.click("#btn-write");
    await expect(page.locator("#rate-choice")).toBeVisible();
  };

  await stubTauriDevice(page, { values: { 766: 96000, 848: 1 } });
  await startWrite();
  await inv.take(page, "#rate-choice");

  // The extra note appears only when the rate the write would settle on costs the
  // plan a feature, which 192 kHz does (stereo CH EQ is forced off there). It is
  // the DEVICE's rate that decides, so the plan's is left where the stub puts it.
  await stubTauriDevice(page, { values: { 766: 192000, 848: 1 } });
  await startWrite();
  await inv.take(page, "#rate-choice");

  // The release arm's own note, which appears only when writing the PLAN's rate would cost
  // the recorder tracks it currently holds. So the device stays low (48 kHz, nothing to
  // lose by adopting), the recorder is full (839 counts stereo pairs: 8 is 16 tracks) and
  // the plan is put on a rate that cannot carry them.
  await stubTauriDevice(page, { values: { 766: 48000, 848: 1, 839: 8 } });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await chooseOption(page.locator("#rate-picker"), "96000");
  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect(page.locator("#rate-choice")).toBeVisible();
  await inv.take(page, "#rate-choice");

  // The adopt arm's own line, which appears only when the device's rate rules out an insert
  // the plan holds: Pitch Fix stops at 48 kHz and the device is on 192.
  await stubTauriDevice(page, { values: { 766: 192000, 848: 1 } });
  await page.goto(
    `/?plan=${planParam({
      format: "urx-router-plan",
      version: 2,
      modelId: "URX44V",
      connections: [],
      nodeParams: { ch1: { insertFx: 512, insertFxOn: true } },
    })}`,
  );
  await expect(page.locator("#statusbar")).toContainText(en.status.planLoaded);
  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect(page.locator("#rate-choice-adopt-note")).toBeVisible();
  await inv.take(page, "#rate-choice");

  // …and its line for a bus on Flex12GEQ, which runs only up to 48 kHz: the device is on 96.
  await stubTauriDevice(page, { values: { 766: 96000, 848: 1 } });
  await page.goto(
    `/?plan=${planParam({
      format: "urx-router-plan",
      version: 6,
      modelId: "URX44V",
      connections: [],
      nodeParams: { "bus.mix1": { eqType: 2 } },
    })}`,
  );
  await expect(page.locator("#statusbar")).toContainText(en.status.planLoaded);
  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect(page.locator("#rate-choice-adopt-note")).toBeVisible();
  await inv.take(page, "#rate-choice");

  expectComplete("rateChoice", inv);
});

// The cargo-about structure in miniature, as licenses.spec.ts builds it. A copy
// rather than a shared fixture: Playwright refuses one spec importing another, and
// lifting twelve lines of HTML into a module of its own would owe the reusable-assets
// index a row for something nothing else will reach for.
// Three crates and two texts, because the count line is written in the plural and
// the singular is a branch the catalog probe does not yield.
const NOTICE = `<html><body><main class="container"><ul class="licenses-list">
  <li class="license"><h3 id="Apache-2.0">Apache License 2.0</h3>
    <ul class="license-used-by"><li><a href="#">alpha 1.0.0</a></li><li><a href="#">beta 2.1.0</a></li></ul>
    <pre class="license-text">APACHE TEXT ONE</pre></li>
  <li class="license"><h3 id="Apache-2.0">Apache License 2.0</h3>
    <ul class="license-used-by"><li><a href="#">gamma 0.3.0</a></li></ul>
    <pre class="license-text">APACHE TEXT TWO</pre></li>
</ul></main></body></html>`;

test("the licenses modal shows its title, the family meta and its close action", async ({ page }) => {
  await stubTauriBoot(page, { third_party_licenses: NOTICE });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-file");
  await page.click("#btn-licenses");
  await expect(page.locator("#licenses-modal")).toBeVisible();

  const inv = inventoryOf("licenses");
  await inv.take(page, "#licenses-modal");
  expectComplete("licenses", inv);
});

// Where a message goes when the dialog it was routed to could not be raised. The stub rejects
// any command it was not taught, and `plugin:dialog|message` is deliberately not among the ones
// this test teaches it — that IS the shape the box exists for. The licenses notice is
// unparseable, so the File menu's own error path is what raises one.
test("the error box shows what a dialog that could not be raised was carrying", async ({ page }) => {
  await stubTauriBoot(page, { third_party_licenses: "<html><body></body></html>" });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-file");
  await page.click("#btn-licenses");
  await expect(page.locator("#error-box-modal")).toBeVisible();

  const inv = inventoryOf("errorBox");
  await inv.take(page, "#error-box-modal");
  expectComplete("errorBox", inv);
});

test("the device setup screen shows every page, on the model that has it and the one that does not", async ({
  page,
}) => {
  const inv = inventoryOf("deviceSetup");
  const openSetup = async (): Promise<void> => {
    await page.click("#btn-device");
    await page.click("#btn-device-setup");
    await expect(page.locator("#device-setup-modal")).toBeVisible();
  };

  // The URX44V has every page, so this pass covers the notes that describe them.
  await stubTauriDevice(page);
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await openSetup();
  await inv.take(page, "#device-setup-modal");
  // Two edits reveal the footer's pending count, which nothing else prints. Two,
  // not one: the count is written in the plural, and its singular form is a branch
  // the catalog probe does not yield.
  await page.locator("#device-setup-brightness").fill("3");
  await page.locator("#device-setup-brightness").dispatchEvent("change");
  await chooseOption(page.locator("#device-setup-apo-time"), { index: 1 });
  await expect(page.locator("#device-setup-pending")).toContainText("unapplied changes");
  await inv.take(page, "#device-setup-modal");

  // A unit holding a knob Function the catalog does not have, which the screen offers as unknown. (A Time Zone
  // index past the city list is a value the control package refuses, so the screen does not open on one.)
  await stubTauriDevice(page, { strings: { "770:0": "Warp Drive" } });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await openSetup();
  await inv.take(page, "#device-setup-modal");

  // The URX22 has neither Date/Time nor HDMI, and says so where those pages were.
  await stubTauriDevice(page, { model: "URX22" });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX22");
  await openSetup();
  await inv.take(page, "#device-setup-modal");

  expectComplete("deviceSetup", inv);
});

test("the channel tuning screens show every processor, both displays and their notes", async ({ page }) => {
  const inv = inventoryOf("dynScreen");
  // The inspector's own section headings, as dyntuning.spec.ts addresses them.
  const SECTION_OF = { gate: /^GATE$/, comp: /^COMP$/, eq: /^EQ$/, ducker: /^Ducker$/, ssmcs: /^SSMCS$/ };

  await page.addInitScript(() => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-model", "URX44V");
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");

  const box = page.locator("#dyn-screen-box");
  /** The 1-knob switch of whichever screen is open: its section by the heading, then the
   *  row by its own label — COMP's section carries Auto Makeup above it, and that is an
   *  ON/OFF pair too. */
  const oneKnobSwitch = () =>
    box
      .locator(".prefs-section")
      .filter({ has: page.locator("h3", { hasText: "1-knob" }) })
      .locator(".prefs-row")
      .filter({ has: page.locator(".lbl", { hasText: /^ON$/ }) });

  const inspectorSection = (kind: keyof typeof SECTION_OF) =>
    page.locator("#inspector .insp-section", { has: page.locator("summary", { hasText: SECTION_OF[kind] }) });

  const openFromInspector = async (kind: keyof typeof SECTION_OF, id = "ch1"): Promise<void> => {
    await page.locator(`#graph-host g.node[data-id="${id}"]`).click();
    const sec = inspectorSection(kind);
    if (!(await sec.evaluate((el) => (el as HTMLDetailsElement).open))) await sec.locator("summary").click();
    // The button that opens the screen is part of the feature's display surface,
    // and it is the only place its "…screen" wording appears.
    await inv.take(page, "#inspector");
    await sec.locator(`#btn-${kind}-screen`).click();
    await expect(box).toBeVisible();
  };

  /** Switch a processor on from the Inspector section that carries its launcher. GATE,
   *  COMP and a ducker all ship OFF, and an off processor's screen says so on the line
   *  where its figure would otherwise be explained — so both states have to be driven or
   *  one of the two messages is never displayed. */
  const setOn = async (kind: keyof typeof SECTION_OF, id = "ch1"): Promise<void> => {
    await page.locator(`#graph-host g.node[data-id="${id}"]`).click();
    const sec = inspectorSection(kind);
    if (!(await sec.evaluate((el) => (el as HTMLDetailsElement).open))) await sec.locator("summary").click();
    await sec.getByRole("button", { name: "ON", exact: true }).first().click();
  };

  for (const kind of ["gate", "comp"] as const) {
    // Off, which is how the unit ships them: the line under the display says nothing here
    // reaches the signal.
    await openFromInspector(kind);
    await inv.take(page, "#dyn-screen-modal");
    await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

    // …and on, where the line is the figure's own. One state each beyond that, not two:
    // the plot and the lane rack are both on screen from the open, so there is no display
    // mode to walk.
    await setOn(kind);
    await openFromInspector(kind);
    await inv.take(page, "#dyn-screen-modal");
    // COMP's 1-knob hands three values over to the device, which is the one state
    // that tags a row as device-driven.
    if (kind === "comp") {
      await oneKnobSwitch().locator("button", { hasText: "ON" }).click();
      await expect(page.locator("#dyn-oneknob-level")).toBeEnabled();
      await inv.take(page, "#dyn-screen-modal");
    }
    await page.locator("#dyn-screen-modal .consent-btn-secondary").click();
  }

  await openFromInspector("eq");
  await inv.take(page, "#dyn-screen-modal");
  // A band whose filter type is fixed, and one whose type leaves Q unused, are
  // both marked — the markers on the response are what reach them.
  for (let band = 0; band < 4; band++) {
    await pickBand(page, band);
    await inv.take(page, "#dyn-screen-modal");
  }
  // The EQ's own 1-knob replaces the band block with the note explaining why.
  await box
    .locator(".prefs-section")
    .filter({ has: page.locator("h3", { hasText: "1-knob" }) })
    .locator("button", { hasText: "ON" })
    .click();
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  // DUCKER opens on the ducker node rather than on a channel, so it is reached from
  // that node's own inspector section. Both key states are driven: the default plan
  // wires CH 1 to every ducker, so the lane names it first, and the wire is then
  // deleted so the lane can say there is none — a state the unit really has, and one
  // it reports as engaged rather than as silence.
  const openDucker = () => openFromInspector("ducker", "out.ducker1");

  // Off first, which is how a ducker ships, then on — the same pair GATE and COMP take.
  await openDucker();
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  await setOn("ducker", "out.ducker1");
  await openDucker();
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  await selectWire(page, "ch1:out", "out.ducker1:in");
  await page.keyboard.press("Delete");
  await openDucker();
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  // The morphing strip replaces COMP and the 4-band EQ, so its three faces are reached
  // by switching the channel's bank first. Once open they move between each other from
  // the title row, which is where the face labels are.
  await page.locator('#graph-host g.node[data-id="ch1"]').click();
  await chooseOption(page.locator("#inspector .param", { hasText: "COMP/EQ Type" }).locator("select"), "1");
  await openFromInspector("ssmcs");
  await inv.take(page, "#dyn-screen-modal");
  await page.click("#dyn-face-ssmcs-comp");
  await inv.take(page, "#dyn-screen-modal");
  // This face is two of the bank bar's segments: the transfer curve above, and the
  // side-chain filter, whose hint is the only place its message is shown.
  await page.click("#dyn-mode-sidechain");
  await inv.take(page, "#dyn-screen-modal");
  await page.click("#dyn-face-ssmcs-eq");
  // A shelf band is what tags a Q row as unread; MID is the one that reads it.
  for (let band = 0; band < 3; band++) {
    await pickBand(page, band);
    await inv.take(page, "#dyn-screen-modal");
  }

  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  // INS FX is not reached from a section of its own: what the screen shows is whichever
  // effect the node HOLDS, so the way in appears beside the Insert FX selector once one is
  // selected, and the launcher's own wording is only on screen from that moment.
  const openInsFx = async (id: string, effect: string, faces: string[] = [], bypass = false): Promise<void> => {
    await page.locator(`#graph-host g.node[data-id="${id}"]`).click();
    await openInsertFxSection(page);
    await chooseOption(page.locator("#inspector .param", { hasText: "EFFECT TYPE" }).locator("select"), {
      label: effect,
    });
    // Bypassing is a state of the screen, not of the Inspector: the note under the
    // display is the only place the app says the values are still editable while nothing
    // they are set to reaches the signal.
    // Insert FX is an on-state section like GATE / COMP / EQ, so its bypass row is the
    // section's own toggle — no label of its own, the header being its name.
    const ifxSection = insertFxSection(page);
    if (bypass) {
      await ifxSection.locator(".sec-body .toggle").getByRole("button", { name: "OFF", exact: true }).click();
      // …and switching it off folds the section, as switching GATE off folds its own. The
      // launcher inside is still offered — a held effect that is not running is still an
      // effect to tune — so the header is pressed to get back to it.
      await ifxSection.locator("summary").click();
    }
    await inv.take(page, "#inspector");
    // The launcher is inside the section, which is folded whenever the effect is not
    // engaged — a readback or a bypass both leave it that way.
    if (!(await ifxSection.evaluate((d) => (d as HTMLDetailsElement).open))) {
      await ifxSection.locator("summary").click();
    }
    await page.locator("#btn-insfx-screen").click();
    await expect(box).toBeVisible();
    await inv.take(page, "#dyn-screen-modal");
    for (const face of faces) {
      await page.click(face);
      await inv.take(page, "#dyn-screen-modal");
    }
    await page.locator("#dyn-screen-modal .consent-btn-secondary").click();
  };
  // Both sides of the pair, because an insert effect sits BEFORE the fader on a channel
  // and AFTER it on a bus — two different output taps, and only one of them is on screen
  // at a time.
  await openInsFx("ch2", "Compander-H");
  await openInsFx("bus.mix1", "Compander-S");
  // A guitar amp is one face — the cabinet sits on it between the amp and Output — and it
  // is the only place the tag on its modulation rows is on screen at all.
  await openInsFx("ch1", "Clean");
  // Pitch Fix is one face, and the only place the note strip and the MIDI Control row
  // appear. Driven through BOTH of its states: from Setting on, the notes the correction
  // aims at come from a port of the unit's own, and the mask is the unit's — which is the
  // only place the pill that says so is on screen.
  await openInsFx("ch3", "Pitch Fix");
  await page.locator('#graph-host g.node[data-id="ch3"]').click();
  await openInsertFxSection(page);
  await page.locator("#btn-insfx-screen").click();
  await expect(box).toBeVisible();
  await chooseOption(
    box.locator(".prefs-row", { has: page.getByText("MIDI Control", { exact: true }) }).locator("select"),
    { label: "Real Time" },
  );
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();
  // Back to the strip that already holds it: the compander takes a device-wide 1-of slot,
  // so a third channel cannot select one while CH 2 has it.
  await openInsFx("ch2", "Compander-H", [], true);
  // The multi-band compressor: four faces, and the band ones are the only place its three
  // reduction lanes appear. On the bus that already holds a compander, since the two share
  // that same 1-of slot.
  await openInsFx("bus.mix1", "M.B.Comp", [
    "#dyn-face-insfx-low",
    "#dyn-face-insfx-mid",
    "#dyn-face-insfx-high",
    "#dyn-face-insfx-main",
  ]);

  // …and with one band's own Bypass on, which is the other state that replaces the line
  // under the display. Seeded through the plan rather than by pressing the control, so the
  // face opens already in it: the note is what this pass is here to see, and a press would
  // put the assertion behind a rebuild.
  const bandBypass = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { "bus.mix1": { insertFx: 1792, insertFxOn: true, insertFxParams: { "12": 1 } } },
  };
  await page.goto(`/?plan=${planParamZ(bandBypass)}`);
  await page.locator('#graph-host g.node[data-id="bus.mix1"]').click();
  await openInsertFxSection(page);
  await page.locator("#btn-insfx-screen").click();
  await expect(box).toBeVisible();
  await page.click("#dyn-face-insfx-low");
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  // …and with the unit's own 1-knob on, which is the state that replaces the line under the
  // display. There is no control for it — the app never writes it — so the plan is what puts
  // it there.
  const oneKnob = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { "bus.mix1": { insertFx: 1792, insertFxOn: true, insertFxParams: { "6": 1, "7": 24 } } },
  };
  await page.goto(`/?plan=${planParamZ(oneKnob)}`);
  await page.locator('#graph-host g.node[data-id="bus.mix1"]').click();
  await openInsertFxSection(page);
  await page.locator("#btn-insfx-screen").click();
  await expect(box).toBeVisible();
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  // The FX EFFECT screen: three parameter families behind one EFFECT TYPE, and the two rows
  // whose tag says the unit is the one setting them. Reached from the Inspector, whose
  // launcher is the only place this screen's "…screen" wording appears.
  const openFx = async (nodeId: string): Promise<void> => {
    await page.locator(`#graph-host g.node[data-id="${nodeId}"]`).click();
    const sec = page.locator("#inspector .insp-section", {
      has: page.locator("summary", { hasText: /^FX Effect$/ }),
    });
    if (!(await sec.evaluate((el) => (el as HTMLDetailsElement).open))) await sec.locator("summary").click();
    await inv.take(page, "#inspector");
    await sec.locator("#btn-fx-screen").click();
    await expect(box).toBeVisible();
  };
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  // FX 1 out of the factory: a Rev-X, which is knobs alone and carries no tag.
  await openFx("bus.fx1");
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  // FX 2 holds Mono Delay, whose Sync switch decides which of two rows the unit owns —
  // with it off the note value goes unread, with it on the delay time is recomputed. Both
  // states, because each prints a different tag and neither row is ever removed.
  await openFx("bus.fx2");
  await inv.take(page, "#dyn-screen-modal");
  await box
    .locator(".prefs-row", { has: page.getByText("Sync", { exact: true }) })
    .getByRole("button")
    .first()
    .click();
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  // Flex12GEQ, on a MIX: chosen in the Inspector, which is where its launcher's wording appears.
  // Its side's [GEQ] off for the note that says so, then twelve bands away from 0 dB for the tag
  // that shuts the rest — which a fader one card wide carries as its tooltip and its description.
  const eqSec = inspectorSection("eq");
  await page.locator('#graph-host g.node[data-id="bus.mix1"]').click();
  if (!(await eqSec.evaluate((el) => (el as HTMLDetailsElement).open))) await eqSec.locator("summary").click();
  await chooseOption(eqSec.locator('.param[data-param-label="EQ Type"] select'), "2");
  await inv.take(page, "#inspector");
  await eqSec.locator("#btn-geq-screen").click();
  await expect(box).toBeVisible();
  await inv.take(page, "#dyn-screen-modal");
  const geqButton = box.locator(".prefs-row").filter({ has: page.locator(".lbl", { hasText: /^GEQ$/ }) });
  await geqButton.getByRole("button", { name: "OFF", exact: true }).click();
  await inv.take(page, "#dyn-screen-modal");
  await geqButton.getByRole("button", { name: "ON", exact: true }).click();
  for (let x = 0; x < 12; x++) {
    await box.locator(`.gt-fader[data-dyn-fader="band${x}"] input`).focus();
    await page.keyboard.press("ArrowDown");
  }
  await expect(box.locator('.gt-fader[data-dyn-fader="band20"] input')).toBeDisabled();
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  // …and STEREO's during Live sync, where its bands above 20 Hz are the unit's alone and its note
  // says so (its side's [GEQ] on, or the side-off note would stand in its place), and where the
  // unit can put the bus back on 4band PEQ under the open screen.
  await stubTauriDevice(page, {
    commands: LIVE_COMMANDS,
    values: {
      766: 48000,
      848: 0,
      [PARAMS.STEREO_EQ_TYPE.id]: 2,
      [PARAMS.STEREO_EQ_ON.id]: 1,
      [PARAMS.STEREO_GEQ_ON.id]: 1,
    },
  });
  await page.addInitScript(() => localStorage.setItem("urx-disclaimer-accepted", "1"));
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await page.locator('#graph-host g.node[data-id="bus.stereo"]').click();
  if (!(await eqSec.evaluate((el) => (el as HTMLDetailsElement).open))) await eqSec.locator("summary").click();
  await eqSec.locator("#btn-geq-screen").click();
  await expect(box.locator('.gt-fader[data-dyn-fader="band1"] input')).toBeDisabled();
  await inv.take(page, "#dyn-screen-modal");
  for (const y of [0, 1]) await setDeviceValue(page, PARAMS.STEREO_EQ_TYPE.id, y, 0);
  await notifyParam(page, PARAMS.STEREO_EQ_TYPE.id, 0, 0);
  await expect(box).toContainText(en.dynTuning.geq.notSelected);
  await inv.take(page, "#dyn-screen-modal");
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();

  expectComplete("dynScreen", inv);
});

test("the Preferences modal shows every section in both the browser and the desktop build", async ({ page }) => {
  const inv = inventoryOf("prefs");

  // Browser: the desktop-gated rows render locked, which is where the tag prints.
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-prefs");
  await expect(page.locator("#prefs-modal")).toBeVisible();
  await inv.take(page, "#prefs-modal");
  await inv.take(page, "#btn-prefs");

  // Desktop, under experimental mode (one note in the device section names the
  // diagnostics' coverage and appears nowhere else). The manual update check has
  // three answers, all three of which the row prints, and the sleep hold can be
  // refused by the OS — a state only a Live sync session can reach, since with no
  // session the toggle stores the preference and never asks.
  await stubTauriDevice(page, { experimental: true, commands: LIVE_COMMANDS });
  await page.addInitScript(() => {
    const internals = (
      window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, ...args: unknown[]) => Promise<unknown> } }
    ).__TAURI_INTERNALS__;
    const invoke = internals.invoke.bind(internals);
    // The outcome is read per call and the answer is HELD until the test releases
    // it, so the in-flight wording is on screen for exactly as long as the test
    // needs rather than for a guessed number of milliseconds.
    // Its own answers settle through the stub's queue, as the stub's do.
    const w = window as unknown as { __update: string; __releaseUpdate: () => void };
    internals.invoke = (cmd: string, ...rest: unknown[]) => {
      if (cmd === "plugin:updater|check")
        return window.__urxAnswerLater(
          cmd,
          new Promise((resolve, reject) => {
            w.__releaseUpdate = () => {
              if (w.__update === "none") resolve(null);
              else if (w.__update === "fail") reject(new Error("network unreachable"));
              else resolve({ version: "9.9.9", currentVersion: "1.0.0" });
            };
          }),
        );
      // Declining the offered update keeps the modal open on the version note.
      if (cmd === "plugin:dialog|confirm") return window.__urxAnswerLater(cmd, Promise.resolve(false));
      if (cmd === "set_keep_awake")
        return window.__urxAnswerLater(cmd, Promise.reject(new Error("PowerCreateRequest failed")));
      return invoke(cmd, ...rest);
    };
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const ownAnswers = ["plugin:dialog|confirm", "set_keep_awake", "self_test_requested"];
  expect(await answerTimingOf(page, ownAnswers)).toEqual({ inSendingTask: [], order: ownAnswers });
  await page.click("#btn-prefs");
  await expect(page.locator("#prefs-modal")).toBeVisible();
  await inv.take(page, "#prefs-modal");

  // All three answers the check can come back with. The row is re-runnable in
  // place — every outcome re-enables the button and leaves the modal open — so
  // this needs no reload between them.
  const checkUpdate = async (outcome: string, settled: RegExp): Promise<void> => {
    await page.evaluate((v) => ((window as unknown as { __update: string }).__update = v), outcome);
    await page.click("#prefs-update-now");
    await expect(page.locator("#prefs-update-note")).toHaveText("Checking…");
    await inv.take(page, "#prefs-modal");
    await page.evaluate(() => (window as unknown as { __releaseUpdate: () => void }).__releaseUpdate());
    await expect(page.locator("#prefs-update-note")).toHaveText(settled);
    await inv.take(page, "#prefs-modal");
  };
  await checkUpdate("declined", /9\.9\.9/);
  await checkUpdate("none", /up to date/);
  await checkUpdate("fail", /failed/);

  // The refused hold, whose reason lands on the note under the row. The OS is only
  // asked while a session is up: with none running the toggle stores the preference
  // and nothing can refuse it.
  await page.click("#prefs-modal .consent-btn-secondary");
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
  await page.click("#btn-prefs");
  await page.click('#prefs-prevent-sleep button:has-text("ON")');
  await expect(page.locator("#prefs-sleep-error")).not.toHaveText("");
  await inv.take(page, "#prefs-modal");

  // The experimental row turned off on a page that started with it on: the restart note for turning it off.
  await page.click('#prefs-experimental button:has-text("OFF")');
  await expect(page.locator("#prefs-experimental-restart")).toBeVisible();
  await inv.take(page, "#prefs-modal");

  // Desktop with experimental mode off: the experimental row's restart note for turning it on.
  const plain = await page.context().newPage();
  await stubTauriBoot(plain);
  await plain.goto("/");
  await expect(plain.locator("#model-picker")).toHaveValue("URX44V");
  await plain.click("#btn-prefs");
  await plain.click('#prefs-experimental button:has-text("ON")');
  await expect(plain.locator("#prefs-experimental-restart")).toBeVisible();
  await inv.take(plain, "#prefs-modal");
  await plain.close();

  expectComplete("prefs", inv);
});

test("the toolbar and its three menus show every entry, in each of their states", async ({ page }) => {
  const inv = inventoryOf("toolbar");

  const takeMenus = async (): Promise<void> => {
    await inv.take(page, "#toolbar");
    for (const [trigger, panel] of [
      ["#btn-file", "#file-menu"],
      ["#btn-device", "#device-menu"],
      ["#btn-view", "#view-menu"],
    ]) {
      await page.click(trigger);
      await inv.take(page, panel);
      await page.keyboard.press("Escape");
    }
  };

  // A desktop shell with experimental mode on: every menu entry is present at once.
  await stubTauriDevice(page, {
    experimental: true,
    commands: LIVE_COMMANDS,
    values: { 766: 48000, 848: 1 },
    confirm: "Ok",
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await takeMenus();

  // Both states of the two View toggles, whose labels stay put while aria-checked moves.
  await page.click("#btn-view");
  await page.click("#btn-hide-off");
  await page.click("#btn-view");
  await page.click("#btn-labels");
  await takeMenus();

  // Live sync: the toggle's hint, and the on-air tally that only a session prints.
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#live-tally")).toBeVisible();
  await takeMenus();
  await page.click("#btn-device");
  await page.click("#btn-live");

  // The clock badge reads the device on the write path, and each of its three
  // states carries a hint of its own: unknown until the read lands (above), then
  // whichever of on / off the unit answered. The rate matches the plan in both, so
  // nothing has to be settled first.
  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect(page.locator("#follow-usb")).toHaveAttribute("aria-pressed", "true");
  await inv.take(page, "#toolbar");

  await stubTauriDevice(page, {
    experimental: true,
    values: { 766: 48000, 848: 0 },
    // The self-test below confirms before it starts; the other three do not.
    confirm: "Ok",
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect(page.locator("#follow-usb")).toHaveAttribute("aria-pressed", "false");
  await inv.take(page, "#toolbar");

  // Each device action renames itself while it runs. A read that never answers is
  // what holds one open: the four are started in turn, each on a fresh load, and
  // the menu is reopened to read the label the entry now carries.
  await page.addInitScript(() => {
    const internals = (
      window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, ...args: unknown[]) => Promise<unknown> } }
    ).__TAURI_INTERNALS__;
    const invoke = internals.invoke.bind(internals);
    internals.invoke = (cmd: string, ...rest: unknown[]) =>
      cmd === "vd_get" ? new Promise(() => {}) : invoke(cmd, ...rest);
  });
  for (const entry of ["#btn-fetch", "#btn-write", "#btn-compare", "#btn-selftest"]) {
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await page.click("#btn-device");
    await page.click(entry);
    await page.click("#btn-device");
    await expect(page.locator(entry)).toContainText("Cancel");
    await inv.take(page, "#device-menu");
    await page.keyboard.press("Escape");
  }

  expectComplete("toolbar", inv);
});

test("the console popovers name what they set", async ({ page }) => {
  const inv = inventoryOf("consolePopovers");
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-view-console");
  await expect(page.locator("#console-host")).toBeVisible();

  const ch1 = page.locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) });
  await ch1.locator(".con-tap").click();
  await expect(page.locator(".con-tappop")).toBeVisible();
  await inv.take(page, ".con-tappop");
  await page.keyboard.press("Escape");

  await ch1.locator(".con-panbtn").click();
  await expect(page.locator(".con-spop")).toBeVisible();
  await inv.take(page, ".con-spop");
  await page.keyboard.press("Escape");

  // The INS FX type popover, driven through both states it has. Empty first — the list
  // and its heading — then again with CH 1 holding an effect, which is what puts
  // "release" beside No Effect. The slot is device-wide, so CH 2 is where "in use" is
  // true: one strip taking an amp is what refuses the whole family on the next.
  const ifx = page.locator(".con-ifxpop");
  await ch1.locator(".con-ifxopen").click();
  await expect(ifx).toBeVisible();
  await inv.take(page, ".con-ifxpop");

  // Choosing opens the effect's screen, which is the point of choosing one; this case is
  // about the list, so it closes the screen and comes back to it.
  await ifx.locator(".irow", { hasText: "Clean" }).first().click();
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();
  await ch1.locator(".con-ifxopen").click();
  await expect(ifx).toBeVisible();
  await inv.take(page, ".con-ifxpop");
  await page.keyboard.press("Escape");

  const ch2 = page.locator(".con-strip", { has: page.getByText("CH 2", { exact: true }) });
  await ch2.locator(".con-ifxopen").click();
  await expect(ifx).toBeVisible();
  await inv.take(page, ".con-ifxpop");

  // The third reason a row can be refused: a STEREO-linked MONO IN pair takes a compander
  // and nothing else. Seeded rather than clicked together, because Signal Type is set in
  // the Inspector and this case is about the CONSOLE's popover — and on CH 3/4, so the
  // amp CH 1 is holding above stays the thing "in use" is said about.
  await page.goto(
    `/?plan=${planParamZ({
      format: "urx-router-plan",
      version: 3,
      modelId: "URX44V",
      connections: [],
      nodeParams: { ch3: { stereoLink: true } },
    })}`,
  );
  await page.click("#btn-view-console");
  await expect(page.locator("#console-host")).toBeVisible();
  const ch3 = page.locator(".con-strip", { has: page.getByText("CH 3", { exact: true }) });
  await ch3.locator(".con-ifxopen").click();
  await expect(ifx).toBeVisible();
  await inv.take(page, ".con-ifxpop");

  expectComplete("consolePopovers", inv);
});

// One mapping per control the model offers, so the window renders the whole
// assignment vocabulary at once: every param token, every processor scope and
// every send target reaches its own row. Addresses are spread over all 16 MIDI
// channels so the list is not one enormous gang; the deliberate gang is added
// separately below, for the two messages only a shared address prints.
function everyControlMapping(): Array<Record<string, unknown>> {
  const model = getModel("URX44V");
  const plan = defaultPlan("URX44V");
  // ONE mono channel into the morphing bank, so both banks' scopes are in the list:
  // a default plan carries no SSMCS channel, and switching every mono channel would
  // take COMP and the 4-band EQ out instead.
  plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, compEqType: COMP_EQ_SSMCS };
  // …and ONE channel HOLDING an insert effect, for the same reason: with none held there is
  // no insert to switch, so the bypass is in no list and its label is printed nowhere.
  plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, insertFx: INSERT_FX_OPTIONS[1].value };
  const controls = listControls(model, plan);
  return controls.map((c, i) => ({
    control: c.id,
    addr: { type: "cc", channel: Math.floor(i / 128) % 16, controller: i % 128 },
    mode: "absolute",
    button: "state",
  }));
}

test("the MIDI window shows its whole shell, both vocabularies and every control label", async ({ page }) => {
  const inv = inventoryOf("midiWindow");
  const mappings = everyControlMapping();
  // Two mappings on one address: the second is a gang member, which is the only
  // state that prints the Linked marker and its explanation. The two are a fader and
  // a switch saved in Pickup, which the load puts back to Absolute and says so on the
  // window's status line — the only state that prints that line.
  expect([mappings[0].control, mappings[1].control]).toEqual(["ch1/level", "ch1/mute"]);
  mappings[0] = { ...mappings[0], mode: "pickup" };
  mappings.push({ ...mappings[0], control: mappings[1].control });
  // A binding no control of this model answers to, on an address of its own: a learn onto
  // it cannot be checked against it, which is the only state that prints that refusal.
  mappings.push({ control: "gone/level", addr: { type: "cc", channel: 14, controller: 0 }, mode: "absolute" });

  await page.context().addInitScript(installAnswerQueue);
  await page.context().addInitScript((list) => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
    localStorage.setItem("urx-model", "URX44V");
    localStorage.setItem("urx-disclaimer-accepted", "1");
    // Seeded once, so the test can empty the list and reload into that state —
    // an init script that rewrote it on every navigation could never get there.
    if (localStorage.getItem("urx-midi") === null)
      localStorage.setItem("urx-midi", JSON.stringify({ models: { URX44V: list } }));
    window.__midiTest = {
      inChannel: null,
      inputPort: null,
      outputPort: null,
      sent: [],
      windowOpened: false,
      openPortsDelayMs: 0,
      openPortsAnswered: 0,
    };
    const relay = new BroadcastChannel("urx-midi-ui");
    let toMain: { onmessage: (d: unknown) => void } | null = null;
    let toWindow: { onmessage: (d: unknown) => void } | null = null;
    relay.onmessage = (e: MessageEvent<{ dir: string; payload: string }>) => {
      if (e.data.dir === "main") toMain?.onmessage(e.data.payload);
      else toWindow?.onmessage(e.data.payload);
    };
    class Channel {
      onmessage: (data: unknown) => void = () => {};
    }
    const internals = {
      Channel,
      invoke: (cmd: string, args: Record<string, unknown>): Promise<unknown> => {
        switch (cmd) {
          case "self_test_requested":
          case "prepare_modified_requested":
          case "reset_storage_requested":
            return Promise.resolve(false);
          case "plugin:updater|check":
            return Promise.resolve(null);
          case "midi_list_inputs":
            return Promise.resolve(["Stub In"]);
          case "midi_list_outputs":
            return Promise.resolve(["Stub Out"]);
          // Keep the input channel: a binding is what prints the "Assigned"
          // line, and a binding needs a message to actually arrive. Installed
          // under `__midiTest`, the shape midi.spec.ts already publishes — this
          // suite has one name for a captured MIDI channel, not three.
          case "midi_open_input":
            window.__midiTest.inChannel = args.channel as Window["__midiTest"]["inChannel"];
            window.__midiTest.inputPort = args.port as string;
            return Promise.resolve(null);
          case "open_midi_window":
          case "close_midi_window":
          case "focus_midi_window":
          case "midi_close_input":
          case "midi_open_output":
          case "midi_close_output":
          case "midi_send":
            return Promise.resolve(null);
          case "midi_window_open":
            return Promise.resolve(false);
          case "midi_ui_attach_main":
            toMain = args.channel as { onmessage: (d: unknown) => void };
            return Promise.resolve(null);
          case "midi_ui_attach_window":
            toWindow = args.channel as { onmessage: (d: unknown) => void };
            return Promise.resolve(null);
          case "midi_ui_to_main":
            relay.postMessage({ dir: "main", payload: args.payload });
            return Promise.resolve(null);
          case "midi_ui_to_window":
            relay.postMessage({ dir: "window", payload: args.payload });
            return Promise.resolve(null);
          default:
            return Promise.reject(new Error(`stub: unhandled command ${cmd}`));
        }
      },
    };
    // The switch above records and answers a command when it is sent; the answer itself
    // settles through the queue the shared stubs settle through.
    const answer = internals.invoke;
    internals.invoke = (cmd, args) => window.__urxAnswerLater(cmd, answer(cmd, args));
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = internals;
  }, mappings);

  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const cmds = ["midi_list_inputs", "stub_unknown_command", "midi_window_open"];
  expect(await answerTimingOf(page, cmds)).toEqual({ inSendingTask: [], order: cmds });
  await page.click("#btn-device");
  await page.click("#btn-midi");
  const win = await page.context().newPage();
  await win.goto("/midi.html");
  await expect(win.locator(".mw-title")).toHaveText("MIDI CONTROL");
  await expect(win.locator(".mw-list tr").first()).toBeVisible();
  await expect(win.locator(".mw-status")).toContainText("Take-in mode set to Absolute on CH 1 CC 0");
  await inv.take(win, "#midi-window");

  // Learn on with nothing armed, then armed at a control: three hints in all,
  // and only one of them is on screen at a time. The port is chosen once the refresh
  // that lists it has been answered.
  await expect(win.locator(".mw-in option")).toHaveCount(2); // None + Stub In
  await chooseOption(win.locator(".mw-in"), "Stub In");
  await win.locator(".mw-learnbtn").click();
  await expect(win.locator(".mw-learnbtn")).toHaveAttribute("aria-pressed", "true");
  await inv.take(win, "#midi-window");
  await page.click("#btn-view-console");
  await page
    .locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) })
    .locator(".con-fader")
    .click();
  await expect(win.locator(".mw-hint")).toContainText("Move a MIDI control");
  await inv.take(win, "#midi-window");
  // The binding lands, and its confirmation is mirrored onto the window's status
  // line — the only place that message is ever printed here. On channel 16, which no
  // seeded binding uses: the address is a new one rather than a gang to join.
  const fader = page.locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) }).locator(".con-fader");
  const move = (bytes: number[][]) =>
    page.evaluate((list) => window.__midiTest.inChannel!.onmessage(list.map((b) => ({ bytes: b }))), bytes);
  await move([
    [0xbf, 100, 64],
    [0xbf, 100, 65],
  ]);
  await expect(win.locator(".mw-status")).toContainText("Assigned");
  await inv.take(win, "#midi-window");
  // A learn the gang rule refuses: CH 1 CC 100 drives a switch (a seeded binding), and the
  // fader is continuous.
  await fader.click();
  await expect(win.locator(".mw-hint")).toContainText("Move a MIDI control");
  await move([
    [0xb0, 100, 64],
    [0xb0, 100, 65],
  ]);
  await expect(win.locator(".mw-status")).toContainText("Not assigned: CH 1 CC 100");
  await inv.take(win, "#midi-window");
  // …and one onto the binding this model does not carry.
  await fader.click();
  await expect(win.locator(".mw-hint")).toContainText("Move a MIDI control");
  await move([
    [0xbe, 0, 64],
    [0xbe, 0, 65],
  ]);
  await expect(win.locator(".mw-status")).toContainText("already drives, is not in the current plan");
  await inv.take(win, "#midi-window");

  // An input-stage assignment whose channel reads no source, or whose source carries no such
  // switch, is inactive, and the row says why in its behaviour column — the only state that
  // prints those lines. The main window opens a plan wiring CH 3 to AUX and nothing else, so
  // CH 3's +48V has no switch to drive and every other channel is on no source.
  await page.goto(
    `/?plan=${planParamZ({
      format: "urx-router-plan",
      version: 1,
      modelId: "URX44V",
      connections: [{ from: "in.aux:out", to: "ch3:in", kind: "source" }],
      nodeParams: {},
    })}`,
  );
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await win.reload();
  await expect(win.locator(".mw-inactive").first()).toBeVisible();
  await inv.take(win, "#midi-window");

  // The empty list, whose own line replaces the table. The window is a view — the
  // main window holds the mappings — so the store is emptied and the main window
  // reloaded onto it before the window asks for state again.
  await page.evaluate(() => localStorage.setItem("urx-midi", JSON.stringify({ models: { URX44V: [] } })));
  await page.reload();
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await win.reload();
  await expect(win.locator(".mw-empty")).toBeVisible();
  await inv.take(win, "#midi-window");

  expectComplete("midiWindow", inv);
});

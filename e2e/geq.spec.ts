// Flex12GEQ (System firmware V1.5): the 31-band graphic EQ an output bus runs in place of its
// 4band PEQ, chosen by the Inspector's EQ Type. The screen's faders make the unit's own moves —
// 0.5 dB steps inside the side's GEQ Limit, and no more than twelve bands away from 0 dB — and
// during Live sync STEREO's bands above 20 Hz are the unit's alone: the control link takes no
// write to them, so they show the unit's value and follow it.
import { test, expect, type Locator, type Page } from "./fixtures";
import { chooseOption } from "./choose-option";
import { planParamZ } from "./plan-param";
import {
  deviceValueOf,
  dialogsOf,
  heldReadsOf,
  LIVE_COMMANDS,
  notifyParam,
  savedFilesOf,
  setDeviceValue,
  setHeldReads,
  setWriteEffect,
  stubTauriDevice,
  writesOf,
} from "./tauri-stub";
import { PARAMS } from "../src/core/control/params";
import { en } from "../src/i18n/en";

const STEREO_TYPE = PARAMS.STEREO_EQ_TYPE.id;
const STEREO_EQ_ON = PARAMS.STEREO_EQ_ON.id;
const STEREO_BAND = PARAMS.STEREO_GEQ_BAND.id;
const STEREO_GEQ_ON = PARAMS.STEREO_GEQ_ON.id;

const node = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"]`);
const box = (page: Page) => page.locator("#dyn-screen-box");
const card = (page: Page, x: number) => box(page).locator(`.gt-fader[data-dyn-fader="band${x}"]`);
const fader = (page: Page, x: number) => card(page, x).locator("input");
const reading = (page: Page, x: number) => card(page, x).locator(".gt-val");
const note = (page: Page) => box(page).locator(".gt-note");
const available = (page: Page) =>
  box(page).locator(".prefs-row", { hasText: en.dynTuning.geq.available }).locator(".param-val");
const eqType = (sec: Locator) => sec.locator('.param[data-param-label="EQ Type"] select');
const linkMenu = (page: Page) => box(page).locator(".prefs-row", { hasText: en.dynTuning.geq.link }).locator("select");

/** The node's EQ section in the Inspector, opened. */
async function eqSection(page: Page, id: string): Promise<Locator> {
  await node(page, id).click();
  const sec = page.locator("#inspector .insp-section", { has: page.locator("summary", { hasText: /^EQ$/ }) });
  if (!(await sec.evaluate((el) => (el as HTMLDetailsElement).open))) await sec.locator("summary").click();
  return sec;
}

const closeScreen = (page: Page) => page.locator("#dyn-screen-modal .consent-btn-secondary").click();

/** Save the plan and read back the document written; the stub must answer the save. */
async function savePlan(page: Page): Promise<{ nodeParams: Record<string, Record<string, unknown>> }> {
  const before = (await savedFilesOf(page)).length;
  await page.evaluate(() => (document.getElementById("btn-save") as HTMLButtonElement).click());
  await expect.poll(async () => (await savedFilesOf(page)).length).toBe(before + 1);
  return JSON.parse((await savedFilesOf(page)).at(-1)!) as { nodeParams: Record<string, Record<string, unknown>> };
}

/** The CONSOLE's EQ Type popover, which an output bus's EQ disclosure opens. */
const typePop = (page: Page) => page.locator(".con-ifxpop");
const busEqOpener = (page: Page, id: string) => page.locator(`.con-eqopen[data-dyn-node="${id}"]`);
const busEqFace = (page: Page, id: string) => page.locator(`[data-ctl="${id}/eqOn"]`);

/** Open a bus's EQ screen from the CONSOLE: its disclosure, then the popover's launcher. */
async function openBusScreen(page: Page, id: string): Promise<void> {
  await busEqOpener(page, id).click();
  await typePop(page).locator(".iopen").click();
}

/** Step a fader with the keyboard, as many presses as `n` says (down for a negative `n`). */
async function step(page: Page, x: number, n: number): Promise<void> {
  await fader(page, x).focus();
  for (let i = 0; i < Math.abs(n); i++) await page.keyboard.press(n > 0 ? "ArrowUp" : "ArrowDown");
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-model", "URX44V");
    localStorage.setItem("urx-disclaimer-accepted", "1");
  });
});

// Thirty-one faders at the size a pointer is owed do not fit beside the controls, so the rack takes
// the whole width and the controls go under it — at the window's minimum and at a wide window alike.
for (const [w, h] of [
  [960, 640],
  [1440, 900],
] as const)
  test(`lays the faders out full width, apart and at 24px, with the controls under them at ${w}px @webkit`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    const sec = await eqSection(page, "bus.mix1");
    await chooseOption(eqType(sec), "2");
    await page.click("#btn-view-console");
    await openBusScreen(page, "bus.mix1");
    await expect(box(page)).toBeVisible();
    const faders = await box(page)
      .locator(".gt-fader input")
      .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON() as DOMRect));
    expect(faders).toHaveLength(31);
    for (const [i, f] of faders.entries()) {
      expect(f.width, `band ${i}`).toBeGreaterThanOrEqual(24);
      if (i) expect(f.left - faders[i - 1].right, `band ${i} clear of the one before`).toBeGreaterThanOrEqual(0);
    }
    const rack = await box(page)
      .locator(".gt-faders")
      .evaluate((e) => e.getBoundingClientRect().toJSON() as DOMRect);
    const controls = await box(page)
      .locator(".prefs-row", { hasText: en.dynTuning.geq.available })
      .evaluate((e) => e.getBoundingClientRect().toJSON() as DOMRect);
    expect(controls.top, "the controls sit under the rack").toBeGreaterThanOrEqual(rack.bottom);
  });

test("the EQ Type picks the screen a bus's EQ opens, and a fader steps 0.5 dB", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const sec = await eqSection(page, "bus.mix1");
  await expect(sec.locator("#btn-eq-screen"), "4band PEQ, as a bus ships").toBeVisible();
  await chooseOption(eqType(sec), "2");
  await expect(sec.locator("#btn-eq-screen")).toHaveCount(0);
  await sec.locator("#btn-geq-screen").click();
  await expect(box(page)).toBeVisible();
  await expect(box(page).locator(".gt-fader")).toHaveCount(31);
  await expect(card(page, 17).locator(".lbl")).toHaveText("1k");

  await step(page, 17, 2);
  await expect(reading(page, 17)).toHaveText("1.0");
  await expect(fader(page, 17), "the re-lock as the band left 0 dB kept the fader focused").toBeFocused();
  await expect(available(page)).toHaveText("11");
  await closeScreen(page);

  // The launcher in the CONSOLE strip's EQ Type popover follows the type too.
  await page.click("#btn-view-console");
  await openBusScreen(page, "bus.mix1");
  await expect(box(page)).toBeVisible();
  await expect(reading(page, 17)).toHaveText("1.0");
});

// The CONSOLE switches a bus's EQ Type the way the INS FX and EFFECT popovers switch theirs: the
// disclosure opens the list, a row writes the type and opens that type's screen, and the face
// names the EQ the bus runs.
test("the CONSOLE's EQ Type popover switches a bus, opens its screen and names it on the face", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-view-console");
  await expect(busEqFace(page, "bus.mix1")).toHaveText(en.console.eq);

  await busEqOpener(page, "bus.mix1").click();
  await expect(typePop(page)).toBeVisible();
  await expect(typePop(page).locator(".ph .cat")).toHaveText(en.inspector.eqType);
  await expect(typePop(page).locator(".irow .nm")).toHaveText(["4band PEQ", "Flex12GEQ"]);
  await expect(typePop(page).locator(".irow", { hasText: "4band PEQ" })).toHaveAttribute("aria-checked", "true");
  await expect(typePop(page).locator(".iopen")).toHaveText(en.dynTuning.eq.open);
  // A second press on the disclosure closes it, as on the INS FX and EFFECT ones.
  await busEqOpener(page, "bus.mix1").click();
  await expect(typePop(page)).toBeHidden();

  await busEqOpener(page, "bus.mix1").click();
  await typePop(page).locator(".irow", { hasText: "Flex12GEQ" }).click();
  await expect(box(page)).toBeVisible();
  await expect(box(page).locator(".gt-fader")).toHaveCount(31);
  await closeScreen(page);
  await expect(busEqOpener(page, "bus.mix1"), "the focus goes back to the disclosure").toBeFocused();
  await expect(busEqFace(page, "bus.mix1")).toHaveText(en.console.geq);
  await expect(busEqFace(page, "bus.mix2"), "a bus left on 4band PEQ").toHaveText(en.console.eq);

  await page.click("#btn-view-graph");
  await expect(eqType(await eqSection(page, "bus.mix1")), "the Inspector reads the same type").toHaveValue("2");
});

test("the CONSOLE's EQ Type popover holds Flex12GEQ off above 48 kHz", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await chooseOption(page.locator("#rate-picker"), "96000");
  await page.click("#btn-view-console");
  await busEqOpener(page, "bus.stereo").click();
  const geq = typePop(page).locator(".irow", { hasText: "Flex12GEQ" });
  await expect(geq).toHaveAttribute("aria-disabled", "true");
  await expect(geq).toHaveAttribute("title", en.inspector.geqRateLocked);
  await expect(geq.locator(".why")).toHaveText(en.console.insFxMax("48 kHz"));
  // `aria-disabled` is what Playwright waits out, so the press is forced through to the row.
  await geq.click({ force: true });
  await expect(typePop(page), "a held row is not a choice").toBeVisible();
  await expect(box(page)).toBeHidden();
  await expect(busEqFace(page, "bus.stereo")).toHaveText(en.console.eq);
});

test("a plan that names no GEQ Link opens each bus with it off, as a unit reset to the factory holds it", async ({
  page,
}) => {
  await page.goto(
    `/?plan=${planParamZ({
      format: "urx-router-plan",
      version: 6,
      modelId: "URX44V",
      connections: [],
      nodeParams: { "bus.stereo": { eqType: 2 }, "bus.mix1": { eqType: 2 }, "bus.mix2": { eqType: 2 } },
    })}`,
  );
  await expect(page.locator("#statusbar")).toContainText(en.status.planLoaded);
  for (const id of ["bus.stereo", "bus.mix1", "bus.mix2"]) {
    const sec = await eqSection(page, id);
    await sec.locator("#btn-geq-screen").click();
    await expect(box(page)).toBeVisible();
    await expect(linkMenu(page), id).toHaveValue("0");
    await closeScreen(page);
  }
});

test("twelve bands away from 0 dB shut the rest until one returns", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const sec = await eqSection(page, "bus.mix2");
  await chooseOption(eqType(sec), "2");
  await sec.locator("#btn-geq-screen").click();
  await expect(box(page)).toBeVisible();

  for (let x = 0; x < 12; x++) await step(page, x, -1);
  await expect(available(page)).toHaveText("0");
  await expect(fader(page, 20)).toBeDisabled();
  await expect(card(page, 20)).toHaveAttribute("title", en.dynTuning.geq.full);
  await expect(fader(page, 20)).toHaveAttribute("aria-description", en.dynTuning.geq.full);
  await expect(fader(page, 3), "a band already in use still moves").toBeEnabled();

  await step(page, 3, 1);
  await expect(reading(page, 3)).toHaveText("0.0");
  await expect(fader(page, 20)).toBeEnabled();
  await expect(available(page)).toHaveText("1");
});

test("a rate above 48 kHz puts a bus back to 4band PEQ, says which, and holds the EQ Type", async ({ page }) => {
  await page.goto(
    `/?plan=${planParamZ({
      format: "urx-router-plan",
      version: 6,
      modelId: "URX44V",
      connections: [],
      nodeParams: { "bus.mix1": { eqType: 2 } },
    })}`,
  );
  await expect(page.locator("#statusbar")).toContainText(en.status.planLoaded);
  await chooseOption(page.locator("#rate-picker"), "88200");
  await expect(page.locator("#statusbar")).toContainText("MIX 1 went back to 4band PEQ");
  const sec = await eqSection(page, "bus.mix1");
  await expect(eqType(sec)).toHaveValue("0");
  await expect(eqType(sec)).toBeDisabled();
  await expect(sec).toContainText(en.inspector.geqRateLocked);
  await expect(sec.locator("#btn-eq-screen")).toBeVisible();
});

// STEREO's bands above 20 Hz never reach the unit, so its screen says so before any session, where
// they still move in the plan; a MIX's, every band of which is written, states the twelve-band rule.
test("STEREO's screen says from the start that its bands above 20 Hz are never sent", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const sec = await eqSection(page, "bus.stereo");
  await chooseOption(eqType(sec), "2");
  await sec.locator("#btn-geq-screen").click();
  await expect(box(page)).toBeVisible();
  await expect(note(page)).toHaveText(en.dynTuning.geq.stereoHint);
  await expect(fader(page, 5), "with no session the plan's value still moves").toBeEnabled();
  await closeScreen(page);

  const mix = await eqSection(page, "bus.mix1");
  await chooseOption(eqType(mix), "2");
  await mix.locator("#btn-geq-screen").click();
  await expect(box(page)).toBeVisible();
  await expect(note(page)).toHaveText(en.dynTuning.geq.hint);
});

test("live, STEREO's bands above 20 Hz show the unit's value, follow it, and are never written", async ({ page }) => {
  await stubTauriDevice(page, {
    commands: LIVE_COMMANDS,
    values: { 766: 48000, 848: 0, [STEREO_TYPE]: 2, [STEREO_EQ_ON]: 1, [STEREO_GEQ_ON]: 1 },
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await setDeviceValue(page, STEREO_BAND, 0, -300, 5);
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });

  const sec = await eqSection(page, "bus.stereo");
  await expect(eqType(sec), "the unit's own type").toHaveValue("2");
  await sec.locator("#btn-geq-screen").click();
  await expect(box(page)).toBeVisible();
  await expect(reading(page, 5), "what the unit holds").toHaveText("-3.0");
  await expect(fader(page, 5)).toBeDisabled();
  await expect(card(page, 5)).toHaveAttribute("title", en.dynTuning.geq.unwritable);
  await expect(fader(page, 0), "the 20 Hz band takes a write").toBeEnabled();
  await expect(note(page), "the same words as before a session").toHaveText(en.dynTuning.geq.stereoHint);

  // A move on the unit's own GEQ screen: the app writes nothing there, so only the follow
  // registration can carry it.
  await setDeviceValue(page, STEREO_BAND, 0, -600, 5);
  await notifyParam(page, STEREO_BAND, 0, -600, 5);
  await expect(reading(page, 5)).toHaveText("-6.0");

  // The 20 Hz band is the session's to write.
  await step(page, 0, 1);
  await expect.poll(() => deviceValueOf(page, STEREO_BAND, 0, 0)).toBe(50);
  expect(await deviceValueOf(page, STEREO_BAND, 0, 5), "and the band above it stays the unit's").toBe(-600);

  // The unit put back on 4band PEQ under the open screen: its values stay, and the screen says
  // they no longer reach the signal.
  for (const y of [0, 1]) await setDeviceValue(page, STEREO_TYPE, y, 0);
  await notifyParam(page, STEREO_TYPE, 0, 0);
  await expect(box(page)).toContainText(en.dynTuning.geq.notSelected);
});

// A switch to Flex12GEQ on the unit's own panel puts STEREO's whole 4band PEQ — each band's ON, the
// LOW and HIGH filter types, Q, frequency and gain — and the EQ 1-knob's type and level back to their
// factory values, turns an EQ 1-knob that was on off, and announces the EQ Type alone. The bus is read
// back on that announcement, so the plan takes what the unit now holds — from that read, not from the
// whole-device read the quiet after it sets off, which is held here.
test("live, a switch to Flex12GEQ on the unit brings the 4band PEQ values it reset into the plan", async ({ page }) => {
  // PARAMS names STEREO's LOW band; each band is five params on (ON, type, Q, frequency, gain), and
  // the 1-knob's ON, type and level sit two, three and four after the EQ ON.
  const ONE_KNOB_ON = STEREO_EQ_ON + 2;
  const ONE_KNOB_TYPE = STEREO_EQ_ON + 3;
  const ONE_KNOB_LEVEL = STEREO_EQ_ON + 4;
  const band = (first: number) => [0, 1, 2, 3].map((b) => first + 5 * b);
  const ON = band(PARAMS.EQ_BAND_ON.id);
  const [LOW_TYPE, , , HIGH_TYPE] = band(PARAMS.EQ_BAND_TYPE.id);
  const Q = band(PARAMS.EQ_BAND_Q.id);
  const FREQ = band(PARAMS.EQ_BAND_FREQ.id);
  const GAIN = band(PARAMS.EQ_BAND_GAIN.id);
  // In the unit's own units: Q × 100, frequency × 10 Hz, gain in hundredths of a dB. Before the
  // switch: the 1-knob on with Loudness at level 10, every band off, Peaking LOW and HIGH bands,
  // Q 2.00, 250 Hz / 500 Hz / 2 kHz / 5 kHz and +2.0 / −2.0 / +0.5 / −0.5 dB.
  const unitBefore: Record<number, number> = {
    [ONE_KNOB_ON]: 1,
    [ONE_KNOB_TYPE]: 2,
    [ONE_KNOB_LEVEL]: 10,
    [LOW_TYPE!]: 0,
    [HIGH_TYPE!]: 0,
  };
  for (const id of ON) unitBefore[id] = 0;
  for (const id of Q) unitBefore[id] = 200;
  for (const [b, id] of FREQ.entries()) unitBefore[id] = [2500, 5000, 20000, 50000][b]!;
  for (const [b, id] of GAIN.entries()) unitBefore[id] = [200, -200, 50, -50][b]!;
  await stubTauriDevice(page, {
    commands: { ...LIVE_COMMANDS, pick_save_path: "/tmp/urx-e2e-plan.urxr", write_text_file: null },
    values: { 766: 48000, 848: 0, [STEREO_TYPE]: 0, [STEREO_EQ_ON]: 1, ...unitBefore },
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  const stereo = async () => (await savePlan(page)).nodeParams["bus.stereo"];
  expect(await stereo(), "the premise: the plan holds the unit's settings").toMatchObject({
    eqType: 0,
    eqOneKnob: { on: true, type: 2, level: 10 },
    eqBands: [
      { on: false, type: 0, q: 2, freq: 250, gain: 2 },
      { on: false, q: 2, freq: 500, gain: -2 },
      { on: false, q: 2, freq: 2000, gain: 0.5 },
      { on: false, type: 0, q: 2, freq: 5000, gain: -0.5 },
    ],
  });
  // A write the unit leaves unannounced also sets off the whole-device read; the start made none.
  expect(await writesOf(page), "the premise: the start wrote nothing").toEqual([]);
  await setHeldReads(page, [PARAMS.CH_FADER.id]);

  for (const y of [0, 1]) await setDeviceValue(page, STEREO_TYPE, y, 2);
  for (const id of [ONE_KNOB_ON, ONE_KNOB_TYPE, ONE_KNOB_LEVEL]) await setDeviceValue(page, id, 0, 0);
  for (const id of ON) await setDeviceValue(page, id, 0, 1);
  for (const id of [LOW_TYPE!, HIGH_TYPE!]) await setDeviceValue(page, id, 0, 1);
  for (const id of Q) await setDeviceValue(page, id, 0, 71);
  for (const [b, id] of FREQ.entries()) await setDeviceValue(page, id, 0, [1250, 10000, 40000, 100000][b]!);
  for (const id of GAIN) await setDeviceValue(page, id, 0, 0);
  await notifyParam(page, STEREO_TYPE, 0, 2);
  await expect
    .poll(
      stereo,
      "the 1-knob off at Intensity, level 0; every band on at 0 dB, Shelving LOW and HIGH bands, Q 0.71 and 125 Hz / 1 kHz / 4 kHz / 10 kHz",
    )
    .toMatchObject({
      eqType: 2,
      eqOneKnob: { on: false, type: 0, level: 0 },
      eqBands: [
        { on: true, type: 1, q: 0.71, freq: 125, gain: 0 },
        { on: true, q: 0.71, freq: 1000, gain: 0 },
        { on: true, q: 0.71, freq: 4000, gain: 0 },
        { on: true, type: 1, q: 0.71, freq: 10000, gain: 0 },
      ],
    });
  await expect
    .poll(() => heldReadsOf(page), "the whole-device read started, and is still waiting at CH 1's fader")
    .toBeGreaterThan(0);
  await setHeldReads(page, []);
});

test("live, the CONSOLE's EQ Type popover writes the type to the unit", async ({ page }) => {
  await stubTauriDevice(page, {
    commands: LIVE_COMMANDS,
    values: { 766: 48000, 848: 0, [STEREO_TYPE]: 0, [STEREO_EQ_ON]: 0 },
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await page.click("#btn-view-console");
  await expect(busEqFace(page, "bus.stereo")).toHaveText(en.console.eq);
  await busEqOpener(page, "bus.stereo").click();
  await typePop(page).locator(".irow", { hasText: "Flex12GEQ" }).click();
  await expect(box(page)).toBeVisible();
  await expect.poll(() => deviceValueOf(page, STEREO_TYPE, 0)).toBe(2);
  await expect.poll(() => deviceValueOf(page, STEREO_EQ_ON, 0), "the type turns the EQ ON on with it").toBe(1);
  await closeScreen(page);
  await expect(busEqFace(page, "bus.stereo")).toHaveText(en.console.geq);
});

// The unit puts a bus's 4band PEQ and EQ 1-knob back to their factory values when Flex12GEQ is written to its EQ
// Type over the control link — both sides of a MIX — and announces the type alone; a switch back to 4band PEQ
// written over the link moves neither. The app's own switch puts them back in the plan either way, so the converge
// after the type sends nothing over what the unit reset, and the way back sends the factory values. Each case waits
// for a later edit, MIX 2's EQ ON, to land: Live sync sends one flush at a time, so once that edit is on the unit,
// the flush that carried the type has ended, its converge included.
const MIX_TYPE = PARAMS.OUT_EQ_TYPE.id;
const MIX_EQ_ON = PARAMS.OUT_EQ_ON.id;

/** A bus's EQ 1-knob (ON, type, level) and its four bands' ON, LOW and HIGH filter types, Q, frequency and gain,
 *  by their place after the bus's EQ ON, each with its factory value and the value the case starts from, in the
 *  unit's own units (Q × 100, frequency × 10 Hz, gain in hundredths of a dB). */
function peqValues(eqOn: number): Array<{ id: number; factory: number; tuned: number }> {
  const band = (b: number, k: number) => eqOn + 5 + 5 * b + k;
  const out = [
    { id: eqOn + 2, factory: 0, tuned: 0 },
    { id: eqOn + 3, factory: 0, tuned: 2 },
    { id: eqOn + 4, factory: 0, tuned: 30 },
  ];
  for (const b of [0, 1, 2, 3]) {
    out.push({ id: band(b, 0), factory: 1, tuned: 0 });
    if (b === 0 || b === 3) out.push({ id: band(b, 1), factory: 1, tuned: 0 });
    out.push({ id: band(b, 2), factory: 71, tuned: 200 });
    out.push({ id: band(b, 3), factory: [1250, 10000, 40000, 100000][b]!, tuned: [2000, 6300, 25000, 80000][b]! });
    out.push({ id: band(b, 4), factory: 0, tuned: [50, -50, 50, -50][b]! });
  }
  return out;
}

for (const c of [
  { bus: "bus.stereo", type: STEREO_TYPE, eqOn: STEREO_EQ_ON, ys: [0], from: 0, to: 2, via: "CONSOLE" },
  { bus: "bus.mix1", type: MIX_TYPE, eqOn: MIX_EQ_ON, ys: [0, 1], from: 0, to: 2, via: "Inspector" },
  { bus: "bus.mix1", type: MIX_TYPE, eqOn: MIX_EQ_ON, ys: [0, 1], from: 2, to: 0, via: "CONSOLE" },
] as const)
  test(`live, ${c.bus} switched to ${c.to === 2 ? "Flex12GEQ" : "4band PEQ"} from the ${c.via} ends with its 4band PEQ and EQ 1-knob at their factory values`, async ({
    page,
  }) => {
    const peq = peqValues(c.eqOn);
    const tuned = Object.fromEntries(peq.map((p) => [p.id, p.tuned]));
    await stubTauriDevice(page, {
      commands: { ...LIVE_COMMANDS, pick_save_path: "/tmp/urx-e2e-plan.urxr", write_text_file: null },
      values: { 766: 48000, 848: 0, [c.type]: c.from, [c.eqOn]: 1, [MIX_EQ_ON]: 1, ...tuned },
    });
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await page.click("#btn-device");
    await page.click("#btn-live");
    await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
    const planned = async () => (await savePlan(page)).nodeParams[c.bus];
    expect(await planned(), "the premise: the plan holds the unit's settings").toMatchObject({
      eqType: c.from,
      eqOneKnob: { on: false, type: 2, level: 30 },
      eqBands: [
        { on: false, type: 0, q: 2, freq: 200, gain: 0.5 },
        { on: false, q: 2, freq: 630, gain: -0.5 },
        { on: false, q: 2, freq: 2500, gain: 0.5 },
        { on: false, type: 0, q: 2, freq: 8000, gain: -0.5 },
      ],
    });
    // What the unit holds, at the addresses the check below reads back.
    for (const y of c.ys) for (const p of peq) await setDeviceValue(page, p.id, y, p.tuned);
    // The unit's own move on Flex12GEQ written over the link: the factory values on every side, EQ ON on.
    if (c.to === 2)
      await setWriteEffect(
        page,
        c.type,
        c.ys[0],
        2,
        c.ys.flatMap((y) => [
          ...peq.map((p) => [p.id, y, p.factory] as const),
          [c.eqOn, y, 1] as const,
          [c.type, y, 2] as const,
        ]),
      );

    const label = c.to === 2 ? "Flex12GEQ" : "4band PEQ";
    if (c.via === "CONSOLE") {
      await page.click("#btn-view-console");
      await busEqOpener(page, c.bus).click();
      await typePop(page).locator(".irow", { hasText: label }).click();
      await closeScreen(page);
    } else {
      await chooseOption(eqType(await eqSection(page, c.bus)), String(c.to));
      await page.click("#btn-view-console");
    }
    await expect.poll(() => deviceValueOf(page, c.type, c.ys[0])).toBe(c.to);
    // The unit announces the type it took on that first side, as it does after a write over the link.
    if (c.to === 2) await notifyParam(page, c.type, c.ys[0], 2);
    await busEqFace(page, "bus.mix2").click();
    await expect.poll(() => deviceValueOf(page, MIX_EQ_ON, 2), "the later edit landed").toBe(0);

    // At the first side: the app writes a MIX's 4band PEQ and 1-knob there alone, and the unit carries them to the
    // second, which the stub does not.
    const unit: Record<number, number | undefined> = {};
    const factory: Record<number, number> = {};
    for (const p of peq) {
      unit[p.id] = await deviceValueOf(page, p.id, c.ys[0]);
      factory[p.id] = p.factory;
    }
    expect(unit, "the unit holds the factory values").toEqual(factory);
    expect(await planned(), "and so does the plan").toMatchObject({
      eqType: c.to,
      eqOneKnob: { on: false, type: 0, level: 0 },
      eqBands: [
        { on: true, type: 1, q: 0.71, freq: 125, gain: 0 },
        { on: true, q: 0.71, freq: 1000, gain: 0 },
        { on: true, q: 0.71, freq: 4000, gain: 0 },
        { on: true, type: 1, q: 0.71, freq: 10000, gain: 0 },
      ],
    });
  });

// The unit turns a bus's EQ ON and both sides' [GEQ] on and a MIX's GEQ Link off when its EQ Type is written over
// the control link, either way, and announces none of them. The app's own switch does the same to the plan, so the
// flush after the type writes nothing back over what the unit switched.
const MIX_GEQ_ON = PARAMS.OUT_GEQ_ON.id;
const MIX_GEQ_LINK = PARAMS.OUT_GEQ_LINK.id;

for (const c of [
  { from: 0, to: 2 },
  { from: 2, to: 0 },
] as const)
  test(`live, MIX 1 switched to ${c.to === 2 ? "Flex12GEQ" : "4band PEQ"} ends with its EQ ON and both [GEQ] on and its GEQ Link off, on the unit and in the plan`, async ({
    page,
  }) => {
    await stubTauriDevice(page, {
      commands: { ...LIVE_COMMANDS, pick_save_path: "/tmp/urx-e2e-plan.urxr", write_text_file: null },
      values: { 766: 48000, 848: 0, [MIX_TYPE]: c.from, [MIX_EQ_ON]: 0, [MIX_GEQ_ON]: 0, [MIX_GEQ_LINK]: 1 },
    });
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await page.click("#btn-device");
    await page.click("#btn-live");
    await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
    const planned = async () => {
      const np = (await savePlan(page)).nodeParams["bus.mix1"];
      const geq = np?.geq as { link?: number; sides?: { on?: boolean }[] } | undefined;
      return { eqType: np?.eqType, eqOn: np?.eqOn, geqOn: geq?.sides?.map((s) => s.on), link: geq?.link };
    };
    expect(await planned(), "the premise: the plan holds the unit's settings").toEqual({
      eqType: c.from,
      eqOn: false,
      geqOn: [false, false],
      link: 1,
    });
    // The unit's own move on the type written over the link, either way.
    await setWriteEffect(page, MIX_TYPE, 0, c.to, [
      ...[0, 1].flatMap((y) => [
        [MIX_EQ_ON, y, 1] as const,
        [MIX_GEQ_ON, y, 1] as const,
        [MIX_GEQ_LINK, y, 0] as const,
      ]),
      [MIX_TYPE, 1, c.to] as const,
    ]);
    await page.click("#btn-view-console");
    await busEqOpener(page, "bus.mix1").click();
    await typePop(page)
      .locator(".irow", { hasText: c.to === 2 ? "Flex12GEQ" : "4band PEQ" })
      .click();
    await closeScreen(page);
    await expect.poll(() => deviceValueOf(page, MIX_TYPE, 0)).toBe(c.to);
    await notifyParam(page, MIX_TYPE, 0, c.to);
    await busEqFace(page, "bus.mix2").click();
    await expect.poll(() => deviceValueOf(page, MIX_EQ_ON, 2), "the later edit landed").toBe(1);

    const unit = [];
    for (const [id, y] of [
      [MIX_EQ_ON, 0],
      [MIX_GEQ_ON, 0],
      [MIX_GEQ_ON, 1],
      [MIX_GEQ_LINK, 0],
    ])
      unit.push(await deviceValueOf(page, id!, y!));
    expect(unit, "the unit keeps what its switch turned: EQ ON, both [GEQ], the Link").toEqual([1, 1, 1, 0]);
    expect(await planned(), "and the plan holds the same").toEqual({
      eqType: c.to,
      eqOn: true,
      geqOn: [true, true],
      link: 0,
    });
  });

// The control package reads the unit's EQ Type before each GEQ write: a bus the unit has put back on 4band PEQ before
// it announced so takes no band, and the session stops with what the unit holds, as on any write that fails.
test("live, a GEQ band the unit's EQ Type refuses stops the session with the reason, and nothing is sent", async ({
  page,
}) => {
  await stubTauriDevice(page, {
    commands: LIVE_COMMANDS,
    values: { 766: 48000, 848: 0, [STEREO_TYPE]: 2, [STEREO_EQ_ON]: 1 },
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  const sec = await eqSection(page, "bus.stereo");
  await sec.locator("#btn-geq-screen").click();
  await expect(box(page)).toBeVisible();

  // The unit on 4band PEQ, not yet announced.
  for (const y of [0, 1]) await setDeviceValue(page, STEREO_TYPE, y, 0);
  const before = (await writesOf(page)).length;
  await step(page, 0, 1);
  await expect
    .poll(async () => (await dialogsOf(page)).filter((d) => d.startsWith("Live sync stopped:")))
    .toEqual([en.status.liveError(en.error.shell.geqTypeMismatch(`${STEREO_BAND}:0:0`))]);
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "false");
  expect((await writesOf(page)).slice(before), "no band was sent").toEqual([]);
});

import { readFileSync } from "node:fs";
import { test, expect, heldThroughBlur, type Page } from "./fixtures";
import { pickPlot, screenBox } from "./dyn-helpers";
import { planParamZ } from "./plan-param";
import { setDeviceValue, stubTauriDevice, writesOf } from "./tauri-stub";
import { PARAMS } from "../src/core/control/params";

// The EQ 1-knob, on the tuning screen where it lives (the inspector keeps the section's
// ON toggle and a launcher). On the device, writing a TYPE loads a preset and initialises
// LEVEL to that type's neutral point, and while 1-knob is on the device computes all four
// bands and announces every recomputation — so the band rows stay in the document and are
// not shown, and a note in their place says why.
const node = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"]`);
const row = (page: Page, label: string) =>
  screenBox(page)
    .locator(".prefs-row")
    .filter({ has: page.getByText(label, { exact: true }) });

/** The 1-knob section, by its heading — not by text, since the reserved note in the
 *  Parameters section names the 1-knob as well. */
const oneKnob = (page: Page) =>
  screenBox(page)
    .locator(".prefs-section")
    .filter({ has: page.locator("h3", { hasText: "1-knob" }) });

async function openEq(page: Page, id: string): Promise<void> {
  await node(page, id).click();
  await page.locator("#inspector #btn-eq-screen").click();
  await expect(screenBox(page)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
    localStorage.setItem("urx-seed", "empty");
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
});

// Each of the four EQ kinds offers all three preset types (docs/en/device-model.md names
// the instance of each the unit was asked): the catalog used to carry two subsets
// (mono = Intensity/Vocal, else Intensity/Loudness) and both halves were wrong. A mono channel and an output bus resolve their EQ down different
// paths, so each is pinned.
const ALL_TYPES = ["Intensity", "Vocal", "Loudness"];

test("a mono channel's 1-knob offers every type", async ({ page }) => {
  await openEq(page, "ch1");
  await expect(row(page, "1-knob Type").locator("option")).toHaveText(ALL_TYPES);
});

test("an output bus's 1-knob offers every type", async ({ page }) => {
  await openEq(page, "bus.stereo");
  await expect(row(page, "1-knob Type").locator("option")).toHaveText(ALL_TYPES);
});

test("the Type and Level rows stay on screen with 1-knob off, locked", async ({ page }) => {
  await openEq(page, "ch1");
  const type = row(page, "1-knob Type");
  const level = row(page, "1-knob Level");
  // Shown rather than hidden: the section would otherwise shrink by two rows on every
  // toggle, moving everything under it. Locked, because the value has no effect until
  // 1-knob is on — and the unit discards it on the transition.
  await expect(type).toHaveClass(/locked/);
  await expect(level).toHaveClass(/locked/);
  await expect(type.locator("select")).toBeDisabled();

  await oneKnob(page).locator("button", { hasText: "ON" }).click();
  await expect(row(page, "1-knob Type")).not.toHaveClass(/locked/);
  await expect(row(page, "1-knob Level").locator("input[type=range]")).toBeEnabled();
});

test("1-knob on takes the bands away entirely, without moving anything", async ({ page }) => {
  await openEq(page, "ch1");
  await expect(row(page, "Freq").locator("input[type=range]")).toBeEnabled();
  const height = async (): Promise<number> => Math.round((await screenBox(page).boundingBox())?.height ?? 0);
  const before = await height();

  await oneKnob(page).locator("button", { hasText: "ON" }).click();

  // The device computes all four bands, so there is no band being edited: the rows go and
  // the band's name leaves the Parameters heading.
  const params = screenBox(page).locator(".prefs-section", { hasText: "Parameters" });
  for (const label of ["Band", "Type", "Q", "Freq", "Gain"]) {
    await expect(row(page, label)).toHaveCount(1); // still there…
    await expect(row(page, label)).not.toBeVisible(); // …and not shown
  }
  // The bands are the device's, so the plot stops taking a press at all — and leaves the
  // tab order with it, rather than staying a focus stop that does nothing.
  await expect(pickPlot(page)).toHaveCount(0);
  await expect(params.locator("h3 .prefs-lock")).not.toBeVisible();
  // The space says why, instead of reading as a rendering fault.
  await expect(screenBox(page).locator(".gt-reserved-note")).toBeVisible();
  // Nothing in the block can be reached, by pointer or by tab.
  await expect(params.locator("input:not([disabled]), select:not([disabled]), button:not([disabled])")).toHaveCount(0);

  // And the panel is exactly as tall as it was — this is why the rows are reserved
  // rather than removed.
  expect(await height()).toBe(before);
});

test("the 1-knob level survives reopening the screen", async ({ page }) => {
  await openEq(page, "ch1");
  await oneKnob(page).locator("button", { hasText: "ON" }).click();
  await row(page, "1-knob Level").locator("input[type=range]").fill("80");
  await expect(row(page, "1-knob Level").locator(".param-val")).toHaveText("80 %");

  await screenBox(page).locator(".consent-btn-secondary").click();
  await node(page, "ch2").click();
  await openEq(page, "ch1");
  await expect(row(page, "1-knob Level").locator(".param-val")).toHaveText("80 %");
});

// The 1-knob Level row is built by `sliderRow` (ui/dom.ts) — the one range builder that
// neither the inspector's case nor the tuning rows' own case reaches. Same wiring, same
// gesture; the shared helper carries what it asserts and why.
test("the 1-knob Level row is held inert when the window goes away", async ({ page }) => {
  await openEq(page, "ch1");
  await oneKnob(page).locator("button", { hasText: "ON" }).click();
  await heldThroughBlur(page, row(page, "1-knob Level").locator("input[type=range]"));
});

// Switching the 1-knob on makes the unit replace its base curve with the bands in effect, so the
// edit lets the plan's base go and the next read of the unit brings the unit's; a Level edit
// leaves the base as it is.
test("switching the 1-knob on lets the plan's base curve go, and a Level edit keeps it", async ({ page }, testInfo) => {
  const linked = (on: boolean): string =>
    planParamZ({
      format: "urx-router-plan",
      version: 1,
      modelId: "URX44V",
      connections: [],
      nodeParams: { ch1: { eqOneKnob: { on, type: 0, level: 50 }, eqOneKnobBase: { low: -6 } } },
    });
  const baseSaved = async (name: string): Promise<unknown> => {
    await page.click("#btn-file");
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#btn-save")]);
    const file = testInfo.outputPath(name);
    await download.saveAs(file);
    return JSON.parse(readFileSync(file, "utf8")).nodeParams.ch1.eqOneKnobBase;
  };

  await page.goto(`/?plan=${linked(true)}`);
  await openEq(page, "ch1");
  await row(page, "1-knob Level").locator("input[type=range]").fill("80");
  await expect(row(page, "1-knob Level").locator(".param-val")).toHaveText("80 %");
  await screenBox(page).locator(".consent-btn-secondary").click();
  expect(await baseSaved("level.json")).toEqual({ low: -6 });

  await page.goto(`/?plan=${linked(false)}`);
  expect(await baseSaved("off.json"), "the premise: the plan carries a base").toEqual({ low: -6 });
  await openEq(page, "ch1");
  await oneKnob(page).locator("button", { hasText: "ON" }).click();
  await screenBox(page).locator(".consent-btn-secondary").click();
  expect(await baseSaved("on.json")).toBeUndefined();
});

// At Intensity the Level scales the base curve the unit keeps, and the unit computes the bands
// from it only at a Level that changes. A write of a plan whose base differs from the unit's
// sends the base gains after the type and before the Level, and a neighbouring Level just ahead
// of the plan's — here the unit already holds the plan's Level, which alone would move nothing.
test("Write to device sends the 1-knob's base curve before its Level, with a neighbouring Level first", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("urx-disclaimer-accepted", "1"));
  await stubTauriDevice(page, { values: { 766: 48000, 848: 0 }, confirm: "Ok" });
  const nodeParams = {
    ch1: { eqOneKnob: { on: true, type: 0, level: 60 }, eqOneKnobBase: { low: -6, highMid: 3.5 } },
  };
  await page.goto(
    `/?plan=${planParamZ({ format: "urx-router-plan", version: 1, modelId: "URX44V", connections: [], nodeParams })}`,
  );
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  // CH 1's 1-knob on the unit: on, at Intensity, at the plan's Level, over a flat base.
  const ON = PARAMS.EQ_ONE_KNOB_ON.id;
  const TYPE = PARAMS.EQ_ONE_KNOB_TYPE.id;
  const LEVEL = PARAMS.EQ_ONE_KNOB_LEVEL.id;
  const BASE = [0, 1, 2, 3].map((i) => PARAMS.EQ_ONE_KNOB_BASE_GAIN.id + 5 * i);
  await setDeviceValue(page, ON, 0, 1);
  await setDeviceValue(page, TYPE, 0, 0);
  await setDeviceValue(page, LEVEL, 0, 60);
  for (const id of BASE) await setDeviceValue(page, id, 0, 0);

  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect(page.locator("#statusbar")).toHaveText(/^Wrote \d+ settings? to the device$/, { timeout: 20_000 });
  const knob = new Set([ON, TYPE, LEVEL, ...BASE]);
  expect((await writesOf(page)).filter(([id]) => knob.has(id))).toEqual([
    [ON, 1],
    [TYPE, 0],
    [BASE[0], -600],
    [BASE[2], 350],
    [LEVEL, 61],
    [LEVEL, 60],
  ]);
});

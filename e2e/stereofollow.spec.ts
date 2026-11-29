import { test, expect, type Page } from "./fixtures";
import { faceplate, stereoTie } from "./graph-helpers";
import { screenBox } from "./dyn-helpers";
import {
  LIVE_COMMANDS,
  deviceValueOf,
  notifyBurst,
  notifyParam,
  setDeviceValue,
  stubTauriDevice,
  writesOf,
} from "./tauri-stub";
import { chooseOption } from "./choose-option";
import { PARAMS } from "../src/core/control/params";

// A STEREO link the app did not make. Signal Type is moved on the unit's own panel;
// the notify reaches a live session, whose scoped reconcile writes `stereoLink` into
// the plan with no edit funnel behind it. The snap that linking in the app performs
// has to be taken there too, or the heart tie is drawn across whatever gap an earlier
// manual move opened — which is the state the app's own link exists to snap out of.

const node = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"]`);

// The pair's Signal Type is held on the primary and read at its input index; both
// members carry the flag on the device. CH 1 / CH 2 are indices 0 and 1.
const SIGNAL_TYPE = PARAMS.SIGNAL_TYPE.id;

test.beforeEach(async ({ page }) => {
  await stubTauriDevice(page, { commands: LIVE_COMMANDS });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
});

/** Bring a live session up and park CH 2 away from CH 1 while the pair is still MONO x 2 —
 *  a board the operator arranged, and the gap the snap has to close. Measured after the
 *  session is up: the starting read re-renders the plan, which refits the viewport. */
async function liveWithParkedPartner(page: Page) {
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });

  const grab = (await faceplate(page, "ch2").boundingBox())!;
  await page.mouse.move(grab.x + grab.width * 0.35, grab.y + 12);
  await page.mouse.down();
  await page.mouse.move(grab.x + grab.width * 0.35 + 240, grab.y + 150, { steps: 10 });
  await page.mouse.up();
  const parked = await boxOf(page, "ch2");
  const primary = await boxOf(page, "ch1");
  expect(Math.abs(parked.x - primary.x)).toBeGreaterThan(20);
  await expect(stereoTie(page)).toHaveCount(0);
  // The unit now holds STEREO on the pair. Both members carry the flag; the app reads it
  // at the primary's index.
  await setDeviceValue(page, SIGNAL_TYPE, 0, 1);
  await setDeviceValue(page, SIGNAL_TYPE, 1, 1);
  return { parked, primary };
}

/** CH 2 is back in CH 1's column, below it, and CH 1 did not move. */
/** A node's box, re-resolved until one is read. A board render after the tie lands can take
 *  the element a locator resolved out of the document before it is measured, and a detached
 *  element measures as null while the same selector finds its replacement at once. */
async function boxOf(page: Page, id: string) {
  let box: { x: number; y: number; width: number; height: number } | null = null;
  for (let i = 0; i < 20 && !box; i++) {
    box = await node(page, id).boundingBox();
    if (!box) await page.waitForTimeout(50);
  }
  expect(box, `${id} never held still long enough to be measured`).not.toBeNull();
  return box!;
}

async function expectSnapped(page: Page, before: Awaited<ReturnType<typeof liveWithParkedPartner>>) {
  // The tie appearing is the reconcile having landed — a settle window plus a device read,
  // neither of which has a clock this test should guess at.
  await expect(stereoTie(page)).toHaveCount(1, { timeout: 30_000 });
  const after1 = await boxOf(page, "ch1");
  const after2 = await boxOf(page, "ch2");
  expect(Math.abs(after1.x - before.primary.x)).toBeLessThan(2); // the primary stays put
  expect(Math.abs(after2.x - after1.x)).toBeLessThan(2); // partner back in its column
  expect(after2.y).toBeGreaterThan(after1.y); // and below it
  expect(Math.hypot(after2.x - before.parked.x, after2.y - before.parked.y)).toBeGreaterThan(20);
}

test("a Signal Type moved on the unit snaps the pair back beside its primary", async ({ page }) => {
  const before = await liveWithParkedPartner(page);
  await notifyParam(page, SIGNAL_TYPE, 0, 1);
  await expectSnapped(page, before);
});

// The other reconcile. More distinct controls than two hands can move is a scene or preset
// recall rather than hand operation, and the follow layer answers that by re-reading the
// whole device instead of the touched nodes — a different seat, and the one a recall that
// moves several Signal Types at once takes.
test("a burst wide enough to force a whole-device read snaps the pair too", async ({ page }) => {
  const before = await liveWithParkedPartner(page);
  // Seeded so the read that follows finds what the burst announced, and delivered as ONE
  // batch: five distinct controls is what puts the follow layer past hand operation, and
  // five separate calls could let the settle fire between them and take the narrow path —
  // which every assertion below would still pass.
  for (const [id, y, value] of BURST) await setDeviceValue(page, id, y, value);
  await notifyBurst(
    page,
    BURST.map(([paramId, y, value]) => ({ paramId, y, value })),
  );
  await expectSnapped(page, before);
});

// The third seat, and the one whose reflect is the fine-grained branch. An edit the unit
// recomputes (a 1-knob) is re-read afterwards, and that read pulls the channel's whole body,
// Signal Type included. With the pair ALREADY adjacent the snap has nothing to move, so a
// seat that asks for the full repaint on a node having moved leaves the tie undrawn.
test("a link arriving through a side-effect refetch shows on an already adjacent pair", async ({ page }) => {
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await expect(stereoTie(page)).toHaveCount(0);

  // The unit holds STEREO on the pair; nothing has told the app yet.
  await setDeviceValue(page, SIGNAL_TYPE, 0, 1);
  await setDeviceValue(page, SIGNAL_TYPE, 1, 1);

  // A COMP 1-knob toggle is written, and its own value is re-read afterwards.
  await node(page, "ch1").click();
  const comp = page.locator("#inspector .insp-section", { has: page.locator("summary", { hasText: /^COMP$/ }) });
  if (!(await comp.evaluate((el) => (el as HTMLDetailsElement).open))) await comp.locator("summary").click();
  await comp.locator("#btn-comp-screen").click();
  await expect(screenBox(page)).toBeVisible();
  await oneKnob(page).locator("button", { hasText: "ON" }).click();

  // CH 2 never moved, so the tie appearing is the whole of what this case measures.
  const ch1 = await boxOf(page, "ch1");
  const ch2 = await boxOf(page, "ch2");
  expect(Math.abs(ch2.x - ch1.x)).toBeLessThan(2);
  await expect(stereoTie(page)).toHaveCount(1, { timeout: 30_000 });

  // And the other direction: unlinking on the unit has to take the tie away again, which is
  // the half a condition reading only the arriving value would miss.
  await setDeviceValue(page, SIGNAL_TYPE, 0, 0);
  await setDeviceValue(page, SIGNAL_TYPE, 1, 0);
  await oneKnob(page).locator("button", { hasText: "OFF" }).click();
  await expect(stereoTie(page)).toHaveCount(0, { timeout: 30_000 });
});

/** The COMP screen's 1-knob switch. It sits in a section of its own, where its label is ON
 *  — and Auto Makeup is in there with it and is an ON/OFF pair too, so the row is picked by
 *  its own label rather than by position. */
const oneKnob = (page: Page) =>
  screenBox(page)
    .locator(".prefs-section")
    .filter({ has: page.locator("h3", { hasText: "1-knob" }) })
    .locator(".prefs-row")
    .filter({ has: page.locator(".lbl", { hasText: /^ON$/ }) });

// Five distinct controls, against MAX_CONCENTRATION = 3 in src/core/control/follow.ts.
const BURST: ReadonlyArray<[number, number, number]> = [
  [PARAMS.CH_FADER.id, 0, 100],
  [PARAMS.CH_FADER.id, 1, 100],
  [PARAMS.CH_FADER.id, 2, 100],
  [PARAMS.HA_GAIN.id, 0, 300],
  [SIGNAL_TYPE, 0, 1],
];

// The app links a pair with one write at its primary, through the control package: the unit sets the
// partner's link with it, so the partner's address is never written.
test("linking a pair in Live sync writes Signal Type once, at the primary", async ({ page }) => {
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await node(page, "ch1").click();
  const signalType = page.locator("#inspector .param", { hasText: "Signal Type" }).locator("select");
  await chooseOption(signalType, "1"); // STEREO
  await expect.poll(() => deviceValueOf(page, SIGNAL_TYPE, 0), { timeout: 30_000 }).toBe(1);
  expect((await writesOf(page)).filter(([id]) => id === SIGNAL_TYPE)).toEqual([[SIGNAL_TYPE, 1]]);
  expect(await deviceValueOf(page, SIGNAL_TYPE, 1), "the partner's address is not written").toBeUndefined();
});

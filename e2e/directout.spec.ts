import { test, expect, type Page } from "./fixtures";
import { drag, port, selectWire, tapJack, wire } from "./graph-helpers";

// A channel wired straight to a USB / SD direct out is tapped at its Rec Point,
// upstream of the fader and Ducker. The inspector explains that on the wire
// (candidate B). For a USB direct out, a top-of-panel warning fires when the same
// channel's Ducker is on so the duck is silently dropped from that output
// (candidate A); a microSD Rec tap never raises it.
const CH_OUT = "ch_5_6:out";
const USB_B_IN = "out.usbmain_b:in";
const SD_T1_IN = "out.sdrec.t1:in";
const DUCKER = "out.ducker1"; // hung on CH 5/6

const duckerNode = (page: Page) => page.locator(`#graph-host g.node[data-id="${DUCKER}"]`);

const connect = (page: Page, fromRef: string, toRef: string): Promise<void> =>
  drag(page, port(page, fromRef), port(page, toRef));

// Direct outs and recordings are wired from the Rec Point tap, so the tests that
// build one start where the app requires it.
const connectFromTap = (page: Page, fromRef: string, toRef: string): Promise<void> =>
  drag(page, tapJack(page, fromRef), port(page, toRef));

async function setDuckerOn(page: Page, on: boolean): Promise<void> {
  await duckerNode(page).click();
  const section = page
    .locator("#inspector details.insp-section")
    .filter({ has: page.locator('summary:has-text("Ducker")') });
  await section.locator("summary").click();
  await section.getByRole("button", { name: on ? "ON" : "OFF", exact: true }).click();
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

test("a channel-sourced USB direct out explains it is a pre-Ducker tap", async ({ page }) => {
  await connectFromTap(page, CH_OUT, USB_B_IN);
  await selectWire(page, CH_OUT, USB_B_IN);

  await expect(page.locator("#inspector .hint", { hasText: "Direct out" })).toHaveCount(1);
  await expect(page.locator("#inspector .hint", { hasText: "Rec Point" })).toHaveCount(1);
  // The generic "no parameters" note is replaced by the direct-out explanation.
  await expect(page.locator("#inspector .hint", { hasText: "Selection only" })).toHaveCount(0);
});

test("turning the ducker on warns that the direct out drops the duck", async ({ page }) => {
  await connectFromTap(page, CH_OUT, USB_B_IN);

  // No conflict yet: the ducker is bypassed on a fresh board.
  await selectWire(page, CH_OUT, USB_B_IN);
  await expect(page.locator("#inspector .warning-title", { hasText: "Ducker not on a direct out" })).toHaveCount(0);

  await setDuckerOn(page, true);

  // The warning names the affected channel and is visible whatever is selected.
  const warn = page.locator("#inspector .warning", { hasText: "Ducker not on a direct out" });
  await expect(warn).toHaveCount(1);
  await expect(warn).toContainText("CH 5/6");
  // The text names what triggers it: a direct out. microSD Rec never raises
  // this warning, so the text must not name SD.
  await expect(warn).toContainText("its direct out taps before it");
  await expect(warn).not.toContainText("SD");
});

test("a microSD Rec tap gets a neutral note, not the bus-reroute advice", async ({ page }) => {
  await connectFromTap(page, CH_OUT, SD_T1_IN);
  await selectWire(page, CH_OUT, SD_T1_IN);

  // Recording the dry Rec Point tap is intentional: point at Rec Point, don't push
  // a STEREO / MIX bus reroute (that phrasing belongs to the USB direct out).
  const note = page.locator("#inspector .hint", { hasText: "Rec Point" });
  await expect(note).toHaveCount(1);
  await expect(page.locator("#inspector .hint", { hasText: "Route via" })).toHaveCount(0);
});

test("a ducked channel recording to microSD raises no warning", async ({ page }) => {
  await connectFromTap(page, CH_OUT, SD_T1_IN);
  await setDuckerOn(page, true);

  // microSD Rec is excluded from the ducker-bypass warning (dry record is a valid
  // workflow), so turning the ducker on must not raise it.
  await expect(page.locator("#inspector .warning-title", { hasText: "Ducker not on a direct out" })).toHaveCount(0);
});

test("a channel-sourced ducker key explains it is a pre-fader tap", async ({ page }) => {
  // A channel key is the CH OUT (Rec Point) tap, so the source channel's fader /
  // mute do not move the trigger — the inspector says so on the wire.
  await connect(page, "ch1:out", "out.ducker1:in");
  await selectWire(page, "ch1:out", "out.ducker1:in");
  await expect(page.locator("#inspector .hint", { hasText: "Ducker key" })).toHaveCount(1);
  await expect(page.locator("#inspector .hint", { hasText: "Selection only" })).toHaveCount(0);

  // The same sentence on hover. It was not there before one classifier fed both
  // carriers — the wire title was keyed on the direct-out destinations alone, so this
  // wire had no tooltip at all while the panel explained it. Pinned because the gain
  // is silent: nothing else would notice the branch being narrowed again.
  const hint = await page.locator("#inspector .hint", { hasText: "Ducker key" }).innerText();
  await expect(wire(page, "ch1:out", "out.ducker1:in").locator("title")).toHaveText(hint);
});

test("a bus-sourced ducker key gets no pre-fader note (it is post-fader)", async ({ page }) => {
  await connect(page, "bus.stereo:out", "out.ducker1:in");
  await selectWire(page, "bus.stereo:out", "out.ducker1:in");
  await expect(page.locator("#inspector .hint", { hasText: "Ducker key" })).toHaveCount(0);
  await expect(page.locator("#inspector .hint", { hasText: "Selection only" })).toHaveCount(1);
});

test("a PRE send from a ducked channel is flagged next to the fixed-connection note", async ({ page }) => {
  // ch_5_6 → MIX 1 is a fixed send with a Pre/Post tap; its ducker is out.ducker1.
  await setDuckerOn(page, true);
  await selectWire(page, "ch_5_6:out", "bus.mix1:in");

  // POST by default → post-fader → post-Ducker → ducked, so no note.
  const preSendNote = () => page.locator("#inspector .hint", { hasText: "not ducked" });
  await expect(preSendNote()).toHaveCount(0);

  // Switching to PRE taps ahead of the (post-fader) Ducker → not ducked.
  await page
    .locator("#inspector .param", { hasText: "Pre/Post" })
    .getByRole("button", { name: "PRE", exact: true })
    .click();
  await expect(preSendNote()).toHaveCount(1);
});

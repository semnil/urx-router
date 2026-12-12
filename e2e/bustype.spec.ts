import { test, expect, heldThroughBlur, type Page } from "./fixtures";
import { selectWire } from "./graph-helpers";
import { chooseOption } from "./choose-option";
import { levelToPos } from "../src/core/levels";
import { en } from "../src/i18n/en";

const node = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"]`);
const param = (page: Page, label: string) => page.locator("#inspector .param", { hasText: label });
const busTypeSelect = (page: Page) => param(page, "BUS Type").locator("select");

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
    localStorage.setItem("urx-seed", "empty");
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
});

test("MIX bus shows BUS Type + Pan Link; FIXED hides Pan Link", async ({ page }) => {
  await node(page, "bus.mix1").click();
  await expect(busTypeSelect(page).locator("option")).toHaveText(["VARI", "FIXED"]);
  await expect(busTypeSelect(page)).toHaveValue("0"); // VARI
  await expect(param(page, "Pan Link")).toHaveCount(1);

  await chooseOption(busTypeSelect(page), "1"); // FIXED
  await expect(param(page, "Pan Link")).toHaveCount(0);
});

// Every CH → bus send is a fixed (always-wired) connection, so these pick a wire by
// its endpoints rather than creating one. selectWire is graph-helpers'.

// A FIXED bus takes the send after the fader at a fixed level, placed by the source's own PAN / BAL,
// so the wire keeps its ON and nothing else. VARI first, as the control: the same wire
// shows all three rows before the switch.
test("FIXED bus leaves a send only its ON and shows a hint", async ({ page }) => {
  await selectWire(page, "ch1:out", "bus.mix1:in");
  for (const label of ["Level", "Pan", "Pre/Post"]) await expect(paramExact(page, label)).toHaveCount(1);

  await node(page, "bus.mix1").click();
  await chooseOption(busTypeSelect(page), "1"); // FIXED

  await selectWire(page, "ch1:out", "bus.mix1:in");
  for (const label of ["Level", "Pan", "Pre/Post"]) await expect(paramExact(page, label)).toHaveCount(0);
  await expect(paramExact(page, "Send")).toHaveCount(1);
  await expect(page.locator("#inspector .hint", { hasText: "Only the send ON applies" })).toHaveCount(1);
});

// Under Pan Link the unit's SEND TO screen turns the send pan, and that moves the source's own
// PAN / BAL. So does the connection panel: the Pan row stays, and the value it is turned to lands
// on the channel's own pan, which the main path into STEREO shows.
test("under Pan Link a send's Pan row moves the source's own PAN", async ({ page }) => {
  await node(page, "bus.mix1").click();
  await param(page, "Pan Link").locator("button", { hasText: "ON" }).click();
  await selectWire(page, "ch1:out", "bus.mix1:in");
  const pan = paramExact(page, "Pan").locator("input[type=range]");
  await expect(pan).toHaveCount(1);
  await pan.focus();
  for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowRight");
  await expect(pan).toHaveValue("7");
  await expect(page.locator("#inspector .hint", { hasText: "Pan Link" })).toHaveCount(1);
  await selectWire(page, "ch1:out", "bus.stereo:in");
  await expect(paramExact(page, "Pan").locator("input[type=range]")).toHaveValue("7");
});

// The board draws a PRE send dashed and tagged; a FIXED bus takes the same tap after the
// fader, so the tag goes when the bus turns FIXED and comes back when it turns VARI.
test("a PRE send into a FIXED bus loses its PRE tag on the board", async ({ page }) => {
  await selectWire(page, "ch1:out", "bus.mix1:in");
  await paramExact(page, "Pre/Post").getByRole("button", { name: "PRE", exact: true }).click();
  const tag = page
    .locator("#graph-host g", { has: page.locator('.wire-hit[data-from="ch1:out"][data-to="bus.mix1:in"]') })
    .locator("text", { hasText: "PRE" });
  await expect(tag).toHaveCount(1);

  await node(page, "bus.mix1").click();
  await chooseOption(busTypeSelect(page), "1"); // FIXED
  await expect(tag).toHaveCount(0);
  await chooseOption(busTypeSelect(page), "0"); // VARI
  await expect(tag).toHaveCount(1);
});

// The unit resets a MIX's sends on a BUS Type write — every level to -∞, every send ON off under
// FIXED and on under VARI — and FIXED turns the bus's Pan Link off, which VARI leaves off. The
// panel's control takes the same answer into the plan.
test("a BUS Type change resets the sends into the bus, and FIXED turns Pan Link off", async ({ page }) => {
  const sendOn = (on: boolean) =>
    paramExact(page, "Send").getByRole("button", { name: on ? "ON" : "OFF", exact: true });
  const levelText = () => paramExact(page, "Level").locator(".param-val");

  await selectWire(page, "ch1:out", "bus.mix1:in");
  await paramExact(page, "Level")
    .locator("input[type=range]")
    .fill(String(levelToPos(-20)));
  await expect(levelText()).not.toHaveText("-∞ dB");
  await expect(sendOn(true)).toHaveAttribute("aria-pressed", "true");
  await node(page, "bus.mix1").click();
  await param(page, "Pan Link").locator("button", { hasText: "ON" }).click();

  await chooseOption(busTypeSelect(page), "1"); // FIXED
  await selectWire(page, "ch1:out", "bus.mix1:in");
  await expect(sendOn(false)).toHaveAttribute("aria-pressed", "true");

  await node(page, "bus.mix1").click();
  await chooseOption(busTypeSelect(page), "0"); // VARI
  await expect(param(page, "Pan Link").getByRole("button", { name: "OFF", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await selectWire(page, "ch1:out", "bus.mix1:in");
  await expect(sendOn(true)).toHaveAttribute("aria-pressed", "true");
  await expect(levelText()).toHaveText("-∞ dB");
});

// A .param whose label is EXACTLY `label` (so "Pan" never matches "Pan Link").
const paramExact = (page: Page, label: string) =>
  page.locator("#inspector .param", { has: page.getByText(label, { exact: true }) });

// A send into an FX bus is mono: the unit's SEND TO screen gives it no pan, so the wire offers
// none. The same channel's send into a MIX, first, as the control.
test("a send into an FX bus offers no Pan", async ({ page }) => {
  await selectWire(page, "ch1:out", "bus.mix1:in");
  await expect(paramExact(page, "Pan")).toHaveCount(1);
  await selectWire(page, "ch1:out", "bus.fx1:in");
  await expect(paramExact(page, "Level")).toHaveCount(1);
  await expect(paramExact(page, "Pan")).toHaveCount(0);
});

// The write never sends the Pre/Post of a send into FX, so the wire says so before any session,
// while the row still switches the plan. The same channel's send into a MIX, whose Pre/Post is
// written, says nothing of the kind.
test("a send into an FX bus says from the start that its Pre/Post is never sent", async ({ page }) => {
  const note = page.locator("#inspector").getByText(en.inspector.prePostUnsent);
  await selectWire(page, "ch1:out", "bus.mix1:in");
  await expect(paramExact(page, "Pre/Post")).toHaveCount(1);
  await expect(note).toHaveCount(0);
  await selectWire(page, "ch1:out", "bus.fx1:in");
  await expect(note).toBeVisible();
  await expect(paramExact(page, "Pre/Post").locator("button").first()).toBeEnabled();
});

// A send's pan reads the way the CONSOLE's SEND PAN knob does: the side's letter against the
// number, as L10 and R10.
test("a send's Pan reads its side against the number", async ({ page }) => {
  await selectWire(page, "ch1:out", "bus.mix1:in");
  const pan = paramExact(page, "Pan");
  await pan.locator("input[type=range]").focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowLeft");
  await expect(pan.locator(".param-val")).toHaveText("L10");
  for (let i = 0; i < 20; i++) await page.keyboard.press("ArrowRight");
  await expect(pan.locator(".param-val")).toHaveText("R10");
});

test("STEREO / MIX master expose a Balance control that stays Balance under Pan Link", async ({ page }) => {
  await node(page, "bus.stereo").click();
  await expect(paramExact(page, "Balance")).toHaveCount(1);

  await node(page, "bus.mix1").click();
  await expect(paramExact(page, "Balance")).toHaveCount(1);
  // The device keeps the BALANCE label even with Pan Link on.
  await param(page, "Pan Link").locator("button", { hasText: "ON" }).click();
  await expect(paramExact(page, "Balance")).toHaveCount(1);
  await expect(paramExact(page, "Pan")).toHaveCount(0);
});

// The inspector's sliders are native ranges, like the tuning screen's rows, and every one
// in the app goes through `holdInertOnBlur`: the engine owns a native drag, so nothing the
// app unhooks ends it — a slider held through an app switch goes on writing, and resumes
// when focus comes back if the treatment only ends it once. This is the inspector's half of
// that wiring, in a real engine: the drag is real and only the blur is dispatched, since
// Playwright emulates focus.
test("a send slider stops at a window blur and stays stopped while the button is held", async ({ page }) => {
  await selectWire(page, "ch1:out", "bus.mix1:in");
  // Both of the inspector's slider builders are on this one selection: Level is the
  // log-scaled one, Pan the plain `rangeSlider` every node-level control also uses.
  for (const label of ["Level", "Pan"]) await heldThroughBlur(page, param(page, label).locator("input[type=range]"));
});

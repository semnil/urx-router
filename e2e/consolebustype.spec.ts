import { test, expect, type Page } from "./fixtures";
import { chooseOption } from "./choose-option";

// The console runs against the factory plan (sends present), so we do NOT seed
// "empty" here — the CH → MIX sends the FIXED / Pan-Link locks act on exist.
const strip = (page: Page, name: string) => page.locator(".con-strip", { has: page.getByText(name, { exact: true }) });
const param = (page: Page, label: string) => page.locator("#inspector .param", { hasText: label });
// The CH 1 → MIX 1 send column (chip → PRE → mini-fader) in the SENDS rack.
const mix1Col = (page: Page) =>
  strip(page, "CH 1").locator(".con-scol", { has: page.getByRole("button", { name: "M1", exact: true }) });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
    localStorage.setItem("urx-model", "URX44V");
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
});

// A FIXED bus takes every send at one level, so the unit's SEND TO screen reads the level as Fixed
// with nothing to turn: the column's fader keeps its groove, read-only, with no cap.
test("FIXED BUS Type turns the MIX send column fader into a Fixed level", async ({ page }) => {
  // Set MIX 1 to FIXED in the graph inspector, then view the console.
  await page.locator('g.node[data-id="bus.mix1"]').click();
  await chooseOption(param(page, "BUS Type").locator("select"), "1"); // FIXED
  await page.click("#btn-view-console");

  const fader = mix1Col(page).locator(".con-vfad");
  await expect(fader).toHaveClass(/readonly/);
  await expect(fader).toHaveAttribute("aria-disabled", "true");
  await expect(fader).toHaveAttribute("aria-valuetext", "Fixed");
  await expect(fader.locator(".cap")).toBeHidden();
});

// A FIXED bus takes the send after the fader and places it by the source's own PAN / BAL, so the
// unit's SEND TO screen offers the send its ON alone: the PRE place stands empty and the card has
// no placing. The column and the SEND PAN popover draw the same; the enable chip stays live.
test("FIXED BUS Type leaves the MIX send its enable chip alone: an empty PRE place, no SEND PAN knob", async ({
  page,
}) => {
  await page.click("#btn-view-console");
  const pre = mix1Col(page).locator(".con-slp");
  await pre.click();
  await expect(pre).toHaveAttribute("aria-pressed", "true");

  await page.click("#btn-view-graph");
  await page.locator('g.node[data-id="bus.mix1"]').click();
  await chooseOption(param(page, "BUS Type").locator("select"), "1"); // FIXED
  await page.click("#btn-view-console");

  await expect(pre).toHaveClass(/vacant/);
  await expect(pre).toBeHidden();
  await expect(mix1Col(page).getByRole("button", { name: "PRE" })).toHaveCount(0);
  await expect(mix1Col(page).locator(".con-sl")).not.toHaveClass(/readonly/);

  await strip(page, "CH 1").locator(".con-panbtn").click();
  const fixedCol = page.locator(".con-spop .pcol").first();
  await expect(fixedCol.locator(".cap")).toHaveText("MIX 1");
  await expect(fixedCol.getByRole("slider")).toHaveCount(0);
  // Only the bus that is FIXED: the same strip's MIX 2 knob stays editable.
  await expect(page.locator(".con-spop .pcol", { hasText: "MIX 2 Pan" }).locator(".con-knob")).not.toHaveClass(
    /readonly/,
  );
});

test("VARI (default) leaves the MIX send column fader editable", async ({ page }) => {
  await page.click("#btn-view-console");
  await expect(mix1Col(page).locator(".con-vfad")).not.toHaveClass(/readonly/);
});

// The unit's SEND TO screen turns a Pan-Linked send pan, and that moves the source's own PAN / BAL.
test("under Pan Link the SEND PAN knob moves the channel's own PAN", async ({ page }) => {
  await page.locator('g.node[data-id="bus.mix1"]').click();
  await param(page, "Pan Link").locator("button", { hasText: "ON" }).click();
  await page.click("#btn-view-console");

  await strip(page, "CH 1").locator(".con-panbtn").click();
  const col = page.locator(".con-spop .pcol", { hasText: "MIX 1" });
  const knob = col.locator(".con-knob");
  await expect(knob).not.toHaveClass(/readonly/);
  await expect(knob).not.toHaveAttribute("aria-disabled", "true");
  await knob.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  await expect(col.locator(".rv")).toHaveText("R5");
  await page.keyboard.press("Escape");
  // Read off a rebuilt strip, so what is asserted is the plan rather than a knob painted in place.
  await page.click("#btn-view-graph");
  await page.click("#btn-view-console");
  await expect(strip(page, "CH 1").locator(".con-head .con-knob[aria-label='PAN']")).toHaveAttribute(
    "aria-valuenow",
    "5",
  );
});

// While Pan Link holds, the unit keeps each send pan into the MIX at its source's own
// position: it moves them there when the link goes on and carries them along when the source
// moves. The SEND PAN knob shows that value — set here to R40 first, unlinked, so the link has
// somewhere to move it from.
test("under Pan Link the SEND PAN knob shows the channel's own PAN, from the switch on and through a PAN move", async ({
  page,
}) => {
  await page.click("#btn-view-console");
  const sendPan = async () => {
    await strip(page, "CH 1").locator(".con-panbtn").click();
    return page.locator(".con-spop .pcol", { hasText: "MIX 1" });
  };
  let col = await sendPan();
  await col.locator(".con-knob").focus();
  for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowRight");
  await expect(col.locator(".rv")).toHaveText("R40");
  await page.keyboard.press("Escape");

  await page.click("#btn-view-graph");
  await page.locator('g.node[data-id="bus.mix1"]').click();
  await param(page, "Pan Link").locator("button", { hasText: "ON" }).click();
  await page.click("#btn-view-console");
  col = await sendPan();
  await expect(col.locator(".rv")).toHaveText("C");
  await page.keyboard.press("Escape");

  const channelPan = strip(page, "CH 1").locator(".con-head .con-knob[aria-label='PAN']");
  await channelPan.focus();
  for (let i = 0; i < 13; i++) await page.keyboard.press("ArrowLeft");
  col = await sendPan();
  await expect(col.locator(".rv")).toHaveText("L13");
});

// The MIX strip carries the bus's Pan Link, as the unit's MIX channel screen does. Turned on there,
// it sets each send pan into the MIX to its source's own, and SEND PAN marks the linked knob on a
// row of its own. Under FIXED the unit offers no link, and the strip's switch takes nothing.
test("the MIX strip's Pan Link switches the link, marks SEND PAN, and takes nothing under FIXED", async ({ page }) => {
  await page.click("#btn-view-console");
  const link = strip(page, "MIX 1").getByRole("button", { name: "Pan Link", exact: true });
  await expect(link).toHaveAttribute("aria-pressed", "false");
  await strip(page, "CH 1").locator(".con-panbtn").click();
  const col = page.locator(".con-spop .pcol", { hasText: "MIX 1 Pan" });
  await col.locator(".con-knob").focus();
  for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowRight");
  await expect(col.locator(".rv")).toHaveText("R40");
  await expect(page.locator(".con-spop .plink")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await link.click();
  await expect(link).toHaveAttribute("aria-pressed", "true");
  await strip(page, "CH 1").locator(".con-panbtn").click();
  await expect(col.locator(".rv"), "set to the channel's own PAN").toHaveText("C");
  await expect(col.locator(".plink .tag")).toHaveText("Pan Link");
  await expect(page.locator(".con-spop .pcol", { hasText: "MIX 2 Pan" }).locator(".plink")).toHaveCount(1);
  await expect(page.locator(".con-spop .pcol", { hasText: "MIX 2 Pan" }).locator(".plink .tag")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // The inspector reads the same plan.
  await page.click("#btn-view-graph");
  await page.locator('g.node[data-id="bus.mix1"]').click();
  await expect(param(page, "Pan Link").locator("button", { hasText: "ON" })).toHaveAttribute("aria-pressed", "true");
  await chooseOption(param(page, "BUS Type").locator("select"), "1"); // FIXED
  await page.click("#btn-view-console");
  await expect(link).toHaveAttribute("aria-disabled", "true");
  await expect(link).toHaveAttribute("aria-pressed", "false");
  await link.click({ force: true });
  await expect(link).toHaveAttribute("aria-pressed", "false");
});

test("a FIXED MIX bus leaves the head (STEREO main path) fader editable", async ({ page }) => {
  await page.locator('g.node[data-id="bus.mix1"]').click();
  await chooseOption(param(page, "BUS Type").locator("select"), "1"); // FIXED
  await page.click("#btn-view-console");
  // FIXED gates the MIX send level, not the channel's → STEREO main fader.
  await expect(strip(page, "CH 1").locator(".con-fader")).not.toHaveClass(/readonly/);
});

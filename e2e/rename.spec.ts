import { test, expect, type Page } from "./fixtures";
import { drag, port } from "./graph-helpers";

// A node is a g.node carrying its id; its faceplate label is the first <text>.
const node = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"]`);
const nameInput = (page: Page) => page.locator("#inspector input[type='text']");

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
    localStorage.setItem("urx-seed", "empty");
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
});

test("the name field sets the device name; the canvas shows it only in device-name mode", async ({ page }) => {
  await node(page, "ch1").click();
  await expect(nameInput(page)).toHaveCount(1);

  await nameInput(page).fill("VocalMic");
  // Default (model) mode keeps the planner label, even with a device name set.
  await expect(node(page, "ch1").locator("text").first()).toHaveText("CH 1");

  // Switching the labels toggle to device names reveals the entered name.
  await page.click("#btn-view");
  await page.locator("#btn-labels").click();
  await expect(node(page, "ch1").locator("text").first()).toHaveText("VocalMic");

  // Clearing the name falls back to the model's default label in either mode.
  await nameInput(page).fill("");
  await expect(node(page, "ch1").locator("text").first()).toHaveText("CH 1");
});

// The unit's own CH SETTING name screen takes 8 characters, so the app cuts there.
// `fill()` assigns `.value` and would skip the field's own handling, so the typing
// path is driven for real: the box's own state (rather than the plan's) is only
// observable here. The canvas label is asserted beside it because a name past the
// bound is what drew a label across the neighbouring nodes.
test("the name field cuts a typed name to what the unit can hold", async ({ page }) => {
  await node(page, "ch1").click();
  await page.click("#btn-view");
  await page.locator("#btn-labels").click();

  await nameInput(page).pressSequentially("1234567890".repeat(2), { delay: 0 });
  await expect(nameInput(page)).toHaveValue("12345678");
  await expect(node(page, "ch1").locator("text").first()).toHaveText("12345678");

  // Counted in characters, not bytes — a Japanese name gets the same 8.
  await nameInput(page).fill("");
  await nameInput(page).pressSequentially("あ".repeat(12), { delay: 0 });
  await expect(nameInput(page)).toHaveValue("あ".repeat(8));
  await expect(node(page, "ch1").locator("text").first()).toHaveText("あ".repeat(8));
});

// A trailing space is not part of a name — the unit stores one rather than padding it
// away, while every path that reads a name back trims one off, so a plan holding one is
// re-sent to the device on every sync. It is dropped at the COMMIT rather than in the
// box: the box's clip runs on every keystroke, and trimming there would eat the space in
// "A B" as it is typed. Both halves are visible here, and only here — the canvas trims
// the label it draws, so it shows the same text either way.
test("a name keeps its inner space and loses its trailing one", async ({ page }) => {
  await node(page, "ch1").click();
  await nameInput(page).pressSequentially("A B ", { delay: 0 });
  // Still in the box, so the next character can land after it.
  await expect(nameInput(page)).toHaveValue("A B ");

  // Re-selecting rebuilds the field out of the plan, which is where the commit landed.
  await node(page, "ch2").click();
  await node(page, "ch1").click();
  await expect(nameInput(page)).toHaveValue("A B");
});

test("the labels toggle defaults to model labels and flips both ways", async ({ page }) => {
  await node(page, "ch1").click();
  await nameInput(page).fill("VocalMic");
  const labels = page.locator("#btn-labels");
  await expect(labels).toHaveAttribute("aria-checked", "false");
  await expect(node(page, "ch1").locator("text").first()).toHaveText("CH 1");

  await page.click("#btn-view");
  await labels.click();
  await expect(labels).toHaveAttribute("aria-checked", "true");
  await expect(node(page, "ch1").locator("text").first()).toHaveText("VocalMic");

  await page.click("#btn-view");
  await labels.click();
  await expect(labels).toHaveAttribute("aria-checked", "false");
  await expect(node(page, "ch1").locator("text").first()).toHaveText("CH 1");
});

test("inputs and outputs carry no name field; only channels and buses do", async ({ page }) => {
  await node(page, "bus.stereo").click();
  await expect(nameInput(page)).toHaveCount(1);

  await node(page, "in.micline_1_2").click();
  await expect(nameInput(page)).toHaveCount(0);

  await node(page, "out.usbmain_a").click();
  await expect(page.locator("#inspector h2"), "the output is the one selected").toHaveText(/USB/);
  await expect(nameInput(page)).toHaveCount(0);
});

test("a color swatch adds a top accent cap; re-clicking it clears the cap", async ({ page }) => {
  await node(page, "ch1").click();
  // Swatch 0 is the "none" clear; swatch 1 is the first color.
  const cap = node(page, "ch1").locator('rect[height="3"]');
  await expect(cap).toHaveCount(0);

  await page.locator("#inspector .swatch").nth(1).click();
  await expect(cap).toHaveCount(1);

  // Re-clicking the active swatch toggles the color off.
  await page.locator("#inspector .swatch").nth(1).click();
  await expect(cap).toHaveCount(0);
});

// What a screen reader is handed in the shipping engine's family: the picker as a group the
// row's label names, each swatch by the unit's own colour name, the chosen one pressed; and
// a two-button pair and a slider named by their rows.
test("the inspector's controls are reachable by their names", async ({ page }) => {
  // On a jack, so the panel carries the jack's +48V and A.Gain.
  await drag(page, port(page, "in.micline_1_2:out"), port(page, "ch1:in"));
  await node(page, "ch1").click();
  const picker = page.getByRole("group", { name: "Color" });
  await expect(picker.getByRole("button")).toHaveCount(11);
  const green = picker.getByRole("button", { name: "LtGreen", exact: true });
  await green.click();
  await expect(picker.getByRole("button", { name: "LtGreen", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(picker.getByRole("button", { name: "Off", exact: true })).toHaveAttribute("aria-pressed", "false");
  const phantom = page.getByRole("group", { name: "+48V" });
  await expect(phantom.getByRole("button", { pressed: true })).toHaveCount(1);
  await expect(page.locator("#inspector").getByRole("slider", { name: "A.Gain" })).toBeVisible();
  // The polarity row prints Ф and its pair is named by the word Ф stands for.
  const phase = page.getByRole("group", { name: "Phase", exact: true });
  await expect(phase.getByRole("button", { pressed: true })).toHaveCount(1);
  await expect(page.locator("#inspector .param-label > span[aria-hidden='true']", { hasText: "Ф" })).toBeVisible();
});

test("name and color round-trip through save and open", async ({ page }, testInfo) => {
  // Show device names on the canvas so the saved/restored name is visible there.
  await page.click("#btn-view");
  await page.locator("#btn-labels").click();
  await node(page, "ch1").click();
  await nameInput(page).fill("VocalMic");
  await page.locator("#inspector .swatch").nth(1).click();
  await expect(node(page, "ch1").locator("text").first()).toHaveText("VocalMic");
  await expect(node(page, "ch1").locator('rect[height="3"]')).toHaveCount(1);

  await page.click("#btn-file");
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#btn-save")]);
  const saved = testInfo.outputPath("URX44V-plan.json");
  await download.saveAs(saved);

  await page.click("#btn-file");
  await page.click("#btn-new");
  await expect(node(page, "ch1").locator("text").first()).toHaveText("CH 1");
  await expect(node(page, "ch1").locator('rect[height="3"]')).toHaveCount(0);

  await page.click("#btn-file");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#btn-open")]);
  await chooser.setFiles(saved);
  await expect(node(page, "ch1").locator("text").first()).toHaveText("VocalMic");
  await expect(node(page, "ch1").locator('rect[height="3"]')).toHaveCount(1);
});

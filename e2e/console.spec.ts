import {
  test,
  expect,
  colorToken,
  contrastRatio,
  scrollsByWheel,
  textContrast,
  type Locator,
  type Page,
} from "./fixtures";
import { chooseOption } from "./choose-option";
import {
  LIVE_COMMANDS,
  heldReadsOf,
  meterAddrsOf,
  notifyParam,
  pushMeters,
  setDeviceValue,
  setHeldReads,
  stubTauriDevice,
} from "./tauri-stub";
import { PARAMS } from "../src/core/control/params";
import { LEVEL_POS_MAX, LEVEL_SCALE_TICKS, levelToPos } from "../src/core/levels";
import { planParamZ } from "./plan-param";
import { drag, port, wire } from "./graph-helpers";

// A strip located by its scribble's node name (exact, so "CH 1" never matches
// "CH 11/12"). The console runs against the factory plan, so we do NOT seed
// "empty" — channels, sends, monitors and the master are all present.
const strip = (page: Page, name: string) => page.locator(".con-strip", { has: page.getByText(name, { exact: true }) });

// A send column (chip → PRE → mini-fader) located by its enable-chip label.
const col = (page: Page, name: string, send: string) =>
  strip(page, name).locator(".con-scol", { has: page.getByRole("button", { name: send, exact: true }) });

// Mute a node's channel master (CH_ON) via the graph inspector. The console MUTE
// chip drives the → STEREO assign send, so the channel master is set from the
// inspector's "Channel" ON toggle only. Leaves the view on the console.
const muteMasterViaInspector = async (page: Page, nodeId: string) => {
  await page.click("#btn-view-graph");
  await page.locator(`g.node[data-id="${nodeId}"]`).click();
  await page
    .locator("#inspector .param")
    .filter({ has: page.locator(".toggle") })
    .filter({ hasText: "Channel" })
    .getByRole("button", { name: "OFF", exact: true })
    .click();
  await page.click("#btn-view-console");
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
    localStorage.setItem("urx-model", "URX44V");
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-view-console");
  await expect(page.locator("#console-host")).toBeVisible();
});

// What releasing does is written on the No Effect row of a strip that holds an effect.
// That row is an enabled entry, so its note keeps the dim tier's ink: in the light theme
// that tier has no room for a fade.
test("the INS FX popover's release note clears AA in the light theme", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("urx-theme", "light"));
  await page.reload();
  await page.click("#btn-view-console");
  const ch1 = strip(page, "CH 1");
  const pop = page.locator(".con-ifxpop");
  await ch1.locator(".con-ifxopen").click();
  await pop.locator(".irow", { hasText: "Clean" }).first().click();
  await page.locator("#dyn-screen-modal .consent-btn-secondary").click();
  await ch1.locator(".con-ifxopen").click();
  const why = pop.locator(".irow:not(.off) .why");
  await expect(why).toHaveText("release");
  expect(await textContrast(page, why)).toBeGreaterThanOrEqual(4.5);
});

// The METER caption tells the strip's two readouts apart without relying on colour, so
// it is text a reader needs; the group labels name the strip groups. Both are read on the
// light theme's grounds at the dim tier's ink or better.
test("the METER caption and the group labels clear AA in the light theme", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("urx-theme", "light"));
  await page.reload();
  await page.click("#btn-view-console");
  const caption = strip(page, "CH 1").locator(".con-readout .mtr .cap2");
  await expect(caption).toHaveText("METER");
  expect(await textContrast(page, caption)).toBeGreaterThanOrEqual(4.5);
  const group = page.locator(".con-group:not(.master) .con-grouplabel").first();
  await expect(group).toBeVisible();
  expect(await textContrast(page, group)).toBeGreaterThanOrEqual(4.5);
});

test("GRAPH / CONSOLE tabs switch the visible view", async ({ page }) => {
  await expect(page.locator("#graph-host")).toBeHidden();
  await expect(page.locator("#btn-view-console")).toHaveAttribute("aria-pressed", "true");
  await page.click("#btn-view-graph");
  await expect(page.locator("#console-host")).toBeHidden();
  await expect(page.locator("#graph-host")).toBeVisible();
});

test("the console lays out the input channels and the master", async ({ page }) => {
  await expect(strip(page, "CH 1")).toBeVisible();
  await expect(strip(page, "CH 5/6")).toBeVisible();
  await expect(strip(page, "STEREO")).toBeVisible();
});

// The controls a strip repeats are named only for what they are, so the strip is a group
// named by its node: that is what puts the channel on a MUTE reached from a control list.
test("each strip is a group named by its node", async ({ page }) => {
  const ch1 = page.getByRole("group", { name: "C H 1", exact: true });
  await expect(ch1.getByRole("button", { name: "MUTE", exact: true })).toBeVisible();
  await expect(ch1.getByRole("slider", { name: "PAN", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "STREAMING", exact: true })).toHaveClass(/meter-only/);
});

test("the longest channel name (CH 11/12) shrinks a step so it fits its scribble", async ({ page }) => {
  // "CH 11/12" (8 chars) overflows the 11px scribble name beside the power LED in
  // SF Mono, so the head drops it to 9px; assert the shrink and that the full label
  // is present un-clipped (no ellipsis).
  const txt = strip(page, "CH 11/12").locator(".con-scribble .txt");
  await expect(txt).toHaveText("CH 11/12");
  await expect(txt).toHaveCSS("font-size", "9px");
  const clipped = await txt.evaluate((n) => n.scrollWidth > n.clientWidth);
  expect(clipped).toBe(false);
});

// The chip rack rings focus inside the face, and in the dark theme the lit face IS the
// amber the unlit chip rings in — so a lit chip rings in its own ink instead.
test("a lit chip's focus ring takes the face's ink, not the lamp", async ({ page }) => {
  const eqChip = strip(page, "CH 5/6").locator(".con-chip", { hasText: "EQ" }).first();
  await expect(eqChip).toHaveClass(/\bon\b/);
  await page.keyboard.press("Shift"); // keyboard modality, so the focus below is :focus-visible
  await eqChip.focus();
  await expect(eqChip).toHaveCSS("outline-color", await colorToken(page, "--on-accent-ink"));
  await expect(eqChip).not.toHaveCSS("outline-color", await colorToken(page, "--led"));
});

test("the stereo-channel EQ chip locks read-only and off at 192 kHz", async ({ page }) => {
  const eqChip = strip(page, "CH 5/6").locator(".con-chip", { hasText: "EQ" }).first();
  // EQ ships on at 48 kHz and is interactive (\bon\b avoids matching "con-chip").
  await expect(eqChip).toHaveClass(/\bon\b/);
  await expect(eqChip).not.toHaveClass(/readonly/);

  await chooseOption(page.locator("#rate-picker"), "192000");
  const locked = strip(page, "CH 5/6").locator(".con-chip", { hasText: "EQ" }).first();
  await expect(locked).toHaveClass(/readonly/);
  await expect(locked).not.toHaveClass(/\bon\b/); // forced off
  await expect(locked).toHaveAttribute("aria-disabled", "true");
});

test("a fader edits its level via the keyboard", async ({ page }) => {
  const s = strip(page, "CH 1");
  const readout = s.locator(".con-readout .rd:not(.mtr) .rv");
  await expect(readout).toHaveText("0.00");
  await s.locator(".con-fader").focus();
  // ArrowUp walks one detent of the device's level_gain grid (0.0 -> +0.4 dB).
  await page.keyboard.press("ArrowUp");
  await expect(readout).toHaveText("0.40");
  // The slider says the same: the readout with its unit, against the level range rather
  // than the slider role's default 0..100.
  const fader = s.locator(".con-fader");
  await expect(fader).toHaveAttribute("aria-valuetext", "0.40 dB");
  await expect(fader).toHaveAttribute("aria-valuemin", "-96");
  await expect(fader).toHaveAttribute("aria-valuemax", "10");
  await page.keyboard.press("End");
  await expect(fader).toHaveAttribute("aria-valuetext", "off (-∞)");
});

test("head MUTE and EQ chips toggle their pressed state", async ({ page }) => {
  const s = strip(page, "CH 1");
  const mute = s.getByRole("button", { name: "MUTE" });
  await expect(mute).toHaveAttribute("aria-pressed", "false");
  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  const eq = s.getByRole("button", { name: "EQ", exact: true });
  await expect(eq).toHaveAttribute("aria-pressed", "true"); // EQ defaults on
  await eq.click();
  await expect(eq).toHaveAttribute("aria-pressed", "false");
});

test("the gain knob edits, and double-click resets to the factory value", async ({ page }) => {
  const s = strip(page, "CH 1");
  const gain = s.locator(".con-gain", { has: page.locator(".con-knob[aria-label='A.Gain']") });
  const val = gain.locator(".val");
  await expect(val).toHaveText("-8"); // factory A.Gain
  await gain.locator(".con-knob").focus();
  await page.keyboard.press("ArrowUp");
  await expect(val).toHaveText("-7");
  await gain.locator(".con-knob").dblclick();
  await expect(val).toHaveText("-8");
});

test("PAN/BAL is a head knob on channels; PHONES on monitor buses", async ({ page }) => {
  await expect(strip(page, "CH 1").locator(".con-head .con-knob[aria-label='PAN']")).toBeVisible();
  await expect(strip(page, "CH 5/6").locator(".con-head .con-knob[aria-label='BAL']")).toBeVisible();
  await expect(strip(page, "MONITOR 1").locator(".con-knob[aria-label='PHONES']")).toBeVisible();
});

test("STEREO master and MIX strips carry a master BAL knob", async ({ page }) => {
  const master = strip(page, "STEREO").locator(".con-knob[aria-label='BAL']");
  await expect(master).toBeVisible();
  await expect(strip(page, "MIX 1").locator(".con-knob[aria-label='BAL']")).toBeVisible();
  const val = strip(page, "STEREO")
    .locator(".con-gain", { has: page.locator(".con-knob[aria-label='BAL']") })
    .locator(".val");
  await expect(val).toHaveText("C");
  await master.focus();
  await page.keyboard.press("ArrowRight");
  await expect(val).toHaveText("R1");
  await master.dblclick();
  await expect(val).toHaveText("C");
});

test("the MIX master BAL knob stays labeled BAL under Pan Link", async ({ page }) => {
  await expect(strip(page, "MIX 1").locator(".con-knob[aria-label='BAL']")).toBeVisible();
  await page.click("#btn-view-graph");
  await page.locator('g.node[data-id="bus.mix1"]').click();
  await page
    .locator("#inspector .param")
    .filter({ hasText: "Pan Link" })
    .getByRole("button", { name: "ON", exact: true })
    .click();
  await page.click("#btn-view-console");
  await expect(strip(page, "MIX 1").locator(".con-knob[aria-label='BAL']")).toBeVisible();
  await expect(strip(page, "MIX 1").locator(".con-knob[aria-label='PAN']")).toHaveCount(0);
});

test("DUCKER appears on stereo channels only, with one Ф for the side the strip shows", async ({ page }) => {
  // `exact` because the tuning-screen opener beside it is labelled "Ducker screen",
  // which a substring match also picks up.
  const s = strip(page, "CH 5/6");
  await expect(s.getByRole("button", { name: "DUCKER", exact: true })).toBeVisible();
  await expect(strip(page, "CH 1").getByRole("button", { name: "DUCKER", exact: true })).toHaveCount(0);
  // The chip prints Ф and is announced by the word it stands for.
  const phi = s.getByRole("button", { name: "Phase", exact: true });
  await expect(phi).toHaveCount(1);
  await expect(phi).toHaveText("Ф");
  await phi.click();
  await expect(phi).toHaveAttribute("aria-pressed", "true");
  await s.getByRole("button", { name: "C H 5 slash 6, showing C H 5 (L)", exact: true }).click();
  await expect(s.getByRole("button", { name: "C H 5 slash 6, showing C H 6 (R)", exact: true })).toBeFocused();
  await expect(phi, "R's polarity is its own").toHaveAttribute("aria-pressed", "false");
});

// The strip's name and the Inspector's switch are two faces of one state: either one moves the
// other. The name is not the power: a press on it leaves the strip on.
test("a stereo channel's name and its Inspector switch show the same side", async ({ page }) => {
  const s = strip(page, "CH 5/6");
  const power = s.locator(".con-power");
  await expect(power).toHaveAttribute("aria-pressed", "true");
  await s.getByRole("button", { name: "C H 5 slash 6, showing C H 5 (L)", exact: true }).click();
  await expect(power).toHaveAttribute("aria-pressed", "true");
  await page.click("#btn-view-graph");
  await page.locator('g.node[data-id="ch_5_6"]').click();
  const bar = page.getByRole("group", { name: "Displayed side" });
  await expect(bar.getByRole("button", { name: "C H 6 (R)", exact: true })).toHaveAttribute("aria-pressed", "true");
  await bar.getByRole("button", { name: "C H 5 (L)", exact: true }).click();
  await expect(bar.getByRole("button", { name: "C H 5 (L)", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.click("#btn-view-console");
  await expect(s.getByRole("button", { name: "C H 5 slash 6, showing C H 5 (L)", exact: true })).toBeVisible();
});

// ---- SENDS rack ----

test("an input channel's rack shows F1/F2/M1/M2 enable chips, on by default", async ({ page }) => {
  const s = strip(page, "CH 1");
  for (const name of ["F1", "F2", "M1", "M2"]) {
    const chip = s.getByRole("button", { name, exact: true });
    await expect(chip).toBeVisible();
    await expect(chip).toHaveClass(/\bon\b/); // the fixed sends ship on (at -∞)
  }
});

test("an FX channel's rack shows only the MIX columns, FX columns empty", async ({ page }) => {
  const fx = strip(page, "FX 1");
  await expect(fx.getByRole("button", { name: "M1", exact: true })).toBeVisible();
  await expect(fx.getByRole("button", { name: "M2", exact: true })).toBeVisible();
  // FX channels do not send to the FX buses, so those columns render empty (hidden).
  await expect(fx.getByRole("button", { name: "F1", exact: true })).toHaveCount(0);
  await expect(fx.locator(".con-scol.empty")).toHaveCount(2);
});

test("sendless strips show a dimmed SENDS header with no columns", async ({ page }) => {
  for (const name of ["MIX 1", "STEREO", "MONITOR 1"]) {
    const rack = strip(page, name).locator(".con-sends");
    await expect(rack.locator(".con-sh")).toHaveClass(/dim/);
    await expect(rack.locator(".con-scols")).toHaveCount(0);
    await expect(rack.locator(".con-panbtn")).toHaveCount(0);
  }
});

test("a send enable chip toggles the send on/off and dims its column", async ({ page }) => {
  const column = col(page, "CH 1", "M1");
  const chip = column.getByRole("button", { name: "M1", exact: true });
  await expect(chip).toHaveClass(/\bon\b/);
  await expect(column).not.toHaveClass(/\boff\b/);
  await chip.click();
  await expect(chip).not.toHaveClass(/\bon\b/); // send off
  await expect(column).toHaveClass(/\boff\b/); // the whole column dims
});

test("a PRE button toggles the send tap (POST by default)", async ({ page }) => {
  const pre = col(page, "CH 1", "M1").locator(".con-slp");
  await expect(pre).toHaveAttribute("aria-pressed", "false"); // POST by default
  await expect(pre).toHaveAttribute("title", "Pre-fader send");
  await pre.click();
  await expect(pre).toHaveAttribute("aria-pressed", "true"); // PRE
});

test("a send column fader edits the send level and drives the header readout", async ({ page }) => {
  const s = strip(page, "CH 1");
  const fader = col(page, "CH 1", "M1").locator(".con-vfad");
  const rdout = s.locator(".con-sh .rdout");
  await fader.focus();
  // Focusing the column swaps the SENDS label for a "MIX 1 …" value readout.
  await expect(s.locator(".con-sh")).toHaveClass(/readout/);
  await expect(rdout).toContainText("MIX 1");
  const before = await rdout.textContent();
  await expect(rdout).toHaveText("MIX 1 -∞"); // the send ships off
  await page.keyboard.press("ArrowUp"); // one detent up
  await expect(rdout).not.toHaveText(before ?? "");
  await expect(rdout).toHaveText("MIX 1 -96.0"); // −∞ is a detent: one press lands on the floor one
  await fader.blur();
  await expect(s.locator(".con-sh")).not.toHaveClass(/readout/); // reverts to SENDS
});

// Shift is the column fader's fine rate, and pressing it mid-drag continues from the level
// the coarse drag left: the move that carries it is a quarter-rate pixel, not the coarse
// distance replayed at a quarter of its length.
test("a send column fader continues from where it stands when Shift is pressed mid-drag", async ({ page }) => {
  const fader = col(page, "CH 1", "M1").locator(".con-vfad");
  const box = (await fader.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height - 4;
  const now = async (): Promise<number> => Number(await fader.getAttribute("aria-valuenow"));
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 30, { steps: 5 });
  const coarse = await now();
  expect(coarse).toBeGreaterThan(-96);
  await page.keyboard.down("Shift");
  await page.mouse.move(x, y - 31);
  expect(await now()).toBeGreaterThanOrEqual(coarse);
  await page.keyboard.up("Shift");
  await page.mouse.up();
});

// Every reading the rack can put in its header has to be readable there. The readout gets
// what the collapse arrow and the flex gap leave of the header, which is itself the strip
// less its border and the rack's padding; it does not wrap and shows no ellipsis, so an
// over-wide reading is clipped rather than reported — the level loses its last characters
// and what is left reads as a real value.
//
// Four measurements, because each way that breaks is invisible to the other three — the
// text can overrun its own box; the box can grow a second line the fixed-height header
// hides; it can run under the collapse arrow; or it can push that arrow out of the header
// rather than shrinking. Each is placed against a mutation the other three pass.
//
// Every column in both tap states rather than the one that broke: the tap word this
// replaced could come back on the POST side, and a longer destination label would clip
// only its own column.
test("every send reading fits the rack header, in both tap states", async ({ page }) => {
  const s = strip(page, "CH 1");
  const sh = s.locator(".con-sh");
  const cols = s.locator(".con-scol:not(.empty)");
  // A rack with no columns satisfies every assertion below without measuring one.
  await expect(cols).toHaveCount(4);

  for (let i = 0; i < 4; i++) {
    const c = cols.nth(i);
    const pre = c.locator(".con-slp");
    for (const tap of ["post", "pre"] as const) {
      if (tap === "pre") await pre.click();
      // The state this says it is measuring. Without it a click that stops landing leaves
      // the run measuring POST twice, green.
      await expect(pre).toHaveAttribute("aria-pressed", String(tap === "pre"));
      // Home is the top of travel and End the bottom, so the two ends of the value
      // vocabulary get measured: the five-character +10.0 and the two-character -∞.
      for (const [key, value] of [
        ["Home", "10.00"],
        ["End", "-∞"],
      ]) {
        await c.locator(".con-vfad").focus();
        await page.keyboard.press(key);
        // The label swapped for a reading — otherwise what gets measured is "SENDS" —
        // and the reading the key asked for, since a key that stops landing leaves every
        // measurement below on whatever the send already held.
        await expect(sh).toHaveClass(/readout/);
        await expect(sh.locator(".rdout")).toContainText(value);
        const m = await sh.evaluate((el) => {
          const rd = el.querySelector<HTMLElement>(".rdout")!;
          const ar = el.querySelector<HTMLElement>(".ar")!;
          const head = el.getBoundingClientRect();
          const read = rd.getBoundingClientRect();
          const arrow = ar.getBoundingClientRect();
          const EPS = 0.5; // subpixel layout, not room for a character
          return {
            text: rd.textContent ?? "",
            // A readout that is not laid out at all has a zero box, and zero is inside
            // every bound below — so this is what makes the four measurements measure.
            drawn: read.width > 0 && read.height > 0,
            textInsideItsBox: rd.scrollWidth <= rd.clientWidth,
            boxInsideHeader: read.right <= head.right + EPS && read.bottom <= head.bottom + EPS,
            clearOfTheArrow: read.right <= arrow.left + EPS,
            arrowInsideHeader: arrow.right <= head.right + EPS,
          };
        });
        const at = `"${m.text}" — column ${i}, ${tap}, ${key}`;
        expect(m.drawn, at).toBe(true);
        expect(m.textInsideItsBox, at).toBe(true);
        expect(m.boxInsideHeader, at).toBe(true);
        expect(m.clearOfTheArrow, at).toBe(true);
        expect(m.arrowInsideHeader, at).toBe(true);
      }
    }
  }
});

test("a send column's groove runs the cap's full travel, so the cap never leaves its slot", async ({ page }) => {
  const fader = col(page, "CH 1", "M1").locator(".con-vfad");
  const centre = async () => {
    const cap = await fader.locator(".cap").boundingBox();
    return cap!.y + cap!.height / 2;
  };
  await fader.focus();
  for (const [key, edge] of [
    ["Home", "y"],
    ["End", "bottom"],
  ] as const) {
    await page.keyboard.press(key); // top / bottom of travel
    const track = (await fader.locator(".track").boundingBox())!;
    const end = edge === "y" ? track.y : track.y + track.height;
    // The groove ends on the cap centre at each limit: any shortfall shows as a gap
    // between the cap and the slot it rides in.
    expect(Math.abs((await centre()) - end)).toBeLessThan(1);
  }
});

test("the global collapse folds every rack and shows active-send dots; it persists", async ({ page }) => {
  const host = page.locator("#console-host");
  await expect(host).not.toHaveClass(/sends-collapsed/);
  // Clicking any SENDS header collapses all racks at once.
  const arrow = () =>
    strip(page, "CH 1")
      .locator(".con-sh .ar")
      .evaluate((el) => getComputedStyle(el, "::after").content);
  expect(await arrow()).toBe('"▾"');
  await strip(page, "CH 1").locator(".con-sh").click();
  await expect(host).toHaveClass(/sends-collapsed/);
  // Folded points up: `▸` on a strip means "opens a screen", and this opens nothing.
  expect(await arrow()).toBe('"▴"');
  // Collapsed, CH 1 shows one amber dot per active send (all four ship on).
  await expect(strip(page, "CH 1").locator(".con-sh .dots i")).toHaveCount(4);
  await expect(strip(page, "FX 1").locator(".con-sh .dots i")).toHaveCount(2); // MIX 1 + MIX 2

  // The state is persisted (urx-sends-open) across a reload.
  await page.reload();
  await page.click("#btn-view-console");
  await expect(page.locator("#console-host")).toHaveClass(/sends-collapsed/);
});

test("the PAN ▾ button opens the SEND PAN popover below it with MIX knobs only", async ({ page }) => {
  await strip(page, "CH 1").locator(".con-panbtn").click();
  const pop = page.locator(".con-spop");
  await expect(pop).toBeVisible();
  // The header names the category and the owning strip, so the floating popover
  // stays identifiable away from its anchor.
  await expect(pop.locator(".ph .cat")).toHaveText("SEND PAN");
  await expect(pop.locator(".ph .who")).toHaveText("CH 1");
  // One rotary knob column per MIX send (FX sends are mono and carry no pan).
  await expect(pop.locator(".pcol")).toHaveCount(2);
  // Each caption names the bus and what the knob places, as the unit's SEND TO screen does.
  await expect(pop.locator(".pcol .cap")).toHaveText(["MIX 1 Pan", "MIX 2 Pan"]);
  await expect(pop).not.toContainText("FX");
  // The popover anchors below the button (upward caret).
  await expect(pop).toHaveClass(/below/);
  // The knob edits the send pan; a fresh send is centred (C).
  const val = pop.locator(".pcol", { hasText: "MIX 1" }).locator(".rv");
  await expect(val).toHaveText("C");
  await pop.locator(".pcol", { hasText: "MIX 1" }).locator(".con-knob").focus();
  await page.keyboard.press("ArrowRight");
  await expect(val).toHaveText("R1");
  // Escape closes it.
  await page.keyboard.press("Escape");
  await expect(pop).toBeHidden();
  // Another strip's popover names that strip (the header tracks its owner).
  await strip(page, "CH 2").locator(".con-panbtn").click();
  await expect(pop.locator(".ph .who")).toHaveText("CH 2");
});

test("the PAN ▾ button reads active while its SEND PAN popover is open", async ({ page }) => {
  const btn1 = strip(page, "CH 1").locator(".con-panbtn");
  await expect(btn1).not.toHaveClass(/\bopen\b/);
  await expect(btn1).toHaveAttribute("aria-expanded", "false");
  // Opening marks the trigger active.
  await btn1.click();
  await expect(page.locator(".con-spop")).toBeVisible();
  await expect(btn1).toHaveClass(/\bopen\b/);
  await expect(btn1).toHaveAttribute("aria-expanded", "true");
  // Switching straight to CH 2's button hands the active state over (CH 1 clears).
  const btn2 = strip(page, "CH 2").locator(".con-panbtn");
  await btn2.click();
  await expect(btn1).not.toHaveClass(/\bopen\b/);
  await expect(btn2).toHaveClass(/\bopen\b/);
  // Closing clears it.
  await page.keyboard.press("Escape");
  await expect(page.locator(".con-spop")).toBeHidden();
  await expect(btn2).not.toHaveClass(/\bopen\b/);
  await expect(btn2).toHaveAttribute("aria-expanded", "false");
});

// A Pan Link turned on at the unit announces only the MIX bus, so the follow rebuilds that
// bus's strip and not CH 1's, whose SEND PAN popover is open: the popover is re-read from the
// MIX strip, and its MIX 1 knob shows the send pan the link moved to CH 1's own and stays live.
// The whole-device read the follow takes afterwards closes every popover, which would hide the
// difference, so that read is held for the case.
test("a Pan Link the unit turns on re-reads the open SEND PAN popover's knob for that bus", async ({ page }) => {
  await stubTauriDevice(page, { commands: LIVE_COMMANDS });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await page.click("#btn-view-console");
  await strip(page, "CH 1").locator(".con-panbtn").click();
  const knob = page.locator('.con-spop .con-knob[aria-label="MIX 1 Pan"]');
  await expect(knob).toHaveAttribute("tabindex", "0");
  await expect(knob).not.toHaveAttribute("aria-disabled", "true");
  // The send pan away from CH 1's own (C), so the link has somewhere to move it from.
  await knob.focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
  await expect(knob).toHaveAttribute("aria-valuenow", "10");

  await setHeldReads(page, [PARAMS.PAN_LINK.id]);
  await setDeviceValue(page, PARAMS.PAN_LINK.id, 0, 1);
  await notifyParam(page, PARAMS.PAN_LINK.id, 0, 1);
  await expect(knob).toHaveAttribute("aria-valuenow", "0");
  // The read that would close the popover is waiting, so what is on screen is the follow's.
  await expect.poll(() => heldReadsOf(page), { timeout: 30_000 }).toBeGreaterThan(0);
  await expect(page.locator(".con-spop")).toBeVisible();
  await expect(knob).toHaveAttribute("aria-valuenow", "0");
  await expect(knob).not.toHaveAttribute("aria-disabled", "true");
  await setHeldReads(page, []);
});

// From the keyboard the PAN ▾ button hands the focus to the popover's first knob, which is
// otherwise the whole strip rack away in the tab order; a pointer press leaves it on the button.
// Once the focus leaves both, the popover closes.
test("the PAN ▾ button opened from the keyboard puts the focus on the first SEND PAN knob", async ({ page }) => {
  const btn = strip(page, "CH 1").locator(".con-panbtn");
  const mix1 = page.locator('.con-spop .con-knob[aria-label="MIX 1 Pan"]');
  await btn.click();
  await expect(page.locator(".con-spop")).toBeVisible();
  await expect(mix1).not.toBeFocused();
  await btn.click();
  await expect(page.locator(".con-spop")).toBeHidden();

  await btn.focus();
  await page.keyboard.press("Enter");
  await expect(mix1).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator(".con-spop")).toBeHidden();
  await expect(btn).toHaveAttribute("aria-expanded", "false");
  await expect(btn, "Shift+Tab out of the popover lands on the button that opened it").toBeFocused();

  // Tab past the last knob closes it too, and moves on to the control after the button.
  await page.keyboard.press("Enter");
  await expect(mix1).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(
    page.locator('.con-spop .con-knob[aria-label="MIX 2 Pan"]'),
    "up from the first knob is the last",
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator(".con-spop")).toBeHidden();
  await expect(strip(page, "CH 1").locator(".con-tap")).toBeFocused();
});

// Inside the popover Up / Down walk the knobs, wrapping at the ends, and Left / Right step the
// focused knob's value; Tab still reaches them.
test("the arrow keys walk the SEND PAN knobs on Up / Down and step the focused one on Left / Right", async ({
  page,
}) => {
  const pop = page.locator(".con-spop");
  const knob = (mix: string) => pop.locator(".pcol", { hasText: mix }).locator(".con-knob");
  const val = (mix: string) => pop.locator(".pcol", { hasText: mix }).locator(".rv");
  await strip(page, "CH 1").locator(".con-panbtn").focus();
  await page.keyboard.press("Enter");
  await expect(knob("MIX 1")).toBeFocused();
  await expect(val("MIX 1"), "the premise: a fresh send is centred").toHaveText("C");
  await expect(val("MIX 2"), "the premise: a fresh send is centred").toHaveText("C");

  await page.keyboard.press("ArrowDown");
  await expect(knob("MIX 2")).toBeFocused();
  await expect(val("MIX 1"), "the walk stepped nothing").toHaveText("C");
  await page.keyboard.press("ArrowDown");
  await expect(knob("MIX 1"), "down from the last knob is the first").toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(knob("MIX 2"), "up from the first knob is the last").toBeFocused();
  await expect(val("MIX 2")).toHaveText("C");

  await page.keyboard.press("ArrowLeft");
  await expect(val("MIX 2")).toHaveText("L1");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(val("MIX 2")).toHaveText("R1");
  await expect(knob("MIX 2")).toBeFocused();
  await expect(val("MIX 1")).toHaveText("C");

  await page.keyboard.press("Shift+Tab");
  await expect(knob("MIX 1"), "Tab still walks the knobs").toBeFocused();
});

// A device-side change to CH 1 rebuilds its strip under an open SEND PAN popover and re-opens
// the popover against the fresh button. The button that had the focus is removed by that
// rebuild, which is not the operator moving the focus: the popover stays open.
test("a device-side rebuild of the strip keeps its SEND PAN popover open over a focused button", async ({ page }) => {
  await stubTauriDevice(page, { commands: LIVE_COMMANDS });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await page.click("#btn-view-console");
  const btn = strip(page, "CH 1").locator(".con-panbtn");
  await btn.click();
  await btn.focus();
  await expect(page.locator(".con-spop")).toBeVisible();
  await btn.evaluate((el) => el.setAttribute("data-before", ""));

  await setHeldReads(page, [PARAMS.CH_PAN.id]);
  await setDeviceValue(page, PARAMS.CH_PAN.id, 0, 10);
  await notifyParam(page, PARAMS.CH_PAN.id, 0, 10);
  await expect(strip(page, "CH 1").locator(".con-panbtn[data-before]"), "the strip was rebuilt").toHaveCount(0);
  await expect(page.locator(".con-spop")).toBeVisible();
  await expect(btn).toHaveAttribute("aria-expanded", "true");
  await expect(btn).toBeFocused();
  await setHeldReads(page, []);
});

test("a console popover flips above its anchor near the viewport bottom", async ({ page }) => {
  // Only the geometry proves the flip. Measure the popover on a tall viewport (room
  // below), then shrink the viewport so that room is gone: popTop must place the
  // popover above the anchor. The anchor is the meter-point badge, not the SEND PAN
  // button: below the window's minimum height the fader zone pins over the SENDS rack,
  // so the PAN button is in view only with the zone's height still free below it, and
  // its popover never runs short of room.
  await page.setViewportSize({ width: 1280, height: 1000 });
  const btn = strip(page, "CH 1").locator(".con-tap");
  const pop = page.locator(".con-tappop");
  await btn.click();
  await expect(pop).toBeVisible();
  const popBox = (await pop.boundingBox())!;
  const b = (await btn.boundingBox())!;
  expect(popBox.y).toBeGreaterThanOrEqual(b.y + b.height); // baseline: it opened below
  await page.keyboard.press("Escape");
  await expect(pop).toBeHidden();

  // The head + SENDS rack heights are viewport-independent, and the badge rides the
  // top of the fader zone, so it keeps its y; only the room below it shrinks
  // (re-measured to be safe).
  await page.setViewportSize({ width: 1280, height: Math.ceil(b.y + b.height + popBox.height) });
  await btn.click();
  await expect(pop).toBeVisible();
  const btnBox = (await btn.boundingBox())!;
  const above = (await pop.boundingBox())!;
  expect(above.y + above.height).toBeLessThanOrEqual(btnBox.y + 1);
});

test("hiding a MIX bus in the graph drops its rack column from every strip", async ({ page }) => {
  await expect(strip(page, "CH 1").getByRole("button", { name: "M2", exact: true })).toBeVisible();

  // Shelve MIX 2 from the graph via its inspector, then return to the console.
  await page.click("#btn-view-graph");
  await page.locator('g.node[data-id="bus.mix2"]').click();
  await page.click("#inspector button.subtle");
  await page.click("#btn-view-console");

  // The M2 column drops on every strip; M1 stays.
  await expect(page.getByRole("button", { name: "M2", exact: true })).toHaveCount(0);
  await expect(strip(page, "CH 1").getByRole("button", { name: "M1", exact: true })).toBeVisible();
});

test("the head MUTE drives the CH → STEREO assign, not the channel master", async ({ page }) => {
  const ch = strip(page, "CH 1");
  const mute = ch.getByRole("button", { name: "MUTE" });
  await expect(mute).toHaveAttribute("aria-pressed", "false"); // → STEREO assign ships on
  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "true"); // → STEREO assign off
  // The channel master is untouched: the strip is not dimmed, the power LED stays on.
  await expect(ch).not.toHaveClass(/inactive/);
  await expect(ch.locator(".con-power")).toHaveAttribute("aria-pressed", "true");
});

// The power LED's hit area reaches from the strip's own corner to where the name text starts
// and down to the chip row: every point in it presses the LED, and the name text, the rest of
// the device-name row and the chip row below do not.
test("the power LED's hit area covers the strip corner and stops at the name and the chips", async ({ page }) => {
  const ch = strip(page, "CH 1");
  await expect(ch.locator(".con-power")).toBeVisible();
  const hits = await ch.evaluate((stripEl) => {
    const s = stripEl.getBoundingClientRect();
    const txt = stripEl.querySelector(".con-scribble .name .txt")!.getBoundingClientRect();
    const id = stripEl.querySelector(".con-scribble .id")!.getBoundingClientRect();
    const chips = stripEl.querySelector(".con-chips")!.getBoundingClientRect();
    const onPower = (x: number, y: number): boolean => document.elementFromPoint(x, y)?.closest(".con-power") !== null;
    return {
      corners: [
        onPower(s.left + 1, s.top + 1),
        onPower(txt.left - 1, s.top + 1),
        onPower(s.left + 1, chips.top - 1),
        onPower(txt.left - 1, chips.top - 1),
      ],
      nameText: onPower(txt.left + 1, txt.top + txt.height / 2),
      idRow: onPower(txt.left + 4, id.top + id.height / 2),
      chipRow: onPower(s.left + 8, chips.top + 2),
    };
  });
  expect(hits.corners).toEqual([true, true, true, true]);
  expect(hits.nameText).toBe(false);
  expect(hits.idRow).toBe(false);
  expect(hits.chipRow).toBe(false);
});

test("the scribble power LED toggles the node master and dims the strip", async ({ page }) => {
  const ch = strip(page, "CH 1");
  const power = ch.locator(".con-power");
  await expect(power).toHaveAttribute("aria-pressed", "true"); // CH_ON ships on
  await expect(ch).not.toHaveClass(/inactive/);
  await power.click();
  await expect(power).toHaveAttribute("aria-pressed", "false");
  await expect(ch).toHaveClass(/inactive/);
  // The head MUTE (→ STEREO send) and the rack sends stay operable under the dim.
  const pre = col(page, "CH 1", "M1").locator(".con-slp");
  await pre.click();
  await expect(pre).toHaveAttribute("aria-pressed", "true");
});

// Scroll the strip rack to its right end and return where it landed, asserting it
// actually overflows at this viewport — otherwise a "the offset survived" assertion
// would pass on a rack that never moved.
const scrollStripsToEnd = async (page: Page): Promise<number> => {
  const strips = page.locator(".con-strips");
  await strips.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  const scrolled = await strips.evaluate((el) => el.scrollLeft);
  expect(scrolled).toBeGreaterThan(0);
  return scrolled;
};
const stripsScroll = (page: Page): Promise<number> => page.locator(".con-strips").evaluate((el) => el.scrollLeft);

test("a re-render keeps the strip scroll offset and the focused control", async ({ page }) => {
  // The power LED re-renders every strip (the dim state is per strip), replacing the
  // DOM under the operator: the strip area used to snap back to the left edge and
  // focus fell to the body. Device follow takes the same re-render on every device-side
  // edit while Live sync is on, where it read as the console blinking on its own.
  const scrolled = await scrollStripsToEnd(page);
  // The rightmost strip carrying a power LED — on screen at this offset, so the click
  // itself never scrolls.
  const power = page.locator(".con-strip .con-power").last();
  await power.click();
  await expect(power).toHaveAttribute("aria-pressed", "false");
  await expect(power).toBeFocused();
  expect(await stripsScroll(page)).toBe(scrolled);
});

// The control is found again by what it is, not by where it stood: turning HI-Z off from the
// keyboard brings +48V back into the tab order ahead of it, and the focus stays on Hi-Z
// rather than on HPF, the chip that took its old place — where the next Space would write.
test("a re-render that moves the tab order keeps the focus on the same chip", async ({ page }) => {
  const ch3 = strip(page, "CH 3");
  const hiZ = ch3.getByRole("button", { name: "Hi-Z", exact: true });
  const hpf = ch3.getByRole("button", { name: "HPF", exact: true });
  await hiZ.click();
  await expect(hiZ).toHaveAttribute("aria-pressed", "true");
  await expect(ch3.getByRole("button", { name: "+48V", exact: true })).toHaveAttribute("aria-disabled", "true");
  await hiZ.focus();
  await page.keyboard.press("Space");
  await expect(hiZ).toHaveAttribute("aria-pressed", "false");
  await expect(hiZ).toBeFocused();
  await expect(hpf).toHaveAttribute("aria-pressed", "false");
});

// The scroll offset survives a rebuild on its own: `render()` builds the new strips off
// the document and swaps them in with one call, so the rack is never laid out holding
// only part of them and the offset is never clipped. Saving and rewriting it around the rebuild instead forces a synchronous
// layout of the whole rack, several times the cost of a render without it, on a path
// Live sync takes for every device read-back. These two pin the offset so that cost
// cannot come back as the fix for a regression they would catch.
test("a re-render with nothing focused keeps the strip scroll offset", async ({ page }) => {
  const scrolled = await scrollStripsToEnd(page);
  // A rate change re-renders every strip (applyRateConstraints), with focus on the
  // picker — outside the rack, so nothing is restored into it.
  await chooseOption(page.locator("#rate-picker"), "192000");
  await expect(strip(page, "CH 5/6").locator(".con-chip", { hasText: "EQ" }).first()).toHaveClass(/readonly/);
  expect(await stripsScroll(page)).toBe(scrolled);
});

test("a re-render keeps the offset when the focused control is scrolled out of view", async ({ page }) => {
  // Restoring focus is what could move the rack: the control is off screen, so the
  // browser would scroll it into view if the restore did not pass preventScroll. Pinned
  // here for Chromium; the same check runs against WKWebView on every bench run
  // (scrollCheck in scripts/meter-bench.mjs), since this is engine behaviour.
  // Driven from the keyboard: a pointer would move focus to whatever it pressed, and
  // the point here is a control that keeps focus while sitting off screen.
  const power = strip(page, "CH 1").locator(".con-power");
  await power.focus();
  const scrolled = await scrollStripsToEnd(page);
  await page.keyboard.press("Enter"); // the per-strip dim re-renders every strip
  await expect(strip(page, "CH 1")).toHaveClass(/inactive/);
  expect(await stripsScroll(page)).toBe(scrolled);
  await expect(strip(page, "CH 1").locator(".con-power")).toBeFocused();
});

test("muting the channel master in the inspector dims the console strip", async ({ page }) => {
  await muteMasterViaInspector(page, "ch1"); // leaves the view on the console
  const ch = strip(page, "CH 1");
  await expect(ch).toHaveClass(/inactive/);
  await expect(ch.locator(".con-power")).toHaveAttribute("aria-pressed", "false");
});

/** How strongly an element is drawn: its own opacity times every ancestor's. */
const strength = (l: Locator) =>
  l.evaluate((el) => {
    let o = 1;
    for (let n: Element | null = el; n; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
    return o;
  });

// A strip whose master is off dims what carries no text — its grooves, its meter, its knob
// faces and its scribble's ground — while its controls stay operable, so their labels and
// the fader cap keep full strength. A send switched off and a strip with no sends keep
// their column and their header at full strength as well.
test("an inactive strip dims what carries no text, and its controls keep their strength", async ({ page }) => {
  await muteMasterViaInspector(page, "ch1");
  const ch = strip(page, "CH 1");
  await expect(ch).toHaveClass(/inactive/);
  // The positive control: the strip is marked at all.
  expect(await strength(ch.locator(".con-fader .track")), "fader groove").toBeLessThan(1);
  expect(await strength(ch.locator(".con-meter").first()), "meter").toBeLessThan(1);
  const knob = ch.locator(".con-knob").first();
  await expect(knob).toBeVisible();
  const veil = await knob.evaluate((el) => getComputedStyle(el, "::after").backgroundColor);
  expect(veil, "knob face veil").not.toMatch(/, 0\)$|^transparent$/);
  expect(await ch.locator(".con-scribble").evaluate((el) => getComputedStyle(el).boxShadow), "scribble veil").toContain(
    "inset",
  );
  for (const [what, el] of [
    ["MUTE chip", ch.getByRole("button", { name: "MUTE" })],
    ["EQ chip", ch.locator(".con-chip", { hasText: /^EQ$/ }).first()],
    ["fader cap", ch.locator(".con-fader .cap")],
    ["knob", knob],
    ["scribble", ch.locator(".con-scribble")],
    ["send chip", ch.locator(".con-sl").first()],
    ["SENDS header", ch.locator(".con-sh")],
  ] as const)
    expect(await strength(el), what).toBe(1);

  const ch2 = strip(page, "CH 2");
  const column = ch2.locator(".con-scol").first();
  await column.locator(".con-sl").click();
  await expect(column).toHaveClass(/\boff\b/);
  expect(await strength(column.locator(".con-sl")), "an OFF column's enable chip").toBe(1);

  const sendless = strip(page, "STEREO").locator(".con-sh");
  await expect(sendless).toHaveClass(/\bdim\b/);
  expect(await strength(sendless), "a sendless strip's SENDS header").toBe(1);
});

// The CONSOLE popovers' rows are 24px targets, and the SENDS rack's enable chip, PRE button
// and header reach into half of each gap around them: a press in a gap lands on the nearer
// control rather than on nothing, and never on the far one.
test("popover rows are 24px targets, and the rack's controls take their gaps", async ({ page }) => {
  const ch1 = strip(page, "CH 1");
  const heights = (l: Locator) => l.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  await ch1.locator(".con-tap").click();
  const tapRows = await heights(page.locator(".con-tappop .crow"));
  expect(tapRows.length).toBeGreaterThan(1);
  for (const h of tapRows) expect(h, "a meter-point row").toBeGreaterThanOrEqual(24);
  await page.keyboard.press("Escape");
  await ch1.locator(".con-ifxopen").click();
  const ifxRows = await heights(page.locator(".con-ifxpop .irow"));
  expect(ifxRows.length).toBeGreaterThan(1);
  for (const h of ifxRows) expect(h, "an INS FX row").toBeGreaterThanOrEqual(24);
  await page.keyboard.press("Escape");

  const at = (x: number, y: number) =>
    page.evaluate(
      ([px, py]) => {
        const e = document.elementFromPoint(px, py);
        return e?.closest(".con-sl, .con-slp, .con-sh")?.className.split(" ")[0] ?? e?.className ?? "";
      },
      [x, y] as const,
    );
  const column = ch1.locator(".con-scol").first();
  const chip = (await column.locator(".con-sl").boundingBox())!;
  const pre = (await column.locator(".con-slp").boundingBox())!;
  const mid = chip.x + chip.width / 2;
  // Every point of the gap between the two belongs to one of them, the upper part to the
  // chip; nothing in it falls through to the column.
  expect(await at(mid, chip.y + chip.height + 0.25), "just under the enable chip").toBe("con-sl");
  for (let y = chip.y + chip.height; y < pre.y; y += 0.5)
    expect(["con-sl", "con-slp"], `the gap at ${y}`).toContain(await at(mid, y));
  expect(await at(mid, pre.y - 0.25), "just over the PRE button").toBe("con-slp");
  expect(await at(mid, pre.y + pre.height / 2), "the PRE button's own middle").toBe("con-slp");
  expect(await at(mid, pre.y + pre.height + 2), "just under the PRE button").toBe("con-slp");
  const label = (await ch1.locator(".con-sh .lb").boundingBox())!;
  expect(await at(label.x + 2, label.y - 4), "just over the SENDS header").toBe("con-sh");
});

test("a MIX strip's head MUTE drives the MIX → STEREO TO ST switch", async ({ page }) => {
  // The MIX → STEREO "TO ST" ships off, so the MIX strip's MUTE starts pressed
  // (muted = not summed into the main mix). Clicking it turns TO ST on.
  const mute = strip(page, "MIX 1").getByRole("button", { name: "MUTE" });
  await expect(mute).toHaveAttribute("aria-pressed", "true"); // TO ST off = muted
  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "false"); // TO ST on
});

test("a MONITOR strip has no MUTE chip; its on/off is the power LED (MONITOR_ON)", async ({ page }) => {
  const mon = strip(page, "MONITOR 1");
  await expect(mon.getByRole("button", { name: "MUTE" })).toHaveCount(0); // no → STEREO send
  const power = mon.locator(".con-power");
  await expect(power).toHaveAttribute("aria-pressed", "true"); // MONITOR_ON ships on
  await expect(mon).not.toHaveClass(/inactive/);
  await power.click();
  await expect(power).toHaveAttribute("aria-pressed", "false");
  await expect(mon).toHaveClass(/inactive/);
});

test("a MONITOR strip has C.INT (on by default) and MONO (off) chips", async ({ page }) => {
  const mon = strip(page, "MONITOR 1");
  const cue = mon.getByRole("button", { name: "C.INT" });
  await expect(cue).toHaveAttribute("aria-pressed", "true"); // CUE Interrupt defaults on
  await expect(cue).toHaveAttribute("title", "Cue Interrupt");
  await cue.click();
  await expect(cue).toHaveAttribute("aria-pressed", "false");
  const mono = mon.getByRole("button", { name: "MONO" });
  await expect(mono).toHaveAttribute("aria-pressed", "false"); // MONO defaults off
  await mono.click();
  await expect(mono).toHaveAttribute("aria-pressed", "true");
});

test("the OSCILLATOR strip has no MUTE / ON chip; its on/off is the power LED", async ({ page }) => {
  const osc = strip(page, "OSCILLATOR");
  await expect(osc.getByRole("button", { name: "MUTE" })).toHaveCount(0);
  await expect(osc.getByRole("button", { name: "ON", exact: true })).toHaveCount(0); // no ON chip
  const power = osc.locator(".con-power");
  await expect(power).toHaveAttribute("aria-pressed", "false"); // OSC off at the factory
  await power.click();
  await expect(power).toHaveAttribute("aria-pressed", "true"); // generating
});

test("the STREAMING strip has a DELAY on/off chip and a TIME knob", async ({ page }) => {
  const strm = strip(page, "STREAMING");
  const delay = strm.getByRole("button", { name: "DELAY", exact: true });
  await expect(delay).toHaveAttribute("aria-pressed", "false"); // delay off at the factory
  await delay.click();
  await expect(delay).toHaveAttribute("aria-pressed", "true");
  const time = strm.locator(".con-knob[aria-label='TIME']");
  await expect(time).toBeVisible();
  await expect(time).toHaveAttribute("aria-valuenow", "1");
  await time.focus();
  await time.press("ArrowUp");
  await expect(time).toHaveAttribute("aria-valuenow", "2");
});

// The ruler draws the ticks the scale names (a unit test holds that each is a detent), in that order
// top to bottom, each at the fader travel of its own detent and the bottom one at off.
test("the dB scale ticks sit on real level_gain detents", async ({ page }) => {
  const ticks = await strip(page, "CH 1")
    .locator(".con-scale .t")
    .evaluateAll((els) =>
      els.map((e) => ({
        label: (e.textContent ?? "").replace("−", "-"),
        bottom: parseFloat((e as HTMLElement).style.bottom),
        top: e.getBoundingClientRect().top,
      })),
    );
  // Written out, not read from LEVEL_SCALE_TICKS: a tick dropped from the declaration has to fail here.
  expect(ticks.map((t) => t.label)).toEqual(["10", "5", "0", "-5", "-10", "-20", "-40", "-∞"]);
  const travel = LEVEL_SCALE_TICKS.map((db, i) =>
    i === LEVEL_SCALE_TICKS.length - 1 ? 0 : (levelToPos(db) / LEVEL_POS_MAX) * 100,
  );
  ticks.forEach((t, i) => expect(t.bottom, ticks[i].label).toBeCloseTo(travel[i], 6));
  const tops = ticks.map((t) => t.top);
  expect(tops, "drawn top to bottom").toEqual([...tops].sort((a, b) => a - b));
});

test("the -∞ tick sits at the fader's bottom of travel", async ({ page }) => {
  const s = strip(page, "CH 1");
  const fader = s.locator(".con-fader");
  await fader.focus();
  await page.keyboard.press("End"); // fader all the way down = off (-∞)
  await expect(s.locator(".con-readout .rd:not(.mtr) .rv")).toHaveText("-∞");
  const cap = await s.locator(".con-fader .cap").boundingBox();
  const tick = await s.locator(".con-scale .t").last().boundingBox();
  expect(cap).toBeTruthy();
  expect(tick).toBeTruthy();
  expect(Math.abs(cap!.y + cap!.height / 2 - (tick!.y + tick!.height / 2))).toBeLessThanOrEqual(1);
});

// The travel is a few pixels per detent, so a press that jumped to the pointer moved
// the level — and, live, the unit — before the operator had moved at all. The cap is
// grabbed where it is instead, anywhere on it rather than at its centre alone.
test("a press anywhere on the fader cap grabs it without moving the level", async ({ page }) => {
  const s = strip(page, "CH 1");
  const readout = s.locator(".con-readout .rd:not(.mtr) .rv");
  // Step off the factory value first: a double-click resets the fader to it, so a
  // stray one would otherwise read as "the press changed nothing".
  await s.locator(".con-fader").focus();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  const before = (await readout.textContent())!;

  const cap = (await s.locator(".con-fader .cap").boundingBox())!;
  const x = cap.x + cap.width / 2;
  for (const y of [cap.y + 1, cap.y + cap.height / 2, cap.y + cap.height - 1]) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    await expect(readout).toHaveText(before);
  }
});

// …and from that grab the cap tracks the pointer 1:1, which it did not while the drag
// was measured against the groove's inset rather than the cap's own travel.
test("a grabbed fader cap moves by the distance dragged", async ({ page }) => {
  const s = strip(page, "CH 1");
  const fader = (await s.locator(".con-fader").boundingBox())!;
  const detent = fader.height / 40; // the level grid's detents span the cap's travel
  const cap = (await s.locator(".con-fader .cap").boundingBox())!;
  const x = cap.x + cap.width / 2;
  const from = cap.y + cap.height / 2;

  await page.mouse.move(x, from);
  await page.mouse.down();
  await page.mouse.move(x, from + 3 * detent, { steps: 4 });
  await page.mouse.up();

  const after = (await s.locator(".con-fader .cap").boundingBox())!;
  // Half a detent for the grid snap, a pixel for the device scale factor.
  expect(Math.abs(after.y - cap.y - 3 * detent)).toBeLessThanOrEqual(detent / 2 + 1);
});

// The SENDS mini-fader is measured against its full height too, so its cap tracks the pointer
// 1:1 as the main fader's does, rather than running ahead of it.
test("a send column fader's cap moves by the distance dragged", async ({ page }) => {
  const fader = col(page, "CH 1", "M1").locator(".con-vfad");
  const box = (await fader.boundingBox())!;
  const detent = box.height / 40; // the level grid's detents span the cap's travel
  const cap = (await fader.locator(".cap").boundingBox())!;
  const x = cap.x + cap.width / 2;
  const from = cap.y + cap.height / 2;

  await page.mouse.move(x, from);
  await page.mouse.down();
  await page.mouse.move(x, from - 6 * detent, { steps: 4 });
  await page.mouse.up();

  const after = (await fader.locator(".cap").boundingBox())!;
  // Half a detent for the grid snap, a pixel for the device scale factor.
  expect(Math.abs(cap.y - after.y - 6 * detent)).toBeLessThanOrEqual(detent / 2 + 1);
});

// A press on the bare track still jumps, as an <input type="range"> does when clicked
// away from its thumb — and it now lands the cap centre on the pointer rather than up
// to six pixels off it.
test("a press on the bare fader track puts the cap under the pointer", async ({ page }) => {
  const s = strip(page, "CH 1");
  const fader = (await s.locator(".con-fader").boundingBox())!;
  const detent = fader.height / 40;
  const target = fader.y + fader.height * 0.8; // well below the factory cap position

  await page.mouse.move(fader.x + fader.width / 2, target);
  await page.mouse.down();
  await page.mouse.up();

  const cap = (await s.locator(".con-fader .cap").boundingBox())!;
  expect(Math.abs(cap.y + cap.height / 2 - target)).toBeLessThanOrEqual(detent / 2 + 1);
});

test("a node hidden in the graph drops from the console", async ({ page }) => {
  await expect(strip(page, "CH 1")).toBeVisible();
  await page.click("#btn-view-graph");
  await page.locator('g.node[data-id="ch1"]').click();
  await page.click("#inspector button.subtle");
  await page.click("#btn-view-console");
  await expect(strip(page, "CH 1")).toHaveCount(0);
  await expect(strip(page, "CH 2")).toBeVisible();
});

// A head's input chips are its source's: a jack's +48V (and Hi-Z where the jack has it), none on
// a digital source or on no source. So the shared head height has to hold for every wiring, not
// only the factory one — each shape below is a different set of chips on the same strips.
for (const [shape, wires] of [
  [
    "mono channels on the jacks with HI-Z",
    [
      ["in.micline_3_4", "ch1"],
      ["in.micline_3_4", "ch2"],
      ["in.micline_3_4", "ch3"],
      ["in.micline_3_4", "ch4"],
    ],
  ],
  ["a stereo channel on MIC/LINE 3/4", [["in.micline_3_4", "ch_5_6"]]],
  ["every channel on no source", []],
] as Array<[string, Array<[string, string]>]>) {
  test(`no head overflows the shared height, ${shape} @webkit`, async ({ page }) => {
    const connections = wires.map(([from, to]) => ({ from: `${from}:out`, to: `${to}:in`, kind: "source" }));
    await page.goto(
      `/?plan=${planParamZ({ format: "urx-router-plan", version: 1, modelId: "URX44V", connections, nodeParams: {} })}`,
    );
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await page.click("#btn-view-console");
    const heads = page.locator(".con-strip .con-head");
    await expect(heads.first()).toBeVisible();
    const overflow = await heads.evaluateAll((els) =>
      els.filter((e) => e.scrollHeight > e.clientHeight + 1).map((e) => e.textContent?.slice(0, 24) ?? ""),
    );
    expect(overflow, "a head taller than the shared height it is given").toEqual([]);
    const tops = await page
      .locator(".con-strip .con-fader")
      .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
    expect(new Set(tops).size, `faders start at ${new Set(tops).size} different offsets`).toBe(1);
  });
}

test("scrolling stays inside the strip grid (no window scroll) @webkit", async ({ page }) => {
  const m = await page.evaluate(() => {
    const app = document.documentElement;
    const strips = document.querySelector(".con-strips") as HTMLElement;
    return {
      bodyVOver: app.scrollHeight - app.clientHeight,
      stripsHOver: strips.scrollWidth - strips.clientWidth,
    };
  });
  expect(m.bodyVOver).toBe(0); // the window never scrolls vertically
  expect(m.stripsHOver).toBeGreaterThan(0); // strips overflow horizontally inside .con-strips
  // And the operator can get at the strips that overflow. The measurement above says only
  // that the content is wider than its box, which an `overflow: hidden` rack reports too.
  await scrollsByWheel(page, page.locator(".con-strips"), "x");
});

test("the longest meter-point badge fits within its strip", async ({ page }) => {
  const ch = strip(page, "CH 7/8");
  await ch.locator(".con-tap").click();
  await page.locator(".con-tappop .crow", { hasText: "PRE DUCKER" }).click();
  const fit = await ch.evaluate((s) => {
    const badge = s.querySelector(".con-tap")!.getBoundingClientRect();
    const box = s.getBoundingClientRect();
    return { leftIn: badge.left >= box.left, rightIn: badge.right <= box.right };
  });
  expect(fit.leftIn).toBe(true);
  expect(fit.rightIn).toBe(true);
});

test("the readout cells carry FADER / METER captions", async ({ page }) => {
  const readout = strip(page, "CH 1").locator(".con-readout");
  await expect(readout.locator(".rd:not(.mtr) .cap2")).toHaveText("FADER");
  await expect(readout.locator(".rd.mtr .cap2")).toHaveText("METER");
  await expect(readout.locator(".rd:not(.mtr) .rv")).toHaveText("0.00");
});

// The METER value is the readout's one text that changes while Live sync streams, so where it
// sits is held here: on the FADER value's line, centred in its own cell, in a cell no taller than
// the value's own line makes it, and in a readout as tall on a strip with no FADER cell as on the
// rest.
test("the METER value sits on the FADER value's line, in a readout as tall on every strip @webkit", async ({
  page,
}) => {
  const rows = await page.locator(".con-strip").evaluateAll((strips) =>
    strips.map((s) => {
      const text = (el: Element | null) => {
        if (!el) return null;
        const r = document.createRange();
        r.selectNodeContents(el);
        return r.getBoundingClientRect();
      };
      const ro = s.querySelector(".con-readout")!.getBoundingClientRect();
      const cell = s.querySelector(".con-readout .mtr");
      const meter = text(cell?.querySelector(".rv") ?? null);
      const fader = text(s.querySelector(".con-readout .rd:not(.mtr) .rv"));
      const c = cell?.getBoundingClientRect();
      const pad = cell ? getComputedStyle(cell) : null;
      const valueBox = cell?.querySelector(".rv")?.getBoundingClientRect();
      return {
        name: s.getAttribute("aria-label"),
        height: ro.height,
        meter: meter && { top: meter.top - ro.top, bottom: meter.bottom - ro.top, mid: (meter.left + meter.right) / 2 },
        fader: fader && { top: fader.top - ro.top, bottom: fader.bottom - ro.top },
        cellMid: c && pad ? (c.left + parseFloat(pad.paddingLeft) + c.right - parseFloat(pad.paddingRight)) / 2 : null,
        // Below the value's own box, only the cell's padding.
        below: c && pad && valueBox ? c.bottom - valueBox.bottom - parseFloat(pad.paddingBottom) : null,
      };
    }),
  );
  const both = rows.filter((r) => r.meter && r.fader);
  const meterOnly = rows.filter((r) => r.meter && !r.fader);
  expect(both.length).toBeGreaterThan(0);
  expect(meterOnly.length, "the OSCILLATOR and STREAMING strips carry the METER cell alone").toBeGreaterThan(0);
  const line = both[0].fader!;
  for (const r of rows.filter((x) => x.meter)) {
    expect(Math.abs(r.height - rows[0].height), `${r.name}: readout height`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(r.meter!.top - line.top), `${r.name}: METER value top`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(r.meter!.bottom - line.bottom), `${r.name}: METER value bottom`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(r.meter!.mid - r.cellMid!), `${r.name}: METER value centre`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(r.below!), `${r.name}: METER cell below its value`).toBeLessThanOrEqual(0.5);
  }
});

// While a MONITOR plays the CUE bus during Live sync — anything is cued and its Cue Interrupt is
// on — its strip meters the CUE bus: a ring in the CUE colour round the meter and the readout
// naming it, with the monitor's own meter kept as a thin line at the strip's right edge. The
// unit's Cue Interrupt and master ON are seeded on for both monitors, as the unit ships; the
// levels arrive through the stub's meter channel — the CUE bus at L -20 / R -14 dBFS, each
// monitor's own at -36 / -34, STEREO's POST at -46 / -44 — and the cue is a press on CH 7/8's chip.
const goLiveOnConsole = async (page: Page): Promise<void> => {
  await stubTauriDevice(page, { commands: LIVE_COMMANDS });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  for (const y of [0, 1]) {
    await setDeviceValue(page, PARAMS.MONITOR_CUE_INTERRUPT.id, y, 1);
    await setDeviceValue(page, PARAMS.MONITOR_ON.id, y, 1);
  }
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await page.click("#btn-view-console");
  await expect
    .poll(() => meterAddrsOf(page))
    .toEqual(
      expect.arrayContaining([
        [128, 0],
        [128, 1],
      ]),
    );
  await pushMeters(page, [
    [129, 0, -360],
    [129, 1, -340],
    [129, 2, -360],
    [129, 3, -340],
    [125, 0, -460],
    [125, 1, -440],
    [128, 0, -200],
    [128, 1, -140],
  ]);
};
const monitorStrip = (page: Page, id: string) => page.locator(`#console-host [data-cue-monitor="${id}"]`);
const cueChip = (page: Page, node: string) => page.locator(`#console-host .con-cue[data-cue="${node}"]`);
const cint = (page: Page, id: string) => monitorStrip(page, id).locator(`[data-ctl="${id}/cueInterrupt"]`);

test("a monitor playing the CUE bus meters it, and its own meter again once it does not", async ({ page }) => {
  await goLiveOnConsole(page);
  const [m1, m2] = [monitorStrip(page, "bus.mon1"), monitorStrip(page, "bus.mon2")];
  const st = page.getByRole("group", { name: "STEREO", exact: true });
  const caption = (s: Locator) => s.locator(".con-readout .mtr .cap2");
  const value = (s: Locator) => s.locator(".con-readout .mtr .rv");
  for (const m of [m1, m2]) {
    await expect(caption(m)).toHaveText("METER");
    await expect(value(m)).toHaveText("-34.0");
    await expect(m.locator(".con-meter.cue-meter")).toBeHidden();
  }

  await cueChip(page, "ch_7_8").click();
  for (const m of [m1, m2]) {
    await expect(m).toHaveClass(/cue-over/);
    await expect(m.locator(".con-meter.cue-meter")).toBeVisible();
    await expect(caption(m)).toHaveText("CUE");
    await expect(value(m)).toHaveText("-14.0");
  }
  // The ring is the CUE colour, the token the CUE chip lights in.
  const ring = await m1.locator(".con-meter.cue-meter").evaluate((m) => getComputedStyle(m, "::before").borderTopColor);
  expect(ring).toBe(await colorToken(page, "--cue"));
  // STEREO keeps its own meter, and carries no CUE column.
  await expect(st.locator(".con-meter.cue-meter")).toHaveCount(0);
  await expect(caption(st)).toHaveText("METER");
  await expect(value(st)).toHaveText("-44.0");

  // MONITOR 1's Cue Interrupt off: it plays its source again, and meters it.
  await cint(page, "bus.mon1").click();
  await expect(m1).not.toHaveClass(/cue-over/);
  await expect(caption(m1)).toHaveText("METER");
  await expect(value(m1)).toHaveText("-34.0");
  await expect(m2).toHaveClass(/cue-over/);

  await cueChip(page, "ch_7_8").click();
  await expect(m2).not.toHaveClass(/cue-over/);
  await expect(caption(m2)).toHaveText("METER");
  await expect(value(m2)).toHaveText("-34.0");
  await expect(m2.locator(".con-meter.cue-meter")).toBeHidden();
});

test("the live METER clips exactly the selected row, including both ends of the scale @webkit", async ({ page }) => {
  await goLiveOnConsole(page);
  const cell = monitorStrip(page, "bus.mon1").locator(".con-readout .mtr .rv");
  await expect(cell).toHaveText("-34.0");
  for (const level of [-599, -101, 0, -600, -1]) {
    await pushMeters(page, [
      [129, 0, level],
      [129, 1, level],
    ]);
    const expected = level === -600 ? "-∞" : (level / 10).toFixed(1);
    await expect(cell).toHaveText(expected);
    const column = cell.locator(".meter-values");
    if (level === -600) {
      await expect(column).toHaveCount(0);
      continue;
    }
    // The accessible text alone could be correct while another row is visible.
    const visible = await column.evaluate((el) => {
      const viewport = el.parentElement!;
      const box = viewport.getBoundingClientRect();
      const first = el.getBoundingClientRect();
      const rows = el.getAttribute("data-levels")!.split("\n");
      const step = el.scrollHeight / rows.length;
      return {
        clip: getComputedStyle(viewport).overflow,
        height: box.height / step,
        offset: (box.top - first.top) / step,
        value: rows[Math.round((box.top - first.top) / step)],
      };
    });
    expect(visible.clip).toBe("clip");
    expect(visible.height).toBeCloseTo(1);
    expect(visible.offset).toBeCloseTo(-level);
    expect(visible.value).toBe(expected);
  }
});

// The paint loop asks for no frame once every meter rests where its reading puts it, and a reading
// that changes is what starts it again. The frames are counted at the page's requestAnimationFrame.
test("the meters ask for no frame while every reading holds, and a new reading moves them again", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __frameAt: number; __frames: number };
    w.__frameAt = 0;
    w.__frames = 0;
    const real = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => {
      w.__frameAt = performance.now();
      w.__frames++;
      return real(cb);
    };
  });
  await goLiveOnConsole(page);
  const value = monitorStrip(page, "bus.mon1").locator(".con-readout .mtr .rv");
  await expect(value).toHaveText("-34.0");
  const quiet = () => page.evaluate(() => performance.now() - (window as unknown as { __frameAt: number }).__frameAt);
  const frames = () => page.evaluate(() => (window as unknown as { __frames: number }).__frames);
  await expect.poll(quiet, { message: "no frame asked for this long", timeout: 10_000 }).toBeGreaterThan(500);
  const before = await frames();
  await pushMeters(page, [
    [129, 0, -200],
    [129, 1, -100],
  ]);
  await expect(value).toHaveText("-10.0");
  expect(await frames()).toBeGreaterThan(before);
  await expect.poll(quiet, { message: "no frame asked for this long", timeout: 10_000 }).toBeGreaterThan(500);
});

// The monitor's line is drawn at half strength; on a strip whose master is off it takes the
// meter's dim on top, rather than the dim replacing its own.
test("a monitor's own line takes the dim of a strip whose master is off, on top of its own", async ({ page }) => {
  await goLiveOnConsole(page);
  await cueChip(page, "ch_7_8").click();
  const m1 = monitorStrip(page, "bus.mon1");
  await expect(m1).toHaveClass(/cue-over/);
  await expect(m1).not.toHaveClass(/inactive/);
  const line = m1.locator(".con-meter:not(.cue-meter)");
  const cue = m1.locator(".con-meter.cue-meter");
  expect(await strength(line)).toBeCloseTo(0.5, 5);
  expect(await strength(cue)).toBeCloseTo(1, 5);
  await m1.locator(".con-power").click();
  await expect(m1).toHaveClass(/inactive/);
  expect(await strength(line)).toBeCloseTo(0.25, 5);
  expect(await strength(cue)).toBeCloseTo(0.5, 5);
});

// The ring stands on the panel on both sides, so in the light theme it is set against the panel
// alone; the readout's CUE caption is text a reader needs.
test("the CUE ring and the CUE readout clear their ratios in the light theme", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("urx-theme", "light"));
  await goLiveOnConsole(page);
  await cueChip(page, "ch_7_8").click();
  const m1 = monitorStrip(page, "bus.mon1");
  await expect(m1).toHaveClass(/cue-over/);
  const { ring, ground } = await m1.evaluate((s) => ({
    ring: getComputedStyle(s.querySelector(".con-meter.cue-meter")!, "::before").borderTopColor,
    ground: getComputedStyle(s).backgroundColor,
  }));
  expect(await contrastRatio(page, ring, ground)).toBeGreaterThanOrEqual(3);
  const caption = m1.locator(".con-readout .mtr .cap2");
  await expect(caption).toHaveText("CUE");
  expect(await textContrast(page, caption)).toBeGreaterThanOrEqual(4.5);
  expect(await textContrast(page, m1.locator(".con-readout .mtr .rv"))).toBeGreaterThanOrEqual(4.5);
});

// The CUE column and the thin line take back what they add to the row, so a cue moves neither the
// fader nor the scale, and both meters stay inside the strip.
test("a cue leaves a monitor's fader and scale where they stand, inside the strip @webkit", async ({ page }) => {
  await goLiveOnConsole(page);
  const m1 = monitorStrip(page, "bus.mon1");
  const geometry = () =>
    m1.evaluate((s) => {
      const rect = (e: Element) => {
        const r = e.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      };
      const box = (sel: string) => rect(s.querySelector(sel)!);
      return {
        strip: rect(s),
        fader: box(".con-fader"),
        scale: box(".con-scale"),
        cue: s.querySelector(".con-meter.cue-meter")!.getBoundingClientRect().width
          ? box(".con-meter.cue-meter")
          : null,
        line: box(".con-meter:not(.cue-meter)"),
      };
    });
  const idle = await geometry();
  expect(idle.cue).toBeNull();

  await cueChip(page, "ch_7_8").click();
  await expect(m1).toHaveClass(/cue-over/);
  const cued = await geometry();
  expect(cued.fader).toEqual(idle.fader);
  expect(cued.scale).toEqual(idle.scale);
  const cue = cued.cue!;
  // The CUE meter where the meter stood, the line right of it, both inside the strip's box.
  expect(cue.left).toBeGreaterThan(cued.scale.right);
  expect(cued.line.left).toBeGreaterThan(cue.right);
  expect(cued.line.right - cued.line.left).toBe(5);
  // The line ends inside the frame the strip takes while its monitor plays the CUE bus, which is
  // drawn over the strip's contents: under it, the line would lose its right lane.
  const frame = await m1.evaluate((s) => {
    const shadow = getComputedStyle(s, "::after").boxShadow;
    const spread = [...shadow.matchAll(/(-?[\d.]+)px/g)].map((m) => Number(m[1]))[3];
    return { spread, border: parseFloat(getComputedStyle(s).borderRightWidth) };
  });
  expect(frame.spread).toBeGreaterThan(0);
  expect(cued.line.right).toBeLessThanOrEqual(cued.strip.right - frame.border - frame.spread);
});

test("the meter-point badge shows a meter glyph, distinct from the send-tap PRE button", async ({ page }) => {
  const ch = strip(page, "CH 1");
  // The rack carries the PRE send-tap buttons; only the meter badge gets the glyph.
  await expect(ch.locator(".con-slp").first()).toBeVisible();
  await expect(ch.locator(".con-tap .mtr-ico")).toHaveCount(1);
});

test("switching the model rebuilds the console strip set in place", async ({ page }) => {
  // URX44V carries four mono channels (CH 1..CH 4); URX22 has only two, pairing the
  // rest, so CH 4 is a mono strip here but CH 3/4 (a stereo pair) is not. Switching
  // the model must re-render the console with the new device's strips (via refresh),
  // without leaving the view or dropping the master.
  await expect(strip(page, "CH 4")).toBeVisible();
  await expect(strip(page, "CH 3/4")).toHaveCount(0);

  await chooseOption(page.locator("#model-picker"), "URX22");
  await expect(page.locator("#model-picker")).toHaveValue("URX22");

  await expect(page.locator("#console-host")).toBeVisible(); // still on the console
  await expect(strip(page, "CH 4")).toHaveCount(0); // URX22 has no mono CH 4
  await expect(strip(page, "CH 3/4")).toBeVisible(); // now a stereo pair
  await expect(strip(page, "STEREO")).toBeVisible(); // master persists
});

test("a very short window keeps a usable fader instead of crushing it @webkit", async ({ page }) => {
  // The head and the SENDS rack are fixed heights, so a short window (devtools
  // docked to the bottom) used to squeeze the fader zone to nothing. It now holds
  // a floor and the overflow goes to the strip grid's vertical scroll.
  await page.setViewportSize({ width: 1280, height: 380 });
  const zone = strip(page, "CH 1").locator(".con-faderzone");
  await expect(zone).toBeVisible();
  const box = await zone.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(140);
  // The window itself still never scrolls — the strip grid owns the overflow.
  const m = await page.evaluate(() => {
    const app = document.documentElement;
    const strips = document.querySelector(".con-strips") as HTMLElement;
    return { bodyVOver: app.scrollHeight - app.clientHeight, stripsVOver: strips.scrollHeight - strips.clientHeight };
  });
  expect(m.bodyVOver).toBe(0);
  expect(m.stripsVOver).toBeGreaterThan(0);
  // ...and the part of the strip below the fold is reachable, which the overflow figure
  // alone does not say: a rack that clips instead of scrolling reports the same number.
  await scrollsByWheel(page, page.locator(".con-strips"), "y");
});

test("below the window's minimum height the faders and meters stay in view @webkit", async ({ page }) => {
  // Under 640 px, which only docked devtools reach, the head alone filled the strip grid's
  // visible area and the fader zone sat entirely below the fold. The zone now pins to the
  // bottom of that area, and the head and the SENDS rack scroll beneath it.
  const grid = page.locator(".con-strips");
  const ch1 = strip(page, "CH 1");
  const zone = ch1.locator(".con-faderzone");
  // On the shortest views the zone reaches up over the scribble, and a press on it must not
  // land on the power LED's wider hit area.
  await page.setViewportSize({ width: 1280, height: 250 });
  const corner = (await zone.boundingBox())!;
  const hit = await page.evaluate(
    ([x, y]) => document.elementFromPoint(x, y)?.closest(".con-faderzone, .con-power")?.className,
    [corner.x + 3, corner.y + 3],
  );
  expect(hit).toBe("con-faderzone");
  await page.setViewportSize({ width: 1280, height: 400 });
  await expect(zone).toBeVisible();
  const view = () =>
    grid.evaluate((el) => {
      const top = el.getBoundingClientRect().top + el.clientTop;
      return { top, bottom: top + el.clientHeight };
    });
  const edges = async (loc: Locator) => {
    const b = (await loc.boundingBox())!;
    return { top: b.y, bottom: b.y + b.height };
  };
  let v = await view();
  let z = await edges(zone);
  expect(z.top).toBeGreaterThanOrEqual(v.top);
  expect(z.bottom).toBeLessThanOrEqual(v.bottom + 0.5);
  // A head control that takes focus is scrolled clear of the zone rather than left behind it.
  const knob = ch1.locator(".con-gain .con-knob").first();
  await knob.focus();
  z = await edges(zone);
  expect((await edges(knob)).bottom).toBeLessThanOrEqual(z.top + 0.5);
  // The end of the scroll still brings the readout under the zone into view.
  await grid.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  v = await view();
  expect((await edges(ch1.locator(".con-readout"))).bottom).toBeLessThanOrEqual(v.bottom + 0.5);
  // From the minimum window up the strip lays out as before: the zone is not pinned.
  await page.setViewportSize({ width: 1280, height: 640 });
  expect(await zone.evaluate((el) => getComputedStyle(el).position)).toBe("static");
});

test("every strip's head holds its own contents, so --head-h is not hand-measured", async ({ page }) => {
  // `--head-h` is one fixed height for every strip, so the tallest head sets it — and it has
  // been set by hand each time a chip row was added, with nothing to catch a value left with
  // almost no slack; this does. Overflow is invisible on screen (the head does not scroll),
  // which is exactly why it needs asserting rather than looking at.
  const overflow = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".con-strip")].map((strip) => {
      const head = strip.querySelector(".con-head") as HTMLElement;
      const cs = getComputedStyle(head);
      const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      const gap = parseFloat(cs.rowGap || cs.gap) || 0;
      const kids = [...head.children];
      const used =
        kids.reduce((sum, k) => sum + k.getBoundingClientRect().height, 0) + gap * Math.max(0, kids.length - 1);
      return {
        name: strip.querySelector(".con-scribble .name .txt")?.textContent?.trim() ?? "?",
        over: +(used + pad - head.getBoundingClientRect().height).toFixed(1),
      };
    }),
  );
  expect(overflow.length).toBeGreaterThan(10);
  expect(overflow.filter((s) => s.over > 0)).toEqual([]);
});

// Two channels on one jack name each other on the gain knob's tooltip, from the moment the
// second one is wired to it. The names print on the tooltip, from a zone over the knob, and
// reach a screen reader as the knob's description in their spoken form.
test("the gain knob names the other channel on its jack after a rewire", async ({ page }) => {
  const gain = (name: string) => strip(page, name).locator(".con-knob[aria-label='A.Gain']");
  const tip = (name: string) => gain(name).locator(":scope > .tip-zone");
  await expect(gain("CH 1")).not.toHaveAttribute("aria-description", /Shared/);
  await expect(tip("CH 1")).toHaveCount(0);
  await page.click("#btn-view-graph");
  // The press waits for the jack to hold still under the pointer, and the wire it draws is the
  // premise of the rest.
  const from = port(page, "in.micline_1_2:out");
  await from.hover();
  await drag(page, from, port(page, "ch3:in"));
  await expect(wire(page, "in.micline_1_2:out", "ch3:in")).toHaveCount(1);
  await page.click("#btn-view-console");
  await expect(tip("CH 1")).toHaveAttribute("title", "Shared with CH 3");
  await expect(tip("CH 3")).toHaveAttribute("title", "Shared with CH 1");
  await expect(gain("CH 1")).toHaveAttribute("aria-description", "Shared with C H 3");
  await expect(gain("CH 1")).not.toHaveAttribute("title");
});

// The SENDS header takes the app's amber ring, inside it as its rack neighbours do: the rack clips what
// is drawn outside it.
test("the SENDS header takes the amber focus ring inside it", async ({ page }) => {
  const sh = strip(page, "CH 1").locator(".con-sh");
  await page.keyboard.press("Shift");
  await sh.focus();
  const ring = await sh.evaluate((e) => {
    const s = getComputedStyle(e);
    return { fv: e.matches(":focus-visible"), color: s.outlineColor, offset: s.outlineOffset, style: s.outlineStyle };
  });
  expect(ring.fv).toBe(true);
  expect(ring).toMatchObject({ color: await colorToken(page, "--led"), offset: "-2px", style: "solid" });
});

// The scribble's lines read at the name's own ink: the device-name line under it, and both numbers of
// a stereo strip, whose shown side is underlined rather than the other faded.
test("draws the scribble's second line and both stereo numbers at the name's ink", async ({ page }) => {
  const name = await textContrast(page, strip(page, "CH 1").locator(".con-scribble .name .txt"));
  expect(await textContrast(page, strip(page, "CH 1").locator(".con-scribble .id"))).toBeCloseTo(name, 2);
  const side = strip(page, "CH 5/6").locator(".con-side");
  const digits = side.locator("span");
  await expect(digits).toHaveCount(2);
  const stereoName = await textContrast(page, side);
  for (const d of await digits.all()) expect(await textContrast(page, d)).toBeCloseTo(stereoName, 2);
  await expect(side.locator(".shown")).toHaveText("5");
  expect(await side.locator(".shown").evaluate((e) => getComputedStyle(e).textDecorationLine)).toBe("underline");
});

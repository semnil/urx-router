import { test, expect, type Page } from "./fixtures";
import { LIVE_COMMANDS, stubTauriDevice } from "./tauri-stub";
import { selectWire } from "./graph-helpers";
import { chooseOption } from "./choose-option";
import { planParamZ } from "./plan-param";
import { en } from "../src/i18n/en";

// microSD Rec track-pair slots hang in a chain under the SD Rec header; Track Count
// (read-only on the device) gates how many are shown. Uses the default factory
// board so the seeded per-pair record wires are present.
const node = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"]`);
const param = (page: Page, label: string) => page.locator("#inspector .param", { hasText: label });
const trackCount = (page: Page) => param(page, "Track Count").locator("select");

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
});

test("Track Count gates how many SD Rec track-pair slots are shown", async ({ page }) => {
  // Factory Track Count 16 → all 8 pairs (t1..t8) shown.
  await expect(node(page, "out.sdrec.t8")).toBeVisible();

  await node(page, "out.sdrec").click();
  await expect(trackCount(page)).toHaveValue("16");
  // The write never sends Track Count, so the row says so before any session.
  await expect(page.locator("#inspector").getByText(en.inspector.sdRecTrackCountUnsent)).toBeVisible();
  await expect(trackCount(page).locator("option")).toHaveText(["2", "4", "6", "8", "10", "12", "14", "16"]);

  await chooseOption(trackCount(page), "8");
  await expect(node(page, "out.sdrec.t4")).toBeVisible();
  await expect(node(page, "out.sdrec.t5")).toHaveCount(0);

  await chooseOption(trackCount(page), "4");
  await expect(node(page, "out.sdrec.t2")).toBeVisible();
  await expect(node(page, "out.sdrec.t3")).toHaveCount(0);
});

// 96 kHz caps Track Count at 8, which the rate pick lowers from 16 with no disabled node
// moving. The slots past it leave the board at once, and a wire selected into one goes from
// the Inspector rather than staying deletable there.
test("a rate pick that lowers Track Count takes the gated slots off the board", async ({ page }) => {
  await selectWire(page, "bus.stereo:out", "out.sdrec.t8:in");
  const heading = page.locator("#inspector h2", { hasText: /^Connection$/ });
  await expect(heading).toHaveCount(1);
  await chooseOption(page.locator("#rate-picker"), "96000");
  await expect(node(page, "out.sdrec.t4")).toBeVisible();
  await expect(node(page, "out.sdrec.t5")).toHaveCount(0);
  await expect(node(page, "out.sdrec.t8")).toHaveCount(0);
  await expect(heading).toHaveCount(0);
});

test("the SD Rec header shows no input connector and no routing list", async ({ page }) => {
  // The recorder header owns its track slots; it takes no direct wire, so its port
  // connector is not drawn and the inspector shows no routing list — only Track Count.
  await expect(node(page, "out.sdrec").locator(".port")).toHaveCount(0);
  await node(page, "out.sdrec").click();
  await expect(param(page, "Track Count")).toHaveCount(1);
  await expect(page.locator("#inspector").getByText("Routing", { exact: true })).toHaveCount(0);
});

test("a track slot can be shelved and restored via its chip, like a ducker", async ({ page }) => {
  // A Track-Count-inactive slot is hidden but gets NO chip (gated, not shelved), so
  // the shelf stays empty on a fresh board.
  await expect(page.locator(".hidden-shelf")).toBeHidden();
  // A slot the user shelves by hand DOES get a chip and is restorable — matching
  // the ducker nodes (it is not gated away, so it must be recoverable).
  await node(page, "out.sdrec.t4").click();
  await page.locator("#inspector button.subtle").click(); // Hide this node
  await expect(node(page, "out.sdrec.t4")).toHaveCount(0);
  const chip = page.locator(".hidden-shelf .chip", { hasText: "Track 7/8" });
  await expect(chip).toHaveCount(1);
  await chip.click();
  await expect(node(page, "out.sdrec.t4")).toBeVisible();
});

// `toBeVisible` is satisfied by a node that is in the DOM and painted, wherever the view
// happens to be — and a slot's position comes from the recorder it hangs under, whose own
// expanded note can put it past the bottom of the canvas. The shelf covers that bottom and is
// open exactly when a chip is clicked, so the slot the chip, the status line and the inspector
// all name has to land between the top of the canvas and the top of the shelf.
test.describe("restoring a slot into the smallest window", () => {
  test.use({ viewport: { width: 960, height: 640 } });

  test("puts the slot itself on screen, not the recorder it hangs under", async ({ page }) => {
    // A note on the recorder — three wrapped lines at the note's 21-character budget, so the
    // chain of slots below it starts far enough down to leave the canvas — and two nodes
    // shelved, so the shelf is still there after Track 7/8 comes back.
    const noted = {
      format: "urx-router-plan",
      version: 1,
      modelId: "URX44V",
      connections: [],
      notes: { "out.sdrec": "a note long enough to wrap across three whole lines here" },
      hidden: ["out.sdrec.t4", "bus.mix2"],
    };
    await page.goto(`/?plan=${planParamZ(noted)}`);
    await expect(page.locator("#statusbar")).toContainText("Plan loaded");
    await expect(node(page, "out.sdrec.t4")).toHaveCount(0);

    const host = (await page.locator("#graph-host").boundingBox())!;
    await page.mouse.move(host.x + host.width / 2, host.y + host.height / 2);
    for (let i = 0; i < 30; i++) await page.mouse.wheel(0, -120); // deepest zoom

    await page.locator(".hidden-shelf .chip", { hasText: "Track 7/8" }).click();

    const shelf = (await page.locator(".hidden-shelf").boundingBox())!;
    expect(await page.locator(".hidden-shelf .chip").count()).toBeGreaterThan(0);
    const slot = (await node(page, "out.sdrec.t4").boundingBox())!;
    expect(slot.y).toBeGreaterThanOrEqual(host.y);
    expect(slot.y + slot.height).toBeLessThanOrEqual(shelf.y);
  });
});

test("a track-pair slot records its factory source as a no-param record assign", async ({ page }) => {
  // Factory: track pair 1/2 records CH1/2 from the CH1 primary node — a record
  // source select (no level / pan / PRE-POST, unlike a bus send).
  await selectWire(page, "ch1:out", "out.sdrec.t1:in");
  await expect(page.locator("#inspector")).toContainText("SD Rec source select");
  await expect(page.locator("#inspector .param")).toHaveCount(0);
});

// Track Count is the device's while a live session holds it, so the inspector shows
// it read-only. The lock has to stay VISIBLE, and that is not free: a select gets a
// disabled look from the engine only while it is unstyled — in WebKit, the engine the
// macOS build renders in, an unstyled one dims its text and border sharply, and does
// not dim at all once a rule authors a colour and a background. Joining the app's
// select recipe took that away, so the panel's own read-only dim replaces it.
//
// The comparison is against what THIS engine does to a disabled select unaided,
// measured on the page rather than assumed, because the two engines disagree and
// this tier only runs one of them: Chromium dims one to 0.7 by itself, WebKit not at
// all. Asserting merely "dimmer than when enabled" would ride Chromium's own 0.7 and
// stay green with the rule deleted — in the engine where deleting it is invisible.
test("Track Count is locked and stays visibly dimmed while a live session holds the device", async ({ page }) => {
  await stubTauriDevice(page, { commands: LIVE_COMMANDS });
  await page.goto("/"); // the stub installs through addInitScript, so it needs its own load
  await node(page, "out.sdrec").click();
  await expect(trackCount(page)).toBeEnabled();
  const unaided = await page.evaluate(() => {
    const probe = document.createElement("select");
    probe.disabled = true;
    document.body.append(probe);
    const o = Number(getComputedStyle(probe).opacity);
    probe.remove();
    return o;
  });

  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");

  await node(page, "out.sdrec").click();
  await expect(trackCount(page)).toBeDisabled();
  const locked = await trackCount(page).evaluate((el) => {
    const cs = getComputedStyle(el);
    return { opacity: Number(cs.opacity), cursor: cs.cursor };
  });
  expect(locked.opacity).toBeLessThan(unaided);
  expect(locked.cursor).toBe("not-allowed");
});

// What a document that says nothing now shows. The loader completes a plan from the model's
// factory values, so an omitted key is the unit's own default on screen AND on the wire —
// the panel and the write can no longer disagree about it. Track Count is the row where the
// two used to differ: the inspector drew its own stand-in (8) while the model's factory value
// is 16, so a sparse document showed half the recorder.
test("a document that names no parameters shows the model's factory Track Count", async ({ page }) => {
  const sparse = {
    format: "urx-router-plan",
    version: 2,
    modelId: "URX44V",
    connections: [],
  };
  // The premise, asserted rather than assumed: this document is what is on screen. Every other
  // line below holds on the factory board `beforeEach` already navigated to, so a link the app
  // refused would leave the case green while measuring nothing. The wire count separates them
  // — a document naming no connections still draws the FIXED sends, so the discriminator is
  // fewer wires than the factory board rather than none, and it is measured in this same run
  // rather than written down.
  const factoryWires = await page.locator(".wire-hit").count();
  expect(factoryWires).toBeGreaterThan(0);
  await page.goto(`/?plan=${planParamZ(sparse)}`);
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await expect.poll(() => page.locator(".wire-hit").count()).toBeLessThan(factoryWires);
  await expect(node(page, "out.sdrec")).toBeVisible();

  await node(page, "out.sdrec").click();
  await expect(trackCount(page)).toHaveValue("16");
  // …and the graph agrees with the panel: 16 tracks is all 8 pairs.
  await expect(node(page, "out.sdrec.t8")).toBeVisible();
});

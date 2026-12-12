import { test, expect, colorToken, contrastRatio, type Locator, type Page } from "./fixtures";
import { seedExperimental, stubTauriBoot } from "./tauri-stub";
import { drag, port } from "./graph-helpers";
import { chooseOption } from "./choose-option";

// App-chrome behaviour: the theme and language rows in the Preferences modal
// (moved off the toolbar), the toolbar brand and Device-menu grouping, and the
// canvas hit-test after a zoom. These cut across the whole UI (toolbar + graph
// + console), which the per-feature specs do not exercise.

const wires = (page: Page) => page.locator("#graph-host .wire-hit");

// Pick one Preferences dropdown value and close the modal again (the tests
// that assert intermediate modal state keep the steps inline instead).
async function pickPref(page: Page, selector: string, value: string): Promise<void> {
  await page.click("#btn-prefs");
  await chooseOption(page.locator(selector), value);
  await page.click("#prefs-modal .consent-btn-secondary");
}

const connect = (page: Page, fromRef: string, toRef: string): Promise<void> =>
  drag(page, port(page, fromRef), port(page, toRef));

test.describe("theme", () => {
  test.beforeEach(async ({ page }) => {
    // Pin lang+model but NOT theme, so the toggle's localStorage write is what
    // drives the post-reload state (the beforeEach init script never re-pins it).
    await page.addInitScript(() => {
      localStorage.setItem("urx-lang", "en");
      localStorage.setItem("urx-model", "URX44V");
    });
  });

  test("the Preferences theme row applies each mode and persists the choice", async ({ page }) => {
    // Pin a dark OS so auto resolves predictably to dark.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");

    const html = page.locator("html");
    await page.click("#btn-prefs");
    const sel = page.locator("#prefs-theme");

    // No saved choice → auto, which under a dark OS resolves to dark.
    await expect(sel).toHaveValue("auto");
    await expect(html).toHaveAttribute("data-theme", "dark");

    // Each pick applies immediately behind the open modal.
    await chooseOption(sel, "light");
    await expect(html).toHaveAttribute("data-theme", "light");
    await expect(page.locator("#statusbar")).toHaveText("Switched to light mode");

    await chooseOption(sel, "dark");
    await expect(html).toHaveAttribute("data-theme", "dark");

    // Back to auto (follows the OS again = dark here).
    await chooseOption(sel, "auto");
    await expect(html).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("#statusbar")).toHaveText("Following the system theme");

    // The chosen mode survives a reload: pick light, reload, expect light again.
    await chooseOption(sel, "light");
    await page.reload();
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await expect(html).toHaveAttribute("data-theme", "light");
    await page.click("#btn-prefs");
    await expect(page.locator("#prefs-theme")).toHaveValue("light");
  });

  // A modal's title is a screen title, the role the inspector's heading also has: the same
  // weight and tracking, not the UA's bold.
  test("a modal title wears the same screen-title type as the inspector heading", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await page.locator('#graph-host g.node[data-id="ch1"]').click();
    const heading = page.locator("#inspector h2");
    await page.click("#btn-prefs");
    const title = page.locator("#prefs-title");
    await expect(title).toBeVisible();
    for (const prop of ["font-weight", "letter-spacing"]) {
      const want = await heading.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
      const got = await title.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
      // letter-spacing is in ems on both, so the 15 / 16px sizes resolve it differently.
      if (prop === "font-weight") expect(got).toBe(want);
      else expect(parseFloat(got) / 16).toBeCloseTo(parseFloat(want) / 15, 3);
    }
  });

  test("auto mode follows a live OS color-scheme change", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    const html = page.locator("html");
    // Default (no saved choice) is auto; a light OS resolves to light.
    await expect(html).toHaveAttribute("data-theme", "light");

    // Flipping the OS preference repaints without any interaction while in auto.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(html).toHaveAttribute("data-theme", "dark");
  });

  test("changing the theme inside the console view keeps the console rendered", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await page.click("#btn-view-console");
    await expect(page.locator("#console-host")).toBeVisible();
    const strips = await page.locator(".con-strip").count();

    await pickPref(page, "#prefs-theme", "light");

    // The console is CSS-variable themed, so it must stay up with all strips intact
    // (no re-mount, no blank view) when the palette flips under it.
    await expect(page.locator("#console-host")).toBeVisible();
    await expect(page.locator(".con-strip")).toHaveCount(strips);
  });
});

test.describe("language", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("urx-lang", "en");
      localStorage.setItem("urx-theme", "dark");
      localStorage.setItem("urx-model", "URX44V");
    });
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  });

  test("switching to Japanese relocalizes the modal, the toolbar and the console live", async ({ page }) => {
    await expect(page.locator("#btn-view-graph")).toHaveText("Graph");
    await page.click("#btn-view-console");
    // The first strip-group label is INPUTS (the rack's SENDS label stays English).
    await expect(page.locator(".con-grouplabel").first()).toHaveText("INPUTS");
    // The console's own localized string is the power LED's accessible name — the
    // strip's visible text is device wording, which every language repeats verbatim.
    // The PRE tooltip used to stand in for this and can no longer: `Pre-fader send`
    // is one of the five product terms the Japanese UI keeps in English, so the two
    // sides of the switch became the same bytes and the assertion stopped proving
    // that the console re-rendered at all. It is kept as the terminology pin instead.
    await expect(page.locator(".con-power").first()).toHaveAttribute("aria-label", /on slash off$/);
    // A MIX send's PRE: one into FX adds a second line saying the write never sends it, which moves
    // its tooltip off the button.
    const mixPre = page
      .locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) })
      .locator(".con-scol", { has: page.getByRole("button", { name: "M1", exact: true }) })
      .locator(".con-slp");
    await expect(mixPre).toHaveAttribute("title", "Pre-fader send");

    // The language dropdown lives in Preferences; picking 日本語 re-localizes the
    // open modal itself, the toolbar (static i18n), and the rendered console.
    await page.click("#btn-prefs");
    await expect(page.locator("#prefs-lang")).toHaveValue("en");
    await chooseOption(page.locator("#prefs-lang"), "ja");
    await expect(page.locator("#prefs-title")).toHaveText("環境設定");
    await expect(page.locator("#prefs-lang")).toHaveValue("ja");
    await page.click("#prefs-modal .consent-btn-secondary");

    await expect(page.locator("#btn-view-graph")).toHaveText("グラフ");
    await expect(page.locator("#btn-hide-unused")).toHaveText("未接続を隠す");
    // The console re-rendered: its own string followed the language …
    await expect(page.locator(".con-power").first()).toHaveAttribute("aria-label", /オン スラッシュ オフ$/);
    // … while the product term did not, in the same rack, at the same moment.
    await expect(mixPre).toHaveAttribute("title", "Pre-fader send");
    // The separators do not follow the language: vertical writing mode makes a
    // full-width glyph move the rack's geometry, so they stay English everywhere.
    await expect(page.locator(".con-grouplabel").first()).toHaveText("INPUTS");
  });

  test("an open selection survives a language switch with the inspector intact", async ({ page }) => {
    await page.locator('g.node[data-id="ch1"]').click();
    const params = await page.locator("#inspector .param").count();
    expect(params).toBeGreaterThan(0);
    await expect(page.locator("body")).toHaveClass(/has-selection/);

    await pickPref(page, "#prefs-lang", "ja");

    // The inspector re-renders in the new language but keeps the same selection
    // (param rows preserved, mobile bottom-sheet flag still set).
    await expect(page.locator("#inspector .param")).toHaveCount(params);
    await expect(page.locator("body")).toHaveClass(/has-selection/);
  });
});

test.describe("canvas hit-test", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("urx-lang", "en");
      localStorage.setItem("urx-theme", "dark");
      localStorage.setItem("urx-seed", "empty");
    });
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  });

  test("a legal connection still lands after zooming the canvas in", async ({ page }) => {
    const base = await wires(page).count();
    const svg = page.locator("#graph-host svg");
    const bb = await svg.boundingBox();
    if (!bb) throw new Error("no svg box");

    // Wheel-zoom in at the canvas centre, then draw a known-legal wire. The port
    // boundingBox is read after the zoom, so a correct hit-test still commits it.
    await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2);
    await page.mouse.wheel(0, -300);
    await connect(page, "in.micline_1_2:out", "ch_5_6:in");

    await expect(wires(page)).toHaveCount(base + 1);
    await expect(page.locator("#statusbar")).toHaveText("Connected");
  });
});

// The three focus vocabularies, each where it is read: the amber ring on an ordinary
// ground, and on a lit amber face an inset ring in the face's own ink. A pin per surface
// that wears the third one, because the rule names each by selector and a surface the
// list misses keeps the amber ring on amber, which changes no pixel.
test.describe("focus ring", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("urx-lang", "en");
      localStorage.setItem("urx-theme", "dark");
      localStorage.setItem("urx-model", "URX44V");
    });
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  });

  /** Focus a control the way a keyboard does, so `:focus-visible` is what matches. */
  const keyboardFocus = async (page: Page, target: Locator) => {
    await page.keyboard.press("Shift");
    await target.focus();
    expect(await target.evaluate((el) => el.matches(":focus-visible")), "the premise: a keyboard focus").toBe(true);
  };
  const ring = (target: Locator) =>
    target.evaluate((el) => {
      const s = getComputedStyle(el);
      return { style: s.outlineStyle, color: s.outlineColor, offset: s.outlineOffset, face: s.backgroundColor };
    });

  test("a lit chip's ring is drawn in the face's ink, not the accent the face is lit in", async ({ page }) => {
    await page.click("#btn-view-console");
    const chip = page
      .locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) })
      .locator(".con-chip", { hasText: /^EQ$/ })
      .first();
    await expect(chip).toHaveClass(/\bon\b/);
    await keyboardFocus(page, chip);
    const r = await ring(chip);
    expect(r.style).toBe("solid");
    expect(r.face).toBe(await colorToken(page, "--led-face"));
    expect(r.color).toBe(await colorToken(page, "--on-accent-ink"));
  });

  test("a CONSOLE strip root that holds the focus wears the rack's inset ring", async ({ page }) => {
    await page.click("#btn-view-console");
    const strip = page.locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) }).first();
    await keyboardFocus(page, strip);
    const r = await ring(strip);
    expect(r.style).toBe("solid");
    expect(r.color).toBe(await colorToken(page, "--led"));
    expect(parseFloat(r.offset)).toBeLessThan(0);
  });

  test("the selected swatch's ring moves out and lights when it takes focus", async ({ page }) => {
    await page.locator('#graph-host g.node[data-id="ch1"]').click();
    const sel = page.locator("#inspector .swatch.sel");
    await expect(sel).toHaveCount(1);
    const idle = await ring(sel);
    await keyboardFocus(page, sel);
    const focused = await ring(sel);
    expect(focused.color).toBe(await colorToken(page, "--led"));
    expect(focused.color).not.toBe(idle.color);
    expect(parseFloat(focused.offset)).toBeGreaterThan(parseFloat(idle.offset));
  });

  test("a checked menu item takes an inset ring, since its rail is already lit", async ({ page }) => {
    await page.click("#btn-view");
    await page.click("#btn-hide-off");
    await page.locator("#btn-view").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowUp");
    const item = page.locator("#btn-hide-off");
    await expect(item).toBeFocused();
    await expect(item).toHaveAttribute("aria-checked", "true");
    const r = await ring(item);
    expect(r.style).toBe("solid");
    expect(r.color).toBe(await colorToken(page, "--led"));
    expect(parseFloat(r.offset)).toBeLessThan(0);
  });
});

// The inspector's title stays pinned while its list scrolls, and nothing of the list shows or takes a
// press above it: the scroller carries no top inset of its own for the list to scroll through.
for (const [w, h] of [
  [1440, 900],
  [390, 844],
] as const)
  test(`the inspector's pinned title covers the top of the list at ${w}px @webkit`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.goto("/");
    await page.locator('#graph-host g.node[data-id="ch1"]').click();
    const title = page.locator("#inspector h2");
    await expect(title).toHaveText("CH 1");
    const inspector = page.locator("#inspector");
    // The narrow sheet slides up; it is read once it stands still.
    await expect
      .poll(() => inspector.evaluate((e) => getComputedStyle(e).transform))
      .toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
    await inspector.evaluate((e) => void (e.scrollTop = 300));
    const covered = await inspector.evaluate((ins) => {
      const r = ins.getBoundingClientRect();
      const pinned = [...ins.children].filter((c) => getComputedStyle(c).position === "sticky");
      const lowest = Math.max(...pinned.map((c) => c.getBoundingClientRect().top));
      const out: string[] = [];
      for (let y = r.top + 2; y < lowest; y += 2) {
        const hit = document.elementFromPoint(r.left + 60, y);
        if (!pinned.some((p) => p === hit || p.contains(hit))) out.push(`${Math.round(y - r.top)}: ${hit?.className}`);
      }
      return { out, gap: lowest - r.top };
    });
    expect(covered.gap, "the pinned title sits at the top edge").toBeLessThanOrEqual(2);
    expect(covered.out, "nothing of the list shows above the title").toEqual([]);
  });

// In the narrow sheet the close button pins beside the title: however far the list scrolls, the
// button is the one taking a press at its centre, the title's text stays clear of it, and it closes.
test("the narrow sheet's close button stays above the pinned title and closes it @webkit", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.locator('#graph-host g.node[data-id="ch1"]').click();
  const inspector = page.locator("#inspector");
  await expect
    .poll(() => inspector.evaluate((e) => getComputedStyle(e).transform))
    .toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
  for (const scroll of [0, 300]) {
    await inspector.evaluate((e, y) => void (e.scrollTop = y), scroll);
    const at = await inspector.evaluate((ins) => {
      const close = ins.querySelector<HTMLElement>(".inspector-close")!;
      const b = close.getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      const text = document.createRange();
      text.selectNodeContents(ins.querySelector("h2")!);
      return {
        onButton: close === hit || close.contains(hit),
        textRight: text.getBoundingClientRect().right,
        left: b.left,
      };
    });
    expect(at.onButton, `the button takes the press at scroll ${scroll}`).toBe(true);
    expect(at.textRight, `the title clears the button at scroll ${scroll}`).toBeLessThanOrEqual(at.left);
  }
  await page.locator("#inspector .inspector-close").click();
  await expect(page.locator("body")).not.toHaveClass(/has-selection/);
});

test.describe("toolbar", () => {
  test("the brand is the logo alone (no tagline, no meter decoration)", async ({ page }) => {
    // The brand block is static markup untouched by i18n / model state, so no
    // localStorage pinning is needed.
    await page.goto("/");
    await expect(page.locator(".brand .word")).toHaveText("URX·ROUTER");
    await expect(page.locator(".brand .meta")).toHaveCount(0);
    await expect(page.locator(".brand .seg")).toHaveCount(0);
  });

  // The rack's select recipe named the model picker by id, so the rate picker beside
  // it — same wrapper class, one control away — was never reached and wore the UA's
  // own menulist, a different system face in each engine, against the picker's
  // 12px --mono. Pinned as an equality between the two rather than as values, so it
  // holds through a token change and fails the moment one of them drops off the
  // recipe again.
  test("both rack pickers wear one face", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#model-picker")).toBeVisible();
    const face = (id: string) =>
      page.locator(`select#${id}`).evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          fontFamily: cs.fontFamily,
          fontSize: cs.fontSize,
          color: cs.color,
          backgroundColor: cs.backgroundColor,
          border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
          borderRadius: cs.borderTopLeftRadius,
          padding: cs.padding,
          cursor: cs.cursor,
        };
      });
    expect(await face("rate-picker")).toEqual(await face("model-picker"));
    // The equality alone would also hold if the recipe vanished and BOTH fell back to
    // the UA's menulist, so one value is anchored: the face is the theme's control
    // ground, resolved on the page rather than spelled out as a literal.
    expect((await face("model-picker")).backgroundColor).toBe(await colorToken(page, "--ctl-bg"));
  });

  // At phone width the breakpoint gives the rack and the inspector a 40px touch target,
  // and a select takes it only as a height: WebKit keeps a styled select at the
  // platform's own height whatever min-height says. The count is part of the check, so
  // a run that found no inspector select cannot pass on an empty loop.
  test("at phone width the rack and inspector selects take the 40px touch target @webkit", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem("urx-model", "URX44V"));
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await page.locator('#graph-host g.node[data-id="ch1"]').click();
    await expect(page.locator("#inspector select").first()).toBeVisible();
    const heights = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLSelectElement>(".model-select select, #inspector select")]
        .filter((el) => el.getClientRects().length > 0)
        .map((el) => ({
          id: el.id || (el.closest<HTMLElement>(".param")?.dataset.paramLabel ?? "an inspector select"),
          h: el.getBoundingClientRect().height,
        })),
    );
    expect(heights.filter((s) => s.id === "model-picker" || s.id === "rate-picker")).toHaveLength(2);
    expect(heights.length, "the inspector shows a select").toBeGreaterThan(2);
    for (const s of heights) expect(s.h, `${s.id} is a 40px target`).toBeGreaterThanOrEqual(40);
  });

  // The pressed view tab is white on a purple face. The dark theme's rail purple is a
  // mid-tone, so the tab takes a darker shade of the same hue there; the light theme's
  // rail colour already carries white.
  for (const theme of ["dark", "light"] as const) {
    test(`the pressed view tab's label clears AA in the ${theme} theme`, async ({ page }) => {
      await page.addInitScript((t) => localStorage.setItem("urx-theme", t), theme);
      await page.goto("/");
      const tab = page.locator("#btn-view-graph");
      await expect(tab).toHaveAttribute("aria-pressed", "true");
      const { ink, face } = await tab.evaluate((el) => {
        const s = getComputedStyle(el);
        return { ink: s.color, face: s.backgroundColor };
      });
      const rail = await colorToken(page, "--rail-channel");
      if (theme === "light") expect(face).toBe(rail);
      else expect(face).not.toBe(rail);
      expect(await contrastRatio(page, ink, face)).toBeGreaterThanOrEqual(4.5);
    });
  }

  // The View menu's two toggles are checkbox items with one label each: the state is
  // aria-checked, and the pressed look is keyed on it, so a checked toggle prints in the
  // accent ink while its label stays what it was.
  test("a checked View toggle keeps its label and wears the pressed look", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("urx-lang", "en"));
    await page.goto("/");
    const toggle = page.locator("#btn-hide-off");
    const ink = () => toggle.evaluate((el) => getComputedStyle(el).color);
    await page.click("#btn-view");
    await expect(toggle).toHaveAttribute("role", "menuitemcheckbox");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(toggle).toHaveText("Hide off sends");
    const accent = await colorToken(page, "--led-ink");
    expect(await ink()).not.toBe(accent);

    await toggle.click();
    await page.click("#btn-view");
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(toggle).toHaveText("Hide off sends");
    expect(await ink()).toBe(accent);
  });

  // The Device menu only shows under the Tauri shell; stub the bridge so its
  // grouping is testable in the browser.
  async function gotoWithDeviceMenu(page: Page, experimental: boolean): Promise<void> {
    await stubTauriBoot(page);
    if (experimental) await seedExperimental(page);
    await page.goto("/");
    await expect(page.locator("#model-picker")).toHaveValue("URX44V");
    await page.click("#btn-device");
    await expect(page.locator("#btn-fetch")).toBeVisible(); // the menu is open
  }

  // The rack is spaced by its gaps alone: no rule stands between the menus, the menus and the gear sit 6px
  // apart, the rest 10px, and the right group — the LIVE tally and the menus — stands at the rack's right end.
  test("spaces the rack by its gaps alone, the right group at its right end", async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 });
    await stubTauriBoot(page);
    await seedExperimental(page);
    await page.goto("/");
    await expect(page.locator("#btn-view-sim")).toBeVisible();
    await page.evaluate(() => {
      const tally = document.getElementById("live-tally")!;
      tally.hidden = false;
      tally.textContent = "LIVE";
    });
    const rect = (l: Locator) => l.evaluate((e) => e.getBoundingClientRect().toJSON() as DOMRect);
    const bar = await rect(page.locator("#toolbar"));
    const controls = await page
      .locator("#toolbar .tools > :not([hidden])")
      .evaluateAll((els) =>
        els
          .filter((e) => getComputedStyle(e).display !== "none")
          .map((e) => e.getBoundingClientRect().toJSON() as DOMRect),
      );
    expect(controls.length, "File, Device, View and the gear, with no rule between them").toBe(4);
    for (let i = 1; i < controls.length; i++) expect(controls[i].left - controls[i - 1].right).toBeCloseTo(6, 0);
    const tally = await rect(page.locator("#live-tally"));
    const tools = await rect(page.locator("#toolbar .tools"));
    const tabs = await rect(page.locator("#view-tabs"));
    expect(tools.left - tally.right).toBeCloseTo(10, 0);
    expect(bar.right - tools.right, "the right group ends at the rack's padding").toBeCloseTo(16, 0);
    expect(tally.left - tabs.right, "the room left over falls between the two groups").toBeGreaterThan(10);
    const picker = await rect(page.locator("#rate-picker"));
    const follow = await rect(page.locator("#follow-usb"));
    expect(follow.left - picker.right).toBeCloseTo(10, 0);
  });

  // Below its own width the rack scrolls, and its right edge fades into the bar while more lies past
  // it. The fade is a shade of its own over the edge, not a mask on the toolbar: a menu opened from
  // the rack is a fixed panel inside it, and stays whole.
  test("fades its right edge while more lies past it, and leaves an open menu whole @webkit", async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 640 });
    await page.goto("/");
    const bar = page.locator("#toolbar");
    const shade = () => bar.evaluate((e) => getComputedStyle(e, "::after").content);
    await expect(bar).toHaveClass(/\boverflow-end\b/);
    expect(await shade()).not.toBe("none");
    await page.click("#btn-file");
    const item = page.locator("#btn-new");
    await expect(item).toBeVisible();
    const at = (await item.boundingBox())!;
    const hit = await page.evaluate(
      ([x, y]) => document.elementFromPoint(x, y)?.id ?? "",
      [at.x + at.width / 2, at.y + at.height / 2],
    );
    expect(hit, "the open menu is what a press there reaches").toBe("btn-new");
    expect(await item.evaluate((e) => getComputedStyle(e.closest("#toolbar")!).maskImage)).toBe("none");
    await page.keyboard.press("Escape");
    // Scrolled to its end, nothing lies past the edge.
    await bar.evaluate((e) => void (e.scrollLeft = e.scrollWidth));
    await expect(bar).not.toHaveClass(/\boverflow-end\b/);
    await page.setViewportSize({ width: 1400, height: 800 });
    await bar.evaluate((e) => void (e.scrollLeft = 0));
    await expect(bar, "at a width the rack fits, no edge is marked").not.toHaveClass(/\boverflow-end\b/);
  });

  test("the device menu groups live sync, transfers, MIDI, and the experimental self-test", async ({ page }) => {
    await gotoWithDeviceMenu(page, true);
    await expect(page.locator("#btn-midi")).toBeVisible();
    await expect(page.locator("#btn-selftest")).toBeVisible();
    await expect(page.locator("#device-menu .menu-sep[data-experimental-only]")).toBeVisible();
  });

  test("with experimental mode off MIDI stays but the self-test hides with its separator", async ({ page }) => {
    await gotoWithDeviceMenu(page, false);
    await expect(page.locator("#btn-midi")).toBeVisible();
    await expect(page.locator("#btn-selftest")).toBeHidden();
    await expect(page.locator("#device-menu .menu-sep[data-experimental-only]")).toBeHidden();
  });
});

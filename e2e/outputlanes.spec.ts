import { test, expect, type Locator, type Page } from "./fixtures";
import { chooseOption } from "./choose-option";
import { drag, faceplate, port, tapJack, wire } from "./graph-helpers";
import {
  deviceValueOf,
  dialogsOf,
  LIVE_COMMANDS,
  notifyParam,
  setDeviceValue,
  stubTauriDevice,
  writesOf,
} from "./tauri-stub";
import { PARAMS } from "../src/core/control/params";
import { en } from "../src/i18n/en";

// The unit stores the two halves of an analog output's patch, a USB output's source, MONITOR's
// and STREAMING's source and each microSD Rec track apart, and holds whatever a write over the
// control link gives each half — a swap, two sources, one half clear. A read takes both halves,
// and the plan holds anything other than one source's L and R in order as wires carrying
// `lanes`: the board draws one line per half, lettered L / R at the receiver's input and, for a
// source with two sides, at the source's output; and no write sends such a receiver anything, so the
// unit keeps the halves it holds there.
const MAIN = PARAMS.OUT_PATCH_MAIN.id;
const LINE = PARAMS.OUT_PATCH_LINE.id;
const USB_A = PARAMS.USB_OUT_SRC_A.id;
const USB_SUB = PARAMS.USB_OUT_SRC_SUB.id;
const SD_REC = PARAMS.SD_REC_SOURCE.id;
const MAIN_IN = "out.main:in";
const LINE_IN = "out.line:in";
const USB_A_IN = "out.usbmain_a:in";
const USB_SUB_IN = "out.usbsub:in";
const T1_IN = "out.sdrec.t1:in";
const STEREO = "bus.stereo:out";
const MIX1 = "bus.mix1:out";
const CH1 = "ch1:out";
const CH2 = "ch2:out";
const CH56 = "ch_5_6:out";
/** The bus and channel ports the selectors hold, as the unit announces them. */
const STEREO_L = 256;
const STEREO_R = 257;
const MIX1_R = 289;
const CH1_SLOT = 0;
const CH2_SLOT = 1;
const CH56_L_SLOT = 4;
const CH56_R_SLOT = 5;

/** One line of a wire that carries lanes, by the receiver's half it feeds. */
const lane = (page: Page, from: string, to: string, side: "L" | "R"): Locator =>
  page.locator(`#graph-host .wire-hit[data-from="${from}"][data-to="${to}"][data-lane="${side}"]`);

/** The letters a wire's lines wear, at one end: `to` the receiver's input, `from` the source's output. */
const lettersOf = (page: Page, from: string, to: string, end: "from" | "to"): Promise<string[]> =>
  wire(page, from, to).first().locator("xpath=..").locator(`.wire-lane-letter[data-end="${end}"]`).allTextContents();

/** The badge a node carries when the read left it at its plan value (graph.ts). */
const unreadBadge = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"] text:text-is("?")`);

const undo = (page: Page) => page.keyboard.press("ControlOrMeta+z");

/** Seed one selector's two halves on the stubbed unit. */
async function halves(page: Page, paramId: number, l: number, r: number, yl = 0, yr = 1): Promise<void> {
  await setDeviceValue(page, paramId, yl, l);
  await setDeviceValue(page, paramId, yr, r);
}

async function heldAt(page: Page, paramId: number, yl = 0, yr = 1): Promise<Array<number | undefined>> {
  return [await deviceValueOf(page, paramId, yl), await deviceValueOf(page, paramId, yr)];
}

async function fetchFromDevice(page: Page): Promise<void> {
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20000 });
}

test.beforeEach(async ({ page }) => {
  await stubTauriDevice(page, { commands: LIVE_COMMANDS, confirm: "Ok" });
});

async function open_(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
}

test("a STEREO swap at MAIN OUT fetches as one line per half, lettered at both ends, and read in full", async ({
  page,
}) => {
  await open_(page);
  await halves(page, MAIN, STEREO_R, STEREO_L);

  await fetchFromDevice(page);

  await expect(wire(page, STEREO, MAIN_IN)).toHaveCount(2);
  await expect(lane(page, STEREO, MAIN_IN, "L")).toHaveCount(1);
  await expect(lane(page, STEREO, MAIN_IN, "R")).toHaveCount(1);
  // MAIN's L half takes STEREO's R side and its R half STEREO's L side.
  expect(await lettersOf(page, STEREO, MAIN_IN, "to")).toEqual(["L", "R"]);
  expect(await lettersOf(page, STEREO, MAIN_IN, "from")).toEqual(["R", "L"]);
  await expect(unreadBadge(page, "out.main")).toHaveCount(0);
});

test("CH 1 on a USB output's L and MIX 1's R side on its R fetch as two wires, the channel unlettered", async ({
  page,
}) => {
  await open_(page);
  await halves(page, USB_A, CH1_SLOT, MIX1_R);

  await fetchFromDevice(page);

  await expect(lane(page, CH1, USB_A_IN, "L")).toHaveCount(1);
  await expect(lane(page, MIX1, USB_A_IN, "R")).toHaveCount(1);
  await expect(wire(page, STEREO, USB_A_IN), "nothing of the plan's own wire is left").toHaveCount(0);
  expect(await lettersOf(page, CH1, USB_A_IN, "to")).toEqual(["L"]);
  // A mono channel has one side, so its end carries no letter.
  expect(await lettersOf(page, CH1, USB_A_IN, "from")).toEqual([]);
  expect(await lettersOf(page, MIX1, USB_A_IN, "to")).toEqual(["R"]);
  expect(await lettersOf(page, MIX1, USB_A_IN, "from")).toEqual(["R"]);
  await expect(unreadBadge(page, "out.usbmain_a")).toHaveCount(0);
});

test("a microSD Rec track pair on STEREO's L and MIX 1's R side fetches as two wires, track by track", async ({
  page,
}) => {
  await open_(page);
  await setDeviceValue(page, PARAMS.SD_REC_TRACK_COUNT.id, 0, 8); // 16 tracks, every pair on the board
  await halves(page, SD_REC, STEREO_L, MIX1_R);

  await fetchFromDevice(page);

  await expect(lane(page, STEREO, T1_IN, "L")).toHaveCount(1);
  await expect(lane(page, MIX1, T1_IN, "R")).toHaveCount(1);
  expect(await lettersOf(page, STEREO, T1_IN, "to")).toEqual(["L"]);
  expect(await lettersOf(page, STEREO, T1_IN, "from")).toEqual(["L"]);
  expect(await lettersOf(page, MIX1, T1_IN, "to")).toEqual(["R"]);
  expect(await lettersOf(page, MIX1, T1_IN, "from")).toEqual(["R"]);
  await expect(unreadBadge(page, "out.sdrec.t1")).toHaveCount(0);
});

// A mono channel never shows an L or an R, at a record track pair as anywhere: CH 2 on a track is a
// line from CH 2's own tap, and only the pair's input carries letters. The pair in order is the one
// wire from CH 1 the unit's list names "CH 1/2", and CH 1 on both tracks is not that pair.
test("a microSD Rec track pair holding mono channels apart draws a line from each channel's own tap, lettered at the pair only", async ({
  page,
}) => {
  await open_(page);
  await setDeviceValue(page, PARAMS.SD_REC_TRACK_COUNT.id, 0, 8);
  await halves(page, SD_REC, CH2_SLOT, CH1_SLOT); // Track 1/2: CH 2, then CH 1
  await halves(page, SD_REC, CH1_SLOT, CH1_SLOT, 2, 3); // Track 3/4: CH 1 on both
  await halves(page, SD_REC, CH2_SLOT, MIX1_R, 4, 5); // Track 5/6: CH 2, then MIX 1's R side
  await halves(page, SD_REC, CH1_SLOT, CH2_SLOT, 6, 7); // Track 7/8: CH 1/2 in order

  await fetchFromDevice(page);

  await expect(lane(page, CH2, T1_IN, "L")).toHaveCount(1);
  await expect(lane(page, CH1, T1_IN, "R")).toHaveCount(1);
  expect(await lettersOf(page, CH2, T1_IN, "to")).toEqual(["L"]);
  expect(await lettersOf(page, CH1, T1_IN, "to")).toEqual(["R"]);
  expect(await lettersOf(page, CH2, T1_IN, "from"), "no letter at a mono channel").toEqual([]);
  expect(await lettersOf(page, CH1, T1_IN, "from"), "no letter at a mono channel").toEqual([]);
  // Each line leaves its own channel's tap.
  const tapOf = async (ref: string) => (await tapJack(page, ref).boundingBox())!;
  const lineOf = async (from: string) => (await lane(page, from, T1_IN, from === CH2 ? "L" : "R").boundingBox())!;
  for (const from of [CH1, CH2]) {
    const tap = await tapOf(from);
    const line = await lineOf(from);
    expect(line.x, `${from}: leaves its own tap`).toBeLessThanOrEqual(tap.x + tap.width);
    expect(line.y + line.height, `${from}: reaches down to its own tap`).toBeGreaterThanOrEqual(tap.y);
  }

  await expect(lane(page, CH1, "out.sdrec.t2:in", "L")).toHaveCount(1);
  await expect(lane(page, CH1, "out.sdrec.t2:in", "R")).toHaveCount(1);
  expect(await lettersOf(page, CH1, "out.sdrec.t2:in", "from")).toEqual([]);

  await expect(lane(page, CH2, "out.sdrec.t3:in", "L")).toHaveCount(1);
  await expect(lane(page, MIX1, "out.sdrec.t3:in", "R")).toHaveCount(1);
  expect(await lettersOf(page, MIX1, "out.sdrec.t3:in", "from")).toEqual(["R"]);

  await expect(wire(page, CH1, "out.sdrec.t4:in")).toHaveCount(1);
  await expect(wire(page, CH1, "out.sdrec.t4:in")).not.toHaveAttribute("data-lane", /.*/);
  await expect(wire(page, CH2, "out.sdrec.t4:in")).toHaveCount(0);

  for (const slot of ["out.sdrec.t1", "out.sdrec.t2", "out.sdrec.t3", "out.sdrec.t4"])
    await expect(unreadBadge(page, slot), slot).toHaveCount(0);
});

// The write leaves such a receiver out — neither half, neither track — so the unit keeps what it
// holds there, whatever it moved to since the read; the status line names it where nothing else is
// written, and the confirm names it beside the changes that are.
test("Device > Write leaves out an output whose halves were read apart, and names it", async ({ page }) => {
  await open_(page);
  await halves(page, USB_A, CH1_SLOT, MIX1_R);
  await setDeviceValue(page, PARAMS.SD_REC_TRACK_COUNT.id, 0, 8);
  await halves(page, SD_REC, STEREO_L, MIX1_R);
  await fetchFromDevice(page);
  await expect(lane(page, CH1, USB_A_IN, "L")).toHaveCount(1);
  await expect(lane(page, MIX1, T1_IN, "R")).toHaveCount(1);

  // The unit moves on: both back to STEREO in order.
  await halves(page, USB_A, STEREO_L, STEREO_R);
  await halves(page, SD_REC, STEREO_L, STEREO_R);
  await page.click("#btn-device");
  await page.click("#btn-write");
  // The stub answers every name empty, so the line names those first.
  await expect(page.locator("#statusbar")).toHaveText(
    /^Nothing to write — (.+ — )?USB MAIN OUT A, Track 1\/2 take their L and R from different sources and are not written, so the device keeps its own$/,
    { timeout: 20000 },
  );
  expect(
    (await writesOf(page)).filter(([id]) => id === USB_A || id === SD_REC),
    "neither half of either is written",
  ).toEqual([]);
  expect(await heldAt(page, USB_A)).toEqual([STEREO_L, STEREO_R]);
  expect(await heldAt(page, SD_REC)).toEqual([STEREO_L, STEREO_R]);

  // Beside a change that does go out, the confirm says it, and the write still leaves them alone.
  await page.locator('#graph-host g.node[data-id="ch1"]').click();
  await page.locator("#inspector .param", { hasText: "HPF" }).getByRole("button", { name: "ON", exact: true }).click();
  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect(page.locator("#statusbar")).toHaveText(/^Wrote \d+ settings? to the device$/, { timeout: 20000 });
  expect(await dialogsOf(page)).toContainEqual(
    expect.stringContaining(
      "USB MAIN OUT A, Track 1/2 take their L and R from different sources and are not written — the device keeps its own.",
    ),
  );
  expect((await writesOf(page)).filter(([id]) => id === USB_A || id === SD_REC)).toEqual([]);
  expect(await heldAt(page, USB_A)).toEqual([STEREO_L, STEREO_R]);
});

test("Live sync starts on a unit holding a swap, and a converge writes nothing to that output", async ({ page }) => {
  // The session snapshots the plan the read produced as device truth, so a swap read as its
  // lanes is a complete read and the session comes up; what keeps the converge an Signal Type
  // edit starts off MAIN OUT is that no write sends a receiver holding lanes anything.
  await open_(page);
  await halves(page, MAIN, STEREO_R, STEREO_L);

  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await expect(lane(page, STEREO, MAIN_IN, "L")).toHaveCount(1);

  await page.locator('#graph-host g.node[data-id="ch3"]').click();
  await chooseOption(page.locator("#inspector .param", { hasText: "Signal Type" }).locator("select"), "1");
  await expect(page.locator("#statusbar")).toHaveText(/(?:^| — )→ device \(\d+\)$/, { timeout: 20000 });
  expect(
    (await writesOf(page)).filter(([id]) => id === PARAMS.SIGNAL_TYPE.id),
    "the converge ran",
  ).not.toEqual([]);
  expect(
    (await writesOf(page)).filter(([id]) => id === MAIN),
    "no write to MAIN OUT",
  ).toEqual([]);
  expect(await heldAt(page, MAIN)).toEqual([STEREO_R, STEREO_L]);
});

test("a change the unit announces on one half of a USB output reaches the board as lanes, during Live sync", async ({
  page,
}) => {
  // A hand on the unit, or another app over the link, moves one half alone; the follow read of
  // that output takes both halves and holds what it finds.
  await open_(page);
  await halves(page, USB_A, STEREO_L, STEREO_R);
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await expect(wire(page, STEREO, USB_A_IN)).toHaveCount(1);

  await setDeviceValue(page, USB_A, 1, MIX1_R);
  await notifyParam(page, USB_A, 1, MIX1_R);

  await expect(lane(page, STEREO, USB_A_IN, "L")).toHaveCount(1, { timeout: 20000 });
  await expect(lane(page, MIX1, USB_A_IN, "R")).toHaveCount(1);
  await expect(unreadBadge(page, "out.usbmain_a")).toHaveCount(0);
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
});

test("a source drawn onto an output holding lanes replaces them in one step, which one undo puts back", async ({
  page,
}) => {
  await open_(page);
  await halves(page, MAIN, STEREO_R, STEREO_L);
  await fetchFromDevice(page);
  await expect(wire(page, STEREO, MAIN_IN)).toHaveCount(2);

  await drag(page, port(page, MIX1), port(page, MAIN_IN));
  await expect(wire(page, MIX1, MAIN_IN)).toHaveCount(1);
  await expect(wire(page, MIX1, MAIN_IN)).not.toHaveAttribute("data-lane", /.*/);
  await expect(wire(page, STEREO, MAIN_IN)).toHaveCount(0);

  await undo(page);
  await expect(lane(page, STEREO, MAIN_IN, "L")).toHaveCount(1);
  await expect(lane(page, STEREO, MAIN_IN, "R")).toHaveCount(1);
  await expect(wire(page, MIX1, MAIN_IN)).toHaveCount(0);
});

test("deleting a lane's wire clears the half it fed and leaves the other, and undo puts it back", async ({ page }) => {
  await open_(page);
  await halves(page, USB_A, CH1_SLOT, MIX1_R);
  await fetchFromDevice(page);

  await lane(page, CH1, USB_A_IN, "L").dispatchEvent("pointerdown");
  await lane(page, CH1, USB_A_IN, "L").dispatchEvent("pointerup");
  await page.keyboard.press("Delete");
  await expect(page.locator("#statusbar")).toHaveText("Connection deleted");
  await expect(wire(page, CH1, USB_A_IN)).toHaveCount(0);
  await expect(lane(page, MIX1, USB_A_IN, "R")).toHaveCount(1);

  await undo(page);
  await expect(lane(page, CH1, USB_A_IN, "L")).toHaveCount(1);
  await expect(lane(page, MIX1, USB_A_IN, "R")).toHaveCount(1);
});

// During Live sync the session writes no output whose halves the plan holds apart, so an edit that
// would leave one held apart differently from the unit is held back: deleting one of two lanes'
// wires, and an undo putting lanes back where a drawn source stands. Drawing one source onto the
// output is taken and written.
test("during Live sync, a deletion or an undo that would leave an output's halves apart is held back", async ({
  page,
}) => {
  await open_(page);
  await halves(page, USB_A, CH1_SLOT, MIX1_R);
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
  await expect(lane(page, CH1, USB_A_IN, "L")).toHaveCount(1);

  await lane(page, CH1, USB_A_IN, "L").dispatchEvent("pointerdown");
  await lane(page, CH1, USB_A_IN, "L").dispatchEvent("pointerup");
  await page.keyboard.press("Delete");
  await expect(page.locator("#statusbar")).toHaveText(en.status.splitEditRefused("USB MAIN OUT A"));
  await expect(lane(page, CH1, USB_A_IN, "L")).toHaveCount(1);
  await expect(lane(page, MIX1, USB_A_IN, "R")).toHaveCount(1);

  // One source drawn over the lanes is taken and goes out.
  await drag(page, port(page, STEREO), port(page, USB_A_IN));
  await expect(wire(page, STEREO, USB_A_IN)).toHaveCount(1);
  await expect.poll(() => heldAt(page, USB_A), { timeout: 20000 }).toEqual([STEREO_L, STEREO_R]);

  await undo(page);
  await expect(page.locator("#statusbar")).toHaveText(en.status.undoSplit("USB MAIN OUT A"));
  await expect(wire(page, STEREO, USB_A_IN)).toHaveCount(1);
  await expect(wire(page, CH1, USB_A_IN)).toHaveCount(0);
  expect(await heldAt(page, USB_A)).toEqual([STEREO_L, STEREO_R]);
  expect(
    (await writesOf(page)).filter(([id, value]) => id === USB_A && value !== STEREO_L && value !== STEREO_R),
    "nothing but the drawn source went to that output",
  ).toEqual([]);
});

// The letters sit beside the jacks and never on a node: the receiver's left of its input port,
// "L" above the port's centre and "R" below it, and a source's right of its output port the same
// way. Asked of two outputs one above the other, MAIN and LINE both swapped, where a letter set
// above or below its port is the one that could reach the next node.
test("the lane letters sit beside the jacks and on no node face @webkit", async ({ page }) => {
  await open_(page);
  await halves(page, MAIN, STEREO_R, STEREO_L);
  await halves(page, LINE, STEREO_R, STEREO_L);
  // …a stereo channel swapped at USB SUB OUT, below it, whose two lines leave CH 5/6's Rec Point tap upward
  // and turn at two heights, lettered left of the risers, each level with its own line…
  await halves(page, USB_SUB, CH56_R_SLOT, CH56_L_SLOT);
  // …and a record track pair on CH 1/2 the wrong way round: a line from each mono channel's own
  // tap, with no letter at either.
  await setDeviceValue(page, PARAMS.SD_REC_TRACK_COUNT.id, 0, 8);
  await halves(page, SD_REC, CH2_SLOT, CH1_SLOT);
  await fetchFromDevice(page);
  await expect(wire(page, STEREO, LINE_IN)).toHaveCount(2);
  await expect(wire(page, CH56, USB_SUB_IN)).toHaveCount(2);
  expect(await lettersOf(page, CH56, USB_SUB_IN, "from")).toEqual(["R", "L"]);
  await expect(lane(page, CH2, T1_IN, "L")).toHaveCount(1);
  await expect(lane(page, CH1, T1_IN, "R")).toHaveCount(1);
  expect(await lettersOf(page, CH2, T1_IN, "from")).toEqual([]);
  expect(await lettersOf(page, CH1, T1_IN, "from")).toEqual([]);

  // At the tap the two lines turn at different heights — the source's L side higher — and both
  // letters stand left of the jack, the L one above the R one.
  const box = async (l: Locator) => (await l.boundingBox())!;
  const tap = await box(tapJack(page, CH56));
  const tapLines = await Promise.all((await wire(page, CH56, USB_SUB_IN).all()).map(box));
  const tops = tapLines.map((b) => b.y).sort((x, y) => x - y);
  // A step of 9 board units, drawn smaller at this window's zoom; lines at one height differ by none.
  expect(tops[1] - tops[0], "the two lines turn at different heights").toBeGreaterThanOrEqual(3);
  const tapGroup = wire(page, CH56, USB_SUB_IN).first().locator("xpath=..");
  const fromL = await box(tapGroup.locator(`.wire-lane-letter[data-end="from"]`, { hasText: "L" }));
  const fromR = await box(tapGroup.locator(`.wire-lane-letter[data-end="from"]`, { hasText: "R" }));
  for (const [side, l] of [
    ["L", fromL],
    ["R", fromR],
  ] as const)
    expect(l.x + l.width, `tap ${side}: left of the jack`).toBeLessThanOrEqual(tap.x + tap.width / 2);
  expect(fromL.y + fromL.height / 2, "tap: L above R").toBeLessThan(fromR.y + fromR.height / 2);

  for (const into of [MAIN_IN, LINE_IN]) {
    const jack = await box(port(page, into));
    const centre = jack.y + jack.height / 2;
    const g = wire(page, STEREO, into).first().locator("xpath=..");
    for (const [side, above] of [
      ["L", true],
      ["R", false],
    ] as const) {
      const letter = await box(g.locator(`.wire-lane-letter[data-end="to"]`, { hasText: side }));
      expect(letter.x + letter.width, `${into} ${side}: left of the port`).toBeLessThanOrEqual(jack.x + jack.width / 2);
      if (above) expect(letter.y + letter.height, `${into} ${side}: above the centre`).toBeLessThanOrEqual(centre);
      else expect(letter.y, `${into} ${side}: below the centre`).toBeGreaterThanOrEqual(centre);
    }
    const source = await box(port(page, STEREO));
    for (const letter of await g.locator(`.wire-lane-letter[data-end="from"]`).all())
      expect((await box(letter)).x, `${into}: right of the source's port`).toBeGreaterThanOrEqual(
        source.x + source.width / 2,
      );
  }

  const faces = await Promise.all(
    (await page.locator("#graph-host g.node").evaluateAll((els) => els.map((el) => el.getAttribute("data-id")!))).map(
      async (id) => [id, await faceplate(page, id).boundingBox()] as const,
    ),
  );
  for (const letter of await page.locator("#graph-host .wire-lane-letter").all()) {
    const l = await box(letter);
    for (const [id, f] of faces) {
      if (!f) continue;
      const meets = l.x < f.x + f.width && f.x < l.x + l.width && l.y < f.y + f.height && f.y < l.y + l.height;
      expect(meets, `"${await letter.textContent()}" on ${id}`).toBe(false);
    }
  }
});

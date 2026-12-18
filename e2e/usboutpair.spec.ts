import { test, expect, type Page } from "./fixtures";
import { drag, port, tapJack, wire } from "./graph-helpers";
import { chooseOption } from "./choose-option";
import {
  deviceValueOf,
  dialogsOf,
  errorBoxOf,
  LIVE_COMMANDS,
  notifyBurst,
  notifyParam,
  setDeviceValue,
  stubTauriDevice,
  writesOf,
} from "./tauri-stub";
import { PARAMS, STEREO_ON as STEREO_CH_ON } from "../src/core/control/params";

// The unit's USB output source list carries a mono PAIR — `CH 1/2`, `CH 3/4` — beside the
// single mono channels, and writes it as the two channels' own input slots: L = the first
// channel's, R = the second's, where a single mono channel is the same slot on both halves.
// A plan holds that pair as two ordinary patch wires into the output, one from each channel.
//
// What these pin is where the operator meets it: the board after a device read, the Live
// session that read starts, and the two halves a pair on the board is written as. The two
// halves in any other combination — the pair the wrong way round, two channels of different
// pairs, one half left clear — name nothing the list offers, and the unit holds them all the
// same: the plan holds them as wires carrying `lanes`, one line per half on the board
// (e2e/outputlanes.spec.ts). What the read still cannot place is a port no node owns: the
// plan's own wire is kept and the output wears the unread badge.
const USB_OUT_A = PARAMS.USB_OUT_SRC_A.id;
const USB_A_IN = "out.usbmain_a:in";
/** The "no source" sentinel a selector holds — vd.ts's PORT_REF_NONE, spelled out because
 *  importing vd.ts into a spec fails on its import cycle. */
const PORT_REF_NONE = 0xffffffff;
const CH2_SLOT = 1;
const CH3_SLOT = 2;
const CH4_SLOT = 3;
const CH3 = "ch3:out";
const CH4 = "ch4:out";
const STEREO_TO_USB_A = ["bus.stereo:out", USB_A_IN] as const;

/** The tag a node carries while its master ON is off (graph.ts). */
const mutedTag = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"] text:text-is("MUTE")`);

/** The badge a node carries when the read left it at its plan value (graph.ts). */
const unreadBadge = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"] text:text-is("?")`);

/** A port no selector's list decodes. */
const UNPLACEABLE_PORT = 8888;

/** Every wire drawn into USB MAIN OUT A, whatever it comes from. */
const wiresIntoUsbA = (page: Page) => page.locator(`#graph-host .wire-hit[data-to="${USB_A_IN}"]`);

const node = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"]`);
const sigSelect = (page: Page) => page.locator("#inspector .param", { hasText: "Signal Type" }).locator("select");

/** Seed the unit's USB MAIN A source as the two halves the unit itself writes. */
async function usbOutA(page: Page, l: number, r: number): Promise<void> {
  await setDeviceValue(page, USB_OUT_A, 0, l);
  await setDeviceValue(page, USB_OUT_A, 1, r);
}

/** What the unit holds on USB MAIN A, as [L, R]. */
async function usbOutAOf(page: Page): Promise<Array<number | undefined>> {
  return [await deviceValueOf(page, USB_OUT_A, 0), await deviceValueOf(page, USB_OUT_A, 1)];
}

async function fetchFromDevice(page: Page): Promise<void> {
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20000 });
}

async function startLive(page: Page): Promise<void> {
  await page.click("#btn-device");
  await page.click("#btn-live");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
}

test.beforeEach(async ({ page }) => {
  await stubTauriDevice(page, { commands: LIVE_COMMANDS, confirm: "Ok" });
});

/** The app as the operator left it, before the page is opened. */
async function open_(page: Page, settings?: Record<string, unknown>): Promise<void> {
  if (settings) {
    await page.addInitScript((s) => localStorage.setItem("urx-settings", JSON.stringify(s)), settings);
  }
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
}

test("a USB output the unit holds on a mono PAIR fetches as the pair's two wires", async ({ page }) => {
  await open_(page);
  await usbOutA(page, CH3_SLOT, CH4_SLOT); // `CH 3/4` as the unit writes it

  await fetchFromDevice(page);

  // Both channels' own wires, and nothing of the plan's STEREO patch left beside them. A node
  // read in full carries no badge.
  await expect(wire(page, CH3, USB_A_IN)).toHaveCount(1);
  await expect(wire(page, CH4, USB_A_IN)).toHaveCount(1);
  await expect(wire(page, ...STEREO_TO_USB_A)).toHaveCount(0);
  await expect(unreadBadge(page, "out.usbmain_a")).toHaveCount(0);
});

test("a USB output on a single mono channel still fetches onto that channel alone", async ({ page }) => {
  await open_(page);
  await usbOutA(page, CH3_SLOT, CH3_SLOT); // `CH 3`: one slot on both halves

  await fetchFromDevice(page);

  // The control for the case above: the pair reading must not turn a single channel into
  // the pair it belongs to, and must not cost the reading that already worked.
  await expect(wire(page, CH3, USB_A_IN)).toHaveCount(1);
  await expect(wire(page, CH4, USB_A_IN)).toHaveCount(0);
  await expect(wire(page, ...STEREO_TO_USB_A)).toHaveCount(0);
  await expect(unreadBadge(page, "out.usbmain_a")).toHaveCount(0);
});

// The halves the unit's own list never produces. Each is held as the wires carrying the half
// each feeds, rather than being taken as the L half's channel, which the next write would then
// send on both halves, moving the unit off what it held — and rather than left unread, which
// kept the plan's own wire in place of what the unit holds.
const LANED = [
  {
    shape: "the pair the wrong way round",
    l: CH4_SLOT,
    r: CH3_SLOT,
    lines: [
      [CH4, "L"],
      [CH3, "R"],
    ],
  },
  {
    shape: "two channels of different pairs",
    l: CH2_SLOT,
    r: CH3_SLOT,
    lines: [
      ["ch2:out", "L"],
      [CH3, "R"],
    ],
  },
  { shape: "one half selected and the other clear", l: CH3_SLOT, r: PORT_REF_NONE, lines: [[CH3, "L"]] },
] as const;

for (const { shape, l, r, lines } of LANED) {
  test(`a USB output the unit holds on ${shape} fetches as the halves each wire feeds, read in full`, async ({
    page,
  }) => {
    await open_(page);
    await usbOutA(page, l, r);

    await fetchFromDevice(page);

    await expect(wire(page, ...STEREO_TO_USB_A)).toHaveCount(0);
    await expect(wiresIntoUsbA(page)).toHaveCount(lines.length);
    for (const [from, side] of lines)
      await expect(
        page.locator(`#graph-host .wire-hit[data-from="${from}"][data-to="${USB_A_IN}"][data-lane="${side}"]`),
      ).toHaveCount(1);
    await expect(unreadBadge(page, "out.usbmain_a")).toHaveCount(0);
  });
}

test("a USB output the unit holds on a port no node owns fetches as unread, with the plan's wire kept", async ({
  page,
}) => {
  await open_(page);
  await usbOutA(page, CH3_SLOT, UNPLACEABLE_PORT);

  await fetchFromDevice(page);

  await expect(wire(page, ...STEREO_TO_USB_A)).toHaveCount(1);
  await expect(wiresIntoUsbA(page)).toHaveCount(1);
  await expect(unreadBadge(page, "out.usbmain_a")).toHaveCount(1);
});

test("Live sync starts under All on a unit holding a mono PAIR, and writes nothing to that output", async ({
  page,
}) => {
  // The session snapshots the plan the read produced as device truth, so a pair read as its
  // two wires is a complete read and the session comes up. What makes that snapshot TRUE is
  // that the plan writes the pair as the unit's own two halves: a Signal Type edit converges,
  // re-reading the whole write scope and re-sending every address where the unit differs
  // from the plan's write, so a plan that wrote the pair any other way sends USB MAIN A here.
  await open_(page);
  await usbOutA(page, CH3_SLOT, CH4_SLOT);

  await startLive(page);
  await expect(wire(page, CH3, USB_A_IN)).toHaveCount(1);
  await expect(wire(page, CH4, USB_A_IN)).toHaveCount(1);

  await node(page, "ch3").click();
  await chooseOption(sigSelect(page), "1"); // STEREO
  // The flush's end: `→ device (n)` is written once its converge has finished, behind whatever
  // the line leads with.
  await expect(page.locator("#statusbar")).toHaveText(/(?:^| — )→ device \(\d+\)$/, { timeout: 20000 });
  expect(
    (await writesOf(page)).filter(([id]) => id === PARAMS.SIGNAL_TYPE.id),
    "the converge ran",
  ).not.toEqual([]);
  expect(
    (await writesOf(page)).filter(([id]) => id === USB_OUT_A),
    "no write to USB MAIN A",
  ).toEqual([]);
  expect(await usbOutAOf(page)).toEqual([CH3_SLOT, CH4_SLOT]);
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
  // Linking the pair leaves the output's two wires as they are.
  await expect(wire(page, CH3, USB_A_IN)).toHaveCount(1);
  await expect(wire(page, CH4, USB_A_IN)).toHaveCount(1);
});

test("a pair drawn partner first is written L = the primary's slot, R = the partner's", async ({ page }) => {
  // The wire order is the order the operator drew them in; the halves are the pair's own
  // order, as the unit writes `CH 3/4`.
  await open_(page);
  await usbOutA(page, PORT_REF_NONE, PORT_REF_NONE); // nothing selected
  await startLive(page);
  await expect(wiresIntoUsbA(page)).toHaveCount(0);

  await drag(page, tapJack(page, CH4), port(page, USB_A_IN));
  await drag(page, tapJack(page, CH3), port(page, USB_A_IN));
  await expect(wire(page, CH4, USB_A_IN)).toHaveCount(1);
  await expect(wire(page, CH3, USB_A_IN)).toHaveCount(1);

  await expect.poll(() => usbOutAOf(page), { timeout: 20000 }).toEqual([CH3_SLOT, CH4_SLOT]);
});

test("Live sync does not start while the unit holds a USB output on a port no node owns", async ({ page }) => {
  // The app's own rule, not a new one: a session snapshots the plan as device truth, so a
  // read that could not place a value refuses to start one (main.ts, liveReadIncomplete).
  await open_(page);
  await usbOutA(page, CH3_SLOT, UNPLACEABLE_PORT);

  await page.click("#btn-device");
  await page.click("#btn-live");

  // The failure reaches the operator as a dialog; the stub records what it was told to
  // show, so the assertion is on the text rather than on a box that may be a native one.
  await expect.poll(async () => (await dialogsOf(page)).join(" | "), { timeout: 20000 }).toContain("could not be read");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "false");
});

test("Scene only does not start Live sync on that unit either: a scene keeps the output patch", async ({ page }) => {
  // The scene device scope syncs what a scene on the unit keeps, and since System firmware
  // V1.5 that includes every output patch. A USB output the unit holds in a shape the read
  // cannot place is then routing this session syncs, and the same incomplete read refuses it.
  await open_(page, { deviceScope: "scene" });
  await usbOutA(page, CH3_SLOT, UNPLACEABLE_PORT);

  await page.click("#btn-device");
  await page.click("#btn-live");

  await expect.poll(async () => (await dialogsOf(page)).join(" | "), { timeout: 20000 }).toContain("could not be read");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "false");
});

/** A port no selector's list decodes, on both halves of MONITOR 1's source. */
async function monitor1Source(page: Page, value: number): Promise<void> {
  await setDeviceValue(page, PARAMS.MONITOR_SRC_L.id, 0, value);
  await setDeviceValue(page, PARAMS.MONITOR_SRC_R.id, 0, value);
}
const monitorSourceWrites = async (page: Page) =>
  (await writesOf(page)).filter(([id]) => id === PARAMS.MONITOR_SRC_L.id || id === PARAMS.MONITOR_SRC_R.id);

test("Scene only starts Live sync while a monitor source cannot be placed, and writes no monitor source", async ({
  page,
}) => {
  // What the scope does leave to the unit is the device-wide settings, the monitor source
  // selects among them. One the unit holds in a shape the read cannot place is routing this
  // session does not sync, and a verdict about it must not stop the session: the read does
  // not ask for it at all, which is also what keeps it out of the writes.
  await open_(page, { deviceScope: "scene" });
  await monitor1Source(page, UNPLACEABLE_PORT);

  await startLive(page);

  expect(await monitorSourceWrites(page), "the scope's own rule: no write to a device-wide setting").toEqual([]);
});

test("All does not start Live sync while a monitor source cannot be placed", async ({ page }) => {
  // The control for the case above: with every setting in the session the same seeding is
  // the incomplete read that refuses one, so what let the scene session start was the scope.
  await open_(page);
  await monitor1Source(page, UNPLACEABLE_PORT);

  await page.click("#btn-device");
  await page.click("#btn-live");

  await expect.poll(async () => (await dialogsOf(page)).join(" | "), { timeout: 20000 }).toContain("could not be read");
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "false");
});

test("Scene only keeps a session running when a monitor source turns unreadable mid-session", async ({ page }) => {
  // The in-session half of the case above: the session is up, the unit comes to hold a source
  // its list does not offer — the broker takes it from a write over the control link — and
  // the next whole-device read, the follow layer's answer to a burst wider than two hands,
  // must not end the session over routing it is not syncing.
  await open_(page, { deviceScope: "scene" });
  await startLive(page);

  await monitor1Source(page, UNPLACEABLE_PORT);
  // Five distinct controls, past the follow layer's MAX_CONCENTRATION of 3, seeded first so
  // the read finds what the burst announced — delivered as ONE batch, or the settle can fire
  // part-way and take the scoped path this case is not about.
  const burst: Array<{ paramId: number; y: number; value: number }> = [0, 1, 2, 3].map((y) => ({
    paramId: PARAMS.CH_FADER.id,
    y,
    value: 100,
  }));
  burst.push({ paramId: PARAMS.HA_GAIN.id, y: 0, value: 300 });
  for (const b of burst) await setDeviceValue(page, b.paramId, b.y, b.value);
  // Evidence that the WHOLE-device read ran rather than the scoped one: CH 5/6's ON, moved
  // with no notify of its own and on a node the burst does not name, reaches the board only
  // through a read of everything.
  await setDeviceValue(page, STEREO_CH_ON, 0, 0);
  await notifyBurst(page, burst);
  // Waited on the read's END, whichever way it ends: a whole-device follow read that
  // completes writes `← device (n)` to the status line, and one that fails ends the session
  // with a dialog. Asserting "still live" without this passes in the moments before a
  // failing read has finished, which is the exact failure this case is here to catch.
  await expect
    .poll(
      async () =>
        /(?:^| — )← device \(\d+\)$/.test((await page.locator("#statusbar").textContent()) ?? "") ||
        (await dialogsOf(page)).length > 0,
      { timeout: 20000 },
    )
    .toBe(true);
  expect(await dialogsOf(page), "no session-ending dialog").toEqual([]);
  await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
  await expect(mutedTag(page, "ch_5_6")).toHaveCount(1);

  // Follow is still following: a hand on the unit's CH 3 [ON] reaches the board.
  await setDeviceValue(page, PARAMS.CH_ON.id, 2, 0);
  await notifyParam(page, PARAMS.CH_ON.id, 2, 0);
  await expect(mutedTag(page, "ch3")).toHaveCount(1);
  expect(await monitorSourceWrites(page), "no write to a device-wide setting").toEqual([]);
});

for (const [scope, settings] of [
  ["All", undefined],
  ["Scene only", { deviceScope: "scene" }],
] as const) {
  test(`${scope} ends a session when a USB output turns unreadable mid-session`, async ({ page }) => {
    // The scope's other half, and the reason the monitor case is a SCOPE rule rather than a
    // relaxed one: a value the whole-device read cannot place, on a setting the session
    // syncs, is still the incomplete read that ends it — and both scopes sync the output patch.
    await open_(page, settings);
    await startLive(page);

    await usbOutA(page, CH3_SLOT, UNPLACEABLE_PORT);
    const burst: Array<{ paramId: number; y: number; value: number }> = [0, 1, 2, 3].map((y) => ({
      paramId: PARAMS.CH_FADER.id,
      y,
      value: 100,
    }));
    burst.push({ paramId: PARAMS.HA_GAIN.id, y: 0, value: 300 });
    for (const b of burst) await setDeviceValue(page, b.paramId, b.y, b.value);
    await notifyBurst(page, burst);

    await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "false", { timeout: 20000 });
    await expect.poll(async () => (await errorBoxOf(page)).join(" | ")).toContain("could not be read");
  });
}

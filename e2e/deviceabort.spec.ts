import { test, expect } from "./fixtures";
import type { Page } from "./fixtures";
import { faceplate } from "./graph-helpers";
import { FX_EFFECT_ARRAY_PARAM } from "../src/core/control/fx-effect";
import { PARAMS } from "../src/core/control/params";
import {
  dialogsOf,
  heldReadsOf,
  LIVE_COMMANDS,
  savedFilesOf,
  setDeviceValue,
  setHeldReads,
  setRefusedReads,
  stubTauriDevice,
  writesOf,
} from "./tauri-stub";

// The device paths abort rather than continue once a premise has failed: a write
// whose diff could not be read never writes, a fetch whose Follow USB read is
// refused leaves the board and its badge as they were, a fetch that switched models
// and then failed leaves the plan and its model as they were, an edit made while a
// fetch that switched models is reading is refused, a drag or a key held across that switch
// writes nothing into the switched plan, a unit whose firmware version
// could not be read is not touched at all, and a send that stops part-way offers a
// retry instead of a breakdown the user cannot act on.

interface StubOptions {
  /** null = the firmware read did not land (the Q-1 gate). */
  firmware?: string | null;
  /** Reject every vd_get, so the write's diff cannot establish device values. */
  failReads?: boolean;
}

// The write reads the unit's Console Lock (895) right after connecting and its clock state
// (sample rate 766 / Follow USB 848) before the diff, so those three are answered even under
// failReads: this file is about the DIFF read failing, and the clock read's own abort is
// samplerate.spec. Unlocked, 48 kHz matches the plan and Follow USB off means there is nothing
// to settle.
function stubDevice(page: Page, opts: StubOptions = {}): Promise<void> {
  return stubTauriDevice(page, { ...opts, values: { 895: 0, 766: 48000, 848: 0 } });
}

const setsOf = async (page: Page): Promise<number> => (await writesOf(page)).length;

test("a write whose diff cannot be read is canceled before anything is sent", async ({ page }) => {
  await stubDevice(page, { failReads: true });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");

  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-write");

  await expect(page.locator("#statusbar")).toContainText("Write canceled");
  await expect(page.locator("#statusbar")).toContainText("could not be read");
  // The abort happens before the confirm, so nothing reached the device.
  expect(await setsOf(page)).toBe(0);
  expect(await dialogsOf(page)).not.toContainEqual(expect.stringContaining("Write "));
});

/** A fetch's Follow USB read that does not come back, as Fetch reports it: the control package reads Follow USB, and
 *  words the read it got no answer to as the shell does, at its address. */
const FOLLOW_USB_READ_FAILED = "Device fetch failed: Device Center did not answer in time (848:0:0)";

// Fetch reads Follow USB (848) on its own connection, and a refusal there aborts the fetch
// like any other read on the link: the board and the badge keep what they had. Every other
// read answers 0 here, so a plan read that ran would mute CH 1 — which the same fetch does
// once the refusal is lifted, the half that makes the unchanged board mean something.
test("a fetch whose Follow USB read is refused leaves the board as it was", async ({ page }) => {
  await stubTauriDevice(page, { values: { 766: 48000, 848: 1 } });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const ch1Muted = page.locator('#graph-host g.node[data-id="ch1"] text:text-is("MUTE")');
  const badge = page.locator("#follow-usb");
  await expect(ch1Muted).toHaveCount(0);
  // A badge that already holds a reading, so "left as it was" is a state of its own rather
  // than the unknown a failed read could also land on.
  await page.click("#follow-usb");
  await expect(badge).toHaveAttribute("data-state", "on");

  await setRefusedReads(page, [848]);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect.poll(() => dialogsOf(page)).toContainEqual(FOLLOW_USB_READ_FAILED);
  // Read once the dialog is up, which is after the fetch has stopped writing the line.
  await expect(page.locator("#statusbar")).not.toContainText("Fetched");
  // Repainted from the plan: a fetch that merged and then threw before its own repaint
  // leaves the board drawn from the plan it started with.
  await page.click("#btn-view-console");
  await page.click("#btn-view-graph");
  await expect(ch1Muted).toHaveCount(0);
  await expect(badge).toHaveAttribute("data-state", "on");

  await setRefusedReads(page, []);
  await setDeviceValue(page, 848, 0, 0);
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  await expect(ch1Muted).toHaveCount(1);
  await expect(badge).toHaveAttribute("data-state", "off");
});

// A channel's processing is read through the control package, which reads a switch that is
// neither on nor off as an invalid response: the fetch takes CH 1, whose HPF the unit holds that
// way, as a channel it could not read, and the board says so with its "?". With the HPF back on a
// value the unit offers, the same fetch reads CH 1 — the half that makes the badge the read's.
test("a fetch takes a channel whose processing the package cannot read as one it did not read", async ({ page }) => {
  // "Ok" to every confirm: the second fetch asks before it replaces the plan the first one read.
  await stubTauriDevice(page, { confirm: "Ok", values: { [PARAMS.SAMPLE_RATE.id]: 48000 } });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const unread = (id: string) => page.locator(`#graph-host g.node[data-id="${id}"] text:text-is("?")`);

  await setDeviceValue(page, PARAMS.HPF_ON.id, 0, 2);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("1 node not read", { timeout: 20_000 });
  await expect(unread("ch1")).toHaveCount(1);
  await expect(unread("ch2")).toHaveCount(0);
  // The CONSOLE marks the same strip, on its scribble's corner.
  const conUnread = (name: string) =>
    page.locator(".con-strip", { has: page.getByText(name, { exact: true }) }).locator(".con-scribble .con-unread");
  await page.click("#btn-view-console");
  await expect(conUnread("CH 1")).toHaveText("?");
  await expect(conUnread("CH 2")).toHaveCount(0);
  await page.click("#btn-view-graph");

  await setDeviceValue(page, PARAMS.HPF_ON.id, 0, 1);
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  await expect(page.locator("#statusbar")).not.toContainText("not read");
  await expect(unread("ch1")).toHaveCount(0);
  await page.click("#btn-view-console");
  await expect(conUnread("CH 1")).toHaveCount(0);
});

// The sends and the bus controls are read through the control package as well: a send whose ON the
// unit holds as neither on nor off leaves its source unread, and a MIX's TO ST held that way leaves the
// MIX unread. With both back on values the unit offers, the same fetch reads them — the half that
// makes the badges the read's.
test("a fetch takes a send's source and a MIX whose values the package cannot read as nodes it did not read", async ({
  page,
}) => {
  await stubTauriDevice(page, { confirm: "Ok", values: { [PARAMS.SAMPLE_RATE.id]: 48000 } });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const unread = (id: string) => page.locator(`#graph-host g.node[data-id="${id}"] text:text-is("?")`);
  // CH 2's send into MIX 1, at its L slot (CH 2 is the mono channel at index 1), and MIX 2's TO ST at
  // its first instance.
  const ch2SendOn = { id: PARAMS.SEND_ON.id, y: 1 };
  const mix2ToSt = { id: PARAMS.TO_ST.id, y: 2 };
  // Both nodes on, so the board shows the unread badge rather than the MUTE tag that outranks it.
  await setDeviceValue(page, PARAMS.CH_ON.id, 1, 1);
  await setDeviceValue(page, PARAMS.OUT_MASTER_ON.id, 2, 1);

  await setDeviceValue(page, ch2SendOn.id, ch2SendOn.y, 2);
  await setDeviceValue(page, mix2ToSt.id, mix2ToSt.y, 2);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("2 nodes not read", { timeout: 20_000 });
  await expect(unread("ch2")).toHaveCount(1);
  await expect(unread("bus.mix2")).toHaveCount(1);
  await expect(unread("ch1")).toHaveCount(0);
  await expect(unread("bus.mix1")).toHaveCount(0);

  await setDeviceValue(page, ch2SendOn.id, ch2SendOn.y, 1);
  await setDeviceValue(page, mix2ToSt.id, mix2ToSt.y, 1);
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  await expect(page.locator("#statusbar")).not.toContainText("not read");
  await expect(unread("ch2")).toHaveCount(0);
  await expect(unread("bus.mix2")).toHaveCount(0);
});

// The Insert FX and the FX returns are read through the control package too, as strictly: an input's
// selector holding an effect only the outputs offer, and an FX return's Room Size off its range, leave that
// channel and that return unread. The same fetch with both put right reads them, which is what makes the badges
// the refusal's doing.
test("a fetch takes a channel whose Insert FX and an FX return whose array the package cannot read as nodes it did not read", async ({
  page,
}) => {
  await stubTauriDevice(page, { confirm: "Ok", values: { [PARAMS.SAMPLE_RATE.id]: 48000 } });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const unread = (id: string) => page.locator(`#graph-host g.node[data-id="${id}"] text:text-is("?")`);
  // Both nodes on, so the board shows the unread badge rather than the MUTE tag that outranks it.
  await setDeviceValue(page, PARAMS.CH_ON.id, 1, 1);
  await setDeviceValue(page, PARAMS.FX_CHANNEL_ON.id, 0, 1);
  // CH 2's selector (CH 2 is the mono channel at index 1) at the Multi-band compressor, and FX 1's Room Size
  // (array slot 12) past its last value.
  await setDeviceValue(page, PARAMS.INSERT_FX.id, 1, 1792);
  await setDeviceValue(page, FX_EFFECT_ARRAY_PARAM[0], 12, 99);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("2 nodes not read", { timeout: 20_000 });
  await expect(unread("ch2")).toHaveCount(1);
  await expect(unread("bus.fx1")).toHaveCount(1);
  await expect(unread("ch1")).toHaveCount(0);
  await expect(unread("bus.fx2")).toHaveCount(0);

  await setDeviceValue(page, PARAMS.INSERT_FX.id, 1, 4294967295);
  await setDeviceValue(page, FX_EFFECT_ARRAY_PARAM[0], 12, 29);
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  await expect(page.locator("#statusbar")).not.toContainText("not read");
  await expect(unread("ch2")).toHaveCount(0);
  await expect(unread("bus.fx1")).toHaveCount(0);
});

// The outputs are read through the control package as well: a MIX whose EQ ON the unit holds as neither
// on nor off, and STREAMING with a delay time of 0, below the shortest the unit offers, are nodes the read
// could not take. With both back on values the unit offers, the same fetch reads them — the half that makes
// the badges the refusal's doing.
test("a fetch takes a MIX whose EQ and STREAMING whose delay the package cannot read as nodes it did not read", async ({
  page,
}) => {
  await stubTauriDevice(page, { confirm: "Ok", values: { [PARAMS.SAMPLE_RATE.id]: 48000 } });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const unread = (id: string) => page.locator(`#graph-host g.node[data-id="${id}"] text:text-is("?")`);
  // MIX 1 on, so the board shows the unread badge rather than the MUTE tag that outranks it.
  await setDeviceValue(page, PARAMS.OUT_MASTER_ON.id, 0, 1);
  // MIX 1's EQ ON at its first instance, and the STREAMING delay time.
  await setDeviceValue(page, PARAMS.OUT_EQ_ON.id, 0, 2);
  await setDeviceValue(page, PARAMS.STREAM_DELAY_TIME.id, 0, 0);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("2 nodes not read", { timeout: 20_000 });
  await expect(unread("bus.mix1")).toHaveCount(1);
  await expect(unread("bus.stream")).toHaveCount(1);
  await expect(unread("bus.mix2")).toHaveCount(0);

  await setDeviceValue(page, PARAMS.OUT_EQ_ON.id, 0, 1);
  await setDeviceValue(page, PARAMS.STREAM_DELAY_TIME.id, 0, 100);
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  await expect(page.locator("#statusbar")).not.toContainText("not read");
  await expect(unread("bus.mix1")).toHaveCount(0);
  await expect(unread("bus.stream")).toHaveCount(0);
});

// The oscillator is read through the control package as well: one whose burst interval the unit holds past
// the 30 s it offers is a node the read could not take. With the interval back on a value the unit offers, the
// same fetch reads it — the half that makes the badge the refusal's doing.
test("a fetch takes an oscillator whose burst interval the package cannot read as a node it did not read", async ({
  page,
}) => {
  await stubTauriDevice(page, { confirm: "Ok", values: { [PARAMS.SAMPLE_RATE.id]: 48000 } });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const unread = (id: string) => page.locator(`#graph-host g.node[data-id="${id}"] text:text-is("?")`);
  // The plan's oscillator on, so the board shows the unread badge rather than the OFF tag that outranks it:
  // a read that could not take the oscillator leaves the plan's own values, its ON among them.
  await page.locator('#graph-host g.node[data-id="bus.osc"]').click();
  await page
    .locator("#inspector .param")
    .filter({ has: page.locator(".toggle") })
    .filter({ hasText: "Oscillator" })
    .getByRole("button", { name: "ON", exact: true })
    .click();
  await setDeviceValue(page, PARAMS.OSC_ON.id, 0, 1);
  await setDeviceValue(page, PARAMS.OSC_BURST_INTERVAL.id, 0, 31);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("1 node not read", { timeout: 20_000 });
  await expect(unread("bus.osc")).toHaveCount(1);

  await setDeviceValue(page, PARAMS.OSC_BURST_INTERVAL.id, 0, 3);
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  await expect(page.locator("#statusbar")).not.toContainText("not read");
  await expect(unread("bus.osc")).toHaveCount(0);
});

// A switch to the unit's model replaces the plan only once the read into the new plan has
// landed, so a fetch whose Follow USB read is refused after the switch was taken leaves the
// plan and its model as they were. The same fetch with the refusal lifted does switch, which
// is what makes the unchanged board the refusal's doing rather than a switch never taken.
test("a fetch that switched models and then failed leaves the plan and its model as they were", async ({ page }) => {
  await stubTauriDevice(page, { model: "URX22", confirm: "Ok", values: { 766: 48000, 848: 0 } });
  // The unit is a URX22 and the plan on screen a URX44V (see DeviceStubOptions.model).
  await page.addInitScript(() => localStorage.setItem("urx-model", "URX44V"));
  await page.goto("/");
  const picker = page.locator("#model-picker");
  // CH 3 is a mono channel on a URX44V and half of the CH 3/4 pair on a URX22.
  const ch3 = page.locator('#graph-host g.node[data-id="ch3"]');
  await expect(picker).toHaveValue("URX44V");
  await expect(ch3).toHaveCount(1);
  const switchAsk = "The connected device is URX22, but URX44V is selected.";

  await setRefusedReads(page, [848]);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect.poll(() => dialogsOf(page)).toContainEqual(FOLLOW_USB_READ_FAILED);
  expect(await dialogsOf(page)).toContainEqual(expect.stringContaining(switchAsk));
  await expect(picker).toHaveValue("URX44V");
  await expect(ch3).toHaveCount(1);

  await setRefusedReads(page, []);
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  await expect(picker).toHaveValue("URX22");
  await expect(ch3).toHaveCount(0);
});

// A fetch that switches models starts the new model's plan from that model's shelf, as every
// fresh plan does: CH 1 shelved on the URX22 the last time it was on screen stays shelved.
test("a fetch that switches models keeps the nodes shelved on the model it switches to", async ({ page }) => {
  await stubTauriDevice(page, { model: "URX22", confirm: "Ok", values: { 766: 48000, 848: 0 } });
  // The unit is a URX22 and the plan on screen a URX44V (see DeviceStubOptions.model).
  await page.addInitScript(() => {
    localStorage.setItem("urx-model", "URX44V");
    localStorage.setItem("urx-hidden", JSON.stringify({ URX22: ["ch1"] }));
  });
  await page.goto("/");
  const picker = page.locator("#model-picker");
  await expect(picker).toHaveValue("URX44V");
  await expect(page.locator('#graph-host g.node[data-id="ch1"]')).toHaveCount(1); // URX44V's own CH 1

  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  await expect(picker).toHaveValue("URX22");
  await expect(page.locator('#graph-host g.node[data-id="ch1"]')).toHaveCount(0);
  await expect(page.locator(".hidden-shelf .chip", { hasText: "CH 1" })).toHaveCount(1);
});

// While a fetch that carries a model switch is reading, the plan on screen is the one the
// switch discards, so an edit to it is refused rather than kept and then lost: the control
// keeps the value the plan holds and the status line says why. The fetch is held at its Follow
// USB read and then refused there, so the plan that was edited stays on screen afterwards —
// and the same press then lands, which is what makes the unchanged control the refusal's doing.
test("an edit made while a fetch that switched models reads is refused", async ({ page }) => {
  await stubTauriDevice(page, { model: "URX22", confirm: "Ok", values: { 766: 48000, 848: 0 } });
  // The unit is a URX22 and the plan on screen a URX44V (see DeviceStubOptions.model).
  await page.addInitScript(() => localStorage.setItem("urx-model", "URX44V"));
  await page.goto("/");
  const picker = page.locator("#model-picker");
  await expect(picker).toHaveValue("URX44V");
  await page.click("#btn-view-console");
  const mute = page
    .locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) })
    .getByRole("button", { name: "MUTE" });
  await expect(mute).toHaveAttribute("aria-pressed", "false");

  await setHeldReads(page, [848]);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect.poll(() => heldReadsOf(page)).toBe(1);
  await mute.click();
  await expect(page.locator("#statusbar")).toContainText(
    "This plan is being replaced by one for the device's model — try that again when the read finishes",
  );
  await expect(mute).toHaveAttribute("aria-pressed", "false");

  await setRefusedReads(page, [848]);
  await setHeldReads(page, []);
  await expect.poll(() => dialogsOf(page)).toContainEqual(FOLLOW_USB_READ_FAILED);
  await expect(picker).toHaveValue("URX44V");
  await expect(mute).toHaveAttribute("aria-pressed", "false");

  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "true");
});

// The board writes a node's place as the pointer moves and reports the move once the drag
// ends. A drag pressed while a fetch or a live start that switched models reads is refused,
// and a press still held when the switch applies ends there, so the moves after it write
// nothing into the plan that replaced the one it was pressed on and leave nothing to undo.
// CH 3 is a mono channel on a URX44V and half of the CH 3/4 pair on a URX22, so a place
// carried across is one for a node the switched plan does not have. Released before the
// switch is the control: the refusal alone keeps the plan the switch discards as it was.
for (const flow of ["fetch", "live start"] as const) {
  for (const released of ["before", "after"] as const) {
    test(`a drag held while a switched ${flow} reads, released ${released} the switch, leaves the switched plan alone`, async ({
      page,
    }) => {
      await stubTauriDevice(page, {
        model: "URX22",
        confirm: "Ok",
        values: { 766: 48000, 848: 0 },
        commands: { ...LIVE_COMMANDS, pick_save_path: "/tmp/urx-e2e-plan.urxr", write_text_file: null },
      });
      // The unit is a URX22 and the plan on screen a URX44V (see DeviceStubOptions.model).
      await page.addInitScript(() => localStorage.setItem("urx-model", "URX44V"));
      await page.goto("/");
      const picker = page.locator("#model-picker");
      await expect(picker).toHaveValue("URX44V");
      const ch3 = page.locator('#graph-host g.node[data-id="ch3"]');
      const place = await ch3.getAttribute("transform");

      await setHeldReads(page, [848]);
      await page.click("#btn-device"); // the device actions live in a menu
      await page.click(flow === "fetch" ? "#btn-fetch" : "#btn-live");
      await expect.poll(() => heldReadsOf(page)).toBe(1);
      const box = (await faceplate(page, "ch3").boundingBox())!;
      const x = box.x + box.width / 2;
      const y = box.y + 10;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 35, y + 20, { steps: 3 });
      // Refused before the node moves, not put back once it has.
      await expect(page.locator("#statusbar")).toContainText(
        "This plan is being replaced by one for the device's model — try that again when the read finishes",
      );
      await expect(ch3).toHaveAttribute("transform", place!);
      if (released === "before") await page.mouse.up();
      await setHeldReads(page, []);
      await expect(picker).toHaveValue("URX22");
      if (flow === "live start") await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
      else await expect(page.locator("#btn-fetch")).toHaveText("Fetch from device");
      await page.mouse.move(x + 55, y + 30, { steps: 3 });
      await page.mouse.up();

      await page.evaluate(() => (document.getElementById("btn-save") as HTMLButtonElement).click());
      await expect.poll(async () => (await savedFilesOf(page)).length).toBe(1);
      const saved = JSON.parse((await savedFilesOf(page))[0]!) as { modelId: string; positions: object };
      expect(saved.modelId).toBe("URX22");
      expect(saved.positions).not.toHaveProperty("ch3");
      await page.keyboard.press("ControlOrMeta+z");
      await expect(page.locator("#statusbar")).toContainText("Nothing to undo");
    });
  }
}

// A tuning screen holds its rebuild while a pointer is down on it and binds to its node again
// when the plan changes. A slider held on CH 1's GATE screen while a switched fetch reads is
// gone with the plan when the switch applies, and the press writes nothing until it ends:
// moving the pointer afterwards leaves the switched plan with nothing to undo.
test("a tuning-screen slider held while a switched fetch reads leaves the switched plan alone", async ({ page }) => {
  await stubTauriDevice(page, { model: "URX22", confirm: "Ok", values: { 766: 48000, 848: 0 } });
  // The unit is a URX22 and the plan on screen a URX44V (see DeviceStubOptions.model).
  await page.addInitScript(() => localStorage.setItem("urx-model", "URX44V"));
  await page.goto("/");
  const picker = page.locator("#model-picker");
  await expect(picker).toHaveValue("URX44V");
  await page.click("#btn-view-console");

  await setHeldReads(page, [848]);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect.poll(() => heldReadsOf(page)).toBe(1);
  await page.locator(".con-strip").first().locator(".con-chip-open").first().click(); // GATE
  const slider = page.locator('#dyn-screen-box input[data-dyn="threshold"]');
  const box = (await slider.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await setHeldReads(page, []);
  await expect(picker).toHaveValue("URX22");
  await expect(page.locator("#btn-fetch")).toHaveText("Fetch from device");
  await page.mouse.move(x - box.width / 3, y, { steps: 5 });
  await page.mouse.up();

  await page.keyboard.press("Escape");
  await expect(page.locator("#dyn-screen-modal")).toBeHidden();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator("#statusbar")).toContainText("Nothing to undo");
});

// A tuning screen opened while a fetch reads is drawn from the plan the read is about to
// replace, so once the read lands the screen shows what it brought in. CH 1's COMP threshold
// (param 35, centi-dB) is the one value the unit answers apart from its clock here.
test("a tuning screen open across a fetch draws the values the read brought in", async ({ page }) => {
  await stubTauriDevice(page, { values: { 766: 48000, 848: 0 } });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");

  await setDeviceValue(page, 35, 0, -1000);
  await setHeldReads(page, [848]);
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");
  await expect.poll(() => heldReadsOf(page)).toBe(1);
  await page.locator('#graph-host g.node[data-id="ch1"]').click();
  const comp = page.locator("#inspector .insp-section", { has: page.locator("summary", { hasText: /^COMP$/ }) });
  if (!(await comp.evaluate((el) => (el as HTMLDetailsElement).open))) await comp.locator("summary").click();
  await comp.locator("#btn-comp-screen").click();
  const threshold = page.locator('#dyn-screen-box input[data-dyn="threshold"]');
  await expect(threshold).toBeVisible();
  await expect(threshold).not.toHaveValue("-10");

  await setHeldReads(page, []);
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  await expect(page.locator("#dyn-screen-modal")).toBeVisible();
  await expect(threshold).toHaveValue("-10");
});

// The keyboard's counterpart. A key held down goes on repeating into whatever holds the focus,
// and the CONSOLE hands the focus on across a rebuild of its strips. A key held on CH 1's fader
// while a switched fetch or live start reads is refused, and once the switch applies its repeats
// reach no control of the switched plan, which is left with nothing to undo. A fresh press on the
// switched plan's own fader is the positive control: it moves the fader, as an edit an undo takes
// back.
for (const flow of ["fetch", "live start"] as const) {
  test(`a key held on a fader while a switched ${flow} reads leaves the switched plan alone`, async ({ page }) => {
    await stubTauriDevice(page, {
      model: "URX22",
      confirm: "Ok",
      values: { 766: 48000, 848: 0 },
      commands: LIVE_COMMANDS,
    });
    // The unit is a URX22 and the plan on screen a URX44V (see DeviceStubOptions.model).
    await page.addInitScript(() => localStorage.setItem("urx-model", "URX44V"));
    await page.goto("/");
    const picker = page.locator("#model-picker");
    await expect(picker).toHaveValue("URX44V");
    await page.click("#btn-view-console");
    const strip = page.locator("#console-host .con-strip").first();
    const fader = strip.locator(".con-fader");
    const level = strip.locator(".con-readout .rv").first();

    await setHeldReads(page, [848]);
    await page.click("#btn-device"); // the device actions live in a menu
    await page.click(flow === "fetch" ? "#btn-fetch" : "#btn-live");
    await expect.poll(() => heldReadsOf(page)).toBe(1);
    await fader.focus();
    await page.keyboard.down("ArrowUp");
    await expect(page.locator("#statusbar")).toContainText(
      "This plan is being replaced by one for the device's model — try that again when the read finishes",
    );
    await setHeldReads(page, []);
    await expect(picker).toHaveValue("URX22");
    if (flow === "live start") await expect(page.locator("#btn-live")).toHaveAttribute("aria-checked", "true");
    else await expect(page.locator("#btn-fetch")).toHaveText("Fetch from device");
    const shown = await level.textContent();
    await page.keyboard.down("ArrowUp"); // a repeat: the key has not been released
    await page.keyboard.down("ArrowUp");
    await page.keyboard.up("ArrowUp");

    await expect(level).toHaveText(shown!);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.locator("#statusbar")).toContainText("Nothing to undo");
    await fader.focus();
    await page.keyboard.press("ArrowUp");
    await expect(level).not.toHaveText(shown!);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(level).toHaveText(shown!);
  });
}

test("a unit whose firmware version could not be read is not touched", async ({ page }) => {
  await stubDevice(page, { firmware: null });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");

  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");

  await expect
    .poll(() => dialogsOf(page))
    .toContainEqual(expect.stringContaining("firmware version could not be read"));
  expect(await setsOf(page)).toBe(0);
});

test("a device that reports no firmware version is still usable", async ({ page }) => {
  // Empty is not the same as unread: the unit answered, it just has no System
  // entry, which disables the mismatch warning by design rather than blocking.
  await stubDevice(page, { firmware: "" });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");

  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-fetch");

  // The fetch has to REACH its end before the absence below means anything. A polled
  // negative is satisfied by its first sample, which is taken as soon as the click
  // returns and hundreds of milliseconds before the gate it is judging has run — so
  // without this line the case reported green whatever the gate did.
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20_000 });
  expect(await dialogsOf(page)).not.toContainEqual(expect.stringContaining("firmware version"));
});

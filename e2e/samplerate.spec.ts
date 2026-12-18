import { test, expect, textContrast } from "./fixtures";
import type { Page } from "./fixtures";
import { dialogsOf, setRefusedReads, stubTauriDevice, writesOf } from "./tauri-stub";
import { chooseOption } from "./choose-option";
import { en } from "../src/i18n/en";

// The sample rate is the one plan value the device can accept and then undo by
// itself: with SETUP > Follow USB on it slaves its clock to the USB host, so a rate
// write re-clocks and is dragged back to the host's rate a moment later. The write
// path reads that state first and asks before touching anything.

// Param ids, spelled out here so the test pins the addresses the app must use.
const SAMPLE_RATE = 766;
const FOLLOW_USB = 848;
const CONSOLE_LOCK = 895;
// The microSD Track Count, in stereo PAIRS: 8 is the full 16 tracks.
const SD_REC_TRACK_COUNT = 839;

interface StubOptions {
  /** What the device reports as its running rate (the plan defaults to 48 kHz). */
  deviceRate?: number;
  /** Device-side Follow USB state. */
  followUsb?: boolean;
  /** Reject the Follow USB read, so the clock state cannot be established — with every
   *  other read the stub has no value for, so a case keeping one answerable seeds it. */
  failClockRead?: boolean;
  /** The recorder's Track Count in stereo pairs. Unset answers the factory count, 16 tracks
   *  (`RECORDER_FACTORY_RAW`); 0 is none of the unit's counts, which the read refuses. */
  trackPairs?: number;
}

// Only the two clock addresses are spec-specific; the rest of the link is the
// shared stub. A failing clock read is expressed by simply not answering 848 and
// letting the stub's failReads reject it. Console Lock is answered (unlocked) whatever
// fails: a write reads it right after connecting, ahead of the clock.
function stubDevice(page: Page, opts: StubOptions = {}): Promise<void> {
  const values: Record<number, number> = { [SAMPLE_RATE]: opts.deviceRate ?? 48000, [CONSOLE_LOCK]: 0 };
  if (!opts.failClockRead) values[FOLLOW_USB] = opts.followUsb ? 1 : 0;
  if (opts.trackPairs !== undefined) values[SD_REC_TRACK_COUNT] = opts.trackPairs;
  return stubTauriDevice(page, { values, failReads: opts.failClockRead });
}

async function startWrite(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await page.click("#btn-device"); // the device actions live in a menu
  await page.click("#btn-write");
}

test("a rate the device is following prompts for a choice instead of writing", async ({ page }) => {
  await stubDevice(page, { deviceRate: 96000, followUsb: true });
  await startWrite(page);

  const modal = page.locator("#rate-choice");
  await expect(modal).toBeVisible();
  await expect(page.locator("#rate-choice-intro")).toContainText("96 kHz");
  await expect(page.locator("#rate-choice-intro")).toContainText("48 kHz");
  // Focus opens on Cancel, so the disagreement is what a screen reader is told — and only it, since
  // no note applies here and a note that does not apply is emptied as well as hidden.
  await expect(modal).toHaveAccessibleDescription((await page.locator("#rate-choice-intro").textContent())!);

  await page.click("#rate-choice-cancel");
  await expect(modal).toBeHidden();
  await expect(page.locator("#statusbar")).toContainText("Canceled");
  // Canceling is the one answer that must leave the device exactly as it was.
  expect(await writesOf(page)).toEqual([]);
  // No write confirm either: the rate is settled before the diff is even taken.
  expect(await dialogsOf(page)).not.toContainEqual(expect.stringContaining("Write "));
});

test("adopting the device's rate moves the plan onto it", async ({ page }) => {
  await stubDevice(page, { deviceRate: 96000, followUsb: true });
  await startWrite(page);

  await page.click("#rate-choice-adopt");
  await expect(page.locator("#rate-choice")).toBeHidden();
  // The plan now names the rate the device is running, so the rate write is a no-op.
  await expect(page.locator("#rate-picker")).toHaveValue("96000");
  expect(await writesOf(page)).not.toContainEqual([FOLLOW_USB, expect.anything()]);
});

test("releasing Follow USB writes 848 off and leaves the plan's rate alone", async ({ page }) => {
  await stubDevice(page, { deviceRate: 96000, followUsb: true });
  await startWrite(page);

  await page.click("#rate-choice-release");
  await expect(page.locator("#rate-choice")).toBeHidden();
  await expect(page.locator("#rate-picker")).toHaveValue("48000");
  expect(await writesOf(page)).toContainEqual([FOLLOW_USB, 0]);
  // The badge follows the write, so the toolbar stops claiming the device is slaved.
  await expect(page.locator("#follow-usb")).toHaveAttribute("aria-pressed", "false");
});

test("a matching rate goes straight to the write confirm", async ({ page }) => {
  await stubDevice(page, { deviceRate: 48000, followUsb: true });
  await startWrite(page);

  // Nothing to settle, so no modal — Follow USB only matters when the rates differ.
  await expect(page.locator("#rate-choice")).toBeHidden();
  await expect.poll(() => dialogsOf(page)).toEqual(expect.arrayContaining([expect.stringContaining("Write ")]));
});

test("an unreadable clock state cancels the write before anything is sent", async ({ page }) => {
  // The Track Count answers, so the clock read is the one refusal in reach: a flow that got
  // past it would reach the reclock confirm or the choice rather than another refusal.
  await stubDevice(page, { deviceRate: 96000, failClockRead: true, trackPairs: 8 });
  await startWrite(page);

  await expect(page.locator("#rate-choice")).toBeHidden();
  // The clock refusal's own wording: "Nothing was written" ends two other refusals as well.
  await expect
    .poll(() => dialogsOf(page))
    .toEqual(expect.arrayContaining([expect.stringContaining("sample rate and Follow USB state could not be read")]));
  expect(await writesOf(page)).toEqual([]);
});

test("the Follow USB badge reads as unknown until a device has been read", async ({ page }) => {
  await stubDevice(page, { deviceRate: 48000, followUsb: true });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");

  const badge = page.locator("#follow-usb");
  // Unknown is its own state, shown rather than hidden: the badge warns that the
  // rate picker may not stick, which is worth least after the operator has already
  // committed to a device action. It must never read as "off" (aria-pressed false),
  // which is the state in which the picker IS trusted.
  await expect(badge).toBeVisible();
  await expect(badge).toHaveAttribute("data-state", "unknown");
  await expect(badge).toHaveAttribute("aria-pressed", "mixed");

  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect(badge).toHaveAttribute("data-state", "on");
  await expect(badge).toHaveAttribute("aria-pressed", "true");
});

// Unknown is an operable state — a click reads the device — so its label is held to the
// same ink as any control's. The dashed border is what tells it from off.
for (const theme of ["dark", "light"] as const) {
  test(`the unknown badge's label clears AA in the ${theme} theme`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("urx-theme", t), theme);
    await stubDevice(page, { deviceRate: 48000, followUsb: true });
    await page.goto("/");
    const badge = page.locator("#follow-usb");
    await expect(badge).toHaveAttribute("data-state", "unknown");
    await expect(badge).toHaveCSS("border-top-style", "dashed");
    expect(await textContrast(page, badge)).toBeGreaterThanOrEqual(4.5);
  });
}

// On is the state that warns, printed in the tally's red on its own tint.
test("the badge's label clears AA when on, in the light theme", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("urx-theme", "light"));
  await stubDevice(page, { deviceRate: 48000, followUsb: true });
  await page.goto("/");
  const badge = page.locator("#follow-usb");
  await badge.click();
  await expect(badge).toHaveAttribute("data-state", "on");
  expect(await textContrast(page, badge)).toBeGreaterThanOrEqual(4.5);
});

// A first press reads the unit, so a read that fails is reported as a read: nothing was
// written, and the badge stays unknown.
test("a first press whose read fails says the read failed and leaves the badge unknown", async ({ page }) => {
  await stubDevice(page, { deviceRate: 48000, failClockRead: true });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");

  const badge = page.locator("#follow-usb");
  await badge.click();
  await expect
    .poll(() => dialogsOf(page))
    .toContainEqual(expect.stringContaining("Could not read the device's Follow USB setting"));
  expect(await dialogsOf(page)).not.toContainEqual(expect.stringMatching(/write/i));
  await expect(badge).toHaveAttribute("data-state", "unknown");
  expect(await writesOf(page)).toEqual([]);
});

// The badge answers for the unit it was read from. A file that opens a plan of another model
// switches the model, and the badge goes back to unknown, so the next press reads.
test("the badge goes back to unknown when an opened plan switches the model", async ({ page }) => {
  const urx22 = JSON.stringify({ format: "urx-router-plan", version: 2, modelId: "URX22", connections: [] });
  await stubTauriDevice(page, {
    values: { [SAMPLE_RATE]: 48000, [FOLLOW_USB]: 1 },
    commands: { read_text_file: urx22 },
  });
  await page.addInitScript(
    (entries) => localStorage.setItem("urx-recent", JSON.stringify(entries)),
    [{ path: "/tmp/urx22.json", name: "urx22.json", modelId: "URX22" }],
  );
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  const badge = page.locator("#follow-usb");
  await badge.click();
  await expect(badge).toHaveAttribute("data-state", "on");

  await page.locator(".recent-row").click();
  await expect(page.locator("#model-picker")).toHaveValue("URX22");
  await expect(badge).toHaveAttribute("data-state", "unknown");
});

test("clicking the badge while unknown reads the device instead of toggling it", async ({ page }) => {
  await stubDevice(page, { deviceRate: 48000, followUsb: true });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");

  await page.locator("#follow-usb").click();
  await expect(page.locator("#follow-usb")).toHaveAttribute("data-state", "on");
  // Toggling from unknown would have to guess a direction; nothing was written.
  expect(await writesOf(page)).toEqual([]);
});

// The unit lowers its own Track Count to fit a rate it cannot carry, and nothing the app
// can write raises it again. The two arms of this dialog do not share that cost: releasing
// writes the PLAN's rate and can pay it, adopting takes the rate the device is already
// running and pays nothing. So the warning is the release arm's own line, worded to name
// that arm, rather than in the note, which speaks for the whole dialog. Both lines sit above
// the three buttons, so the wording is all that ties the warning to its arm.
test("the release arm names what the plan's rate costs the recorder, and the shared note does not", async ({
  page,
}) => {
  await stubDevice(page, { deviceRate: 48000, followUsb: true, trackPairs: 8 });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await chooseOption(page.locator("#rate-picker"), { value: "96000" });
  await page.click("#btn-device");
  await page.click("#btn-write");

  await expect(page.locator("#rate-choice")).toBeVisible();
  // The premise: the plan really is on the high rate, so the release arm really would
  // cost the recorder. Without this the case can pass on a dialog about nothing.
  await expect(page.locator("#rate-choice-intro")).toContainText("96 kHz");
  const releaseNote = page.locator("#rate-choice-release-note");
  await expect(releaseNote).toBeVisible();
  await expect(releaseNote).toContainText("16");
  await expect(releaseNote).toContainText("8");
  await expect(releaseNote).toContainText("Turning Follow USB off");
  // Where it must NOT be: the note belongs to every arm, adopting included.
  await expect(page.locator("#rate-choice-note")).not.toContainText("Track Count");

  await page.click("#rate-choice-cancel");
  expect(await writesOf(page)).toEqual([]);
});

// The recorder's count is read from the unit before the choice is offered, and a read that
// fails cancels the write there, as every read on the link does: no choice, nothing sent.
// The same write with the read answering reaches the choice and names the cost, which is
// what makes the missing choice the refusal's doing.
test("an unreadable Track Count cancels the write before the choice is offered", async ({ page }) => {
  await stubDevice(page, { deviceRate: 48000, followUsb: true, trackPairs: 8 });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await chooseOption(page.locator("#rate-picker"), { value: "96000" });

  await setRefusedReads(page, [SD_REC_TRACK_COUNT]);
  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect
    .poll(() => dialogsOf(page))
    .toContainEqual(
      expect.stringContaining(en.error.trackCountUnread(en.error.shell.brokerTimeout(`${SD_REC_TRACK_COUNT}:0:0`))),
    );
  await expect(page.locator("#rate-choice")).toBeHidden();
  expect(await writesOf(page)).toEqual([]);

  await setRefusedReads(page, []);
  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect(page.locator("#rate-choice")).toBeVisible();
  await expect(page.locator("#rate-choice-release-note")).toContainText("16");
  await page.click("#rate-choice-cancel");
  expect(await writesOf(page)).toEqual([]);
});

// A count that is none of the unit's — the unit holds one after the write the control link refuses
// the range of — is a read the control package refuses, and the write stops on it as on a read
// that failed: no choice, nothing sent.
test("a Track Count outside the unit's counts cancels the write before the choice is offered", async ({ page }) => {
  await stubDevice(page, { deviceRate: 48000, followUsb: true, trackPairs: 0 });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await chooseOption(page.locator("#rate-picker"), { value: "96000" });

  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect
    .poll(() => dialogsOf(page))
    .toContainEqual(
      expect.stringContaining(en.error.trackCountUnread(en.error.shell.brokerBadResponse(`${SD_REC_TRACK_COUNT}:0:0`))),
    );
  await expect(page.locator("#rate-choice")).toBeHidden();
  expect(await writesOf(page)).toEqual([]);
});

// The other half, and the one that keeps the warning worth reading: a count the new rate
// can already carry loses nothing, so the arm carries no note at all.
test("the release arm is silent when the recorder's count already fits the plan's rate", async ({ page }) => {
  await stubDevice(page, { deviceRate: 48000, followUsb: true, trackPairs: 4 }); // 8 tracks
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  await chooseOption(page.locator("#rate-picker"), { value: "96000" });
  await page.click("#btn-device");
  await page.click("#btn-write");

  await expect(page.locator("#rate-choice")).toBeVisible();
  // Attached AND hidden. `toBeHidden` alone passes on an element that is not there at all,
  // so it would go on passing if the note were deleted outright.
  await expect(page.locator("#rate-choice-release-note")).toBeAttached();
  await expect(page.locator("#rate-choice-release-note")).toBeHidden();
  await page.click("#rate-choice-cancel");
});

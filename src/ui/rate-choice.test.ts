// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import { t } from "../i18n";
import { APP_BODY, describedText } from "../main.test-util";
import { askRateChoice, type RateChoice } from "./rate-choice";

function installDom(): void {
  document.body.innerHTML = `
    <div id="rate-choice" hidden>
      <h1 id="rate-choice-title"></h1>
      <p id="rate-choice-intro"></p>
      <p id="rate-choice-note"></p>
      <p id="rate-choice-adopt-note"></p>
      <p id="rate-choice-release-note"></p>
      <button id="rate-choice-adopt"></button>
      <button id="rate-choice-release"></button>
      <button id="rate-choice-cancel"></button>
    </div>`;
}

beforeEach(installDom);

describe("askRateChoice", () => {
  it.each([
    ["adopt", "rate-choice-adopt"],
    ["release", "rate-choice-release"],
    ["cancel", "rate-choice-cancel"],
  ] as const)("resolves %s and removes all one-shot listeners", async (choice: RateChoice, buttonId: string) => {
    const result = askRateChoice("48 kHz", "96 kHz", "High-rate settings remain in the plan.");
    const cancel = document.getElementById("rate-choice-cancel") as HTMLButtonElement;
    expect(document.activeElement).toBe(cancel);
    expect((document.getElementById("rate-choice") as HTMLElement).hidden).toBe(false);
    expect(document.getElementById("rate-choice-note")?.textContent).toContain("High-rate");

    (document.getElementById(buttonId) as HTMLButtonElement).click();
    await expect(result).resolves.toBe(choice);
    expect((document.getElementById("rate-choice") as HTMLElement).hidden).toBe(true);
  });

  // The release arm's own note. It is not the shared one: what it says is true of writing
  // the PLAN's rate and false of adopting the device's, and the shared note speaks for
  // both arms.
  it("puts the release-arm note on its own element, and hides it when there is none", async () => {
    const withNote = askRateChoice("96 kHz", "48 kHz", null, "the recorder drops to 8");
    const el = document.getElementById("rate-choice-release-note") as HTMLElement;
    expect(el.textContent).toBe("the recorder drops to 8");
    expect(el.hidden).toBe(false);
    // And it is NOT folded into the shared note, which every arm reads.
    expect(document.getElementById("rate-choice-note")?.textContent).toBe("");
    document.getElementById("rate-choice-cancel")!.click();
    await withNote;

    const without = askRateChoice("96 kHz", "48 kHz", null);
    expect(el.hidden).toBe(true);
    document.getElementById("rate-choice-cancel")!.click();
    await without;
  });

  // The adopt arm's own note, for the same reason: the inserts adopting the device's rate takes
  // off the plan are a cost of that arm alone.
  it("puts the adopt-arm note on its own element, and hides it when there is none", async () => {
    const withNote = askRateChoice("48 kHz", "192 kHz", null, "", "Pitch Fix comes off");
    const el = document.getElementById("rate-choice-adopt-note") as HTMLElement;
    expect(el.textContent).toBe("Pitch Fix comes off");
    expect(el.hidden).toBe(false);
    expect(document.getElementById("rate-choice-note")?.textContent).toBe("");
    expect(document.getElementById("rate-choice-release-note")?.hidden).toBe(true);
    document.getElementById("rate-choice-cancel")!.click();
    await withNote;

    const without = askRateChoice("48 kHz", "192 kHz", null);
    expect(el.hidden).toBe(true);
    document.getElementById("rate-choice-cancel")!.click();
    await without;
  });

  it("hides an absent high-rate warning and formats both rates", () => {
    void askRateChoice("44.1 kHz", "48 kHz", null);
    const note = document.getElementById("rate-choice-note") as HTMLElement;
    expect(note.hidden).toBe(true);
    expect(note.textContent).toBe("");
    expect(document.getElementById("rate-choice-intro")?.textContent).toBe(t().rateChoice.intro("44.1 kHz", "48 kHz"));
    expect(document.getElementById("rate-choice-adopt")?.textContent).toBe(t().rateChoice.adopt("48 kHz"));
    expect(document.getElementById("rate-choice-release")?.textContent).toBe(t().rateChoice.release("44.1 kHz"));
  });
});

// A screen reader announces a dialog by its name and its description, and focus opens on a
// button, which says nothing of what the dialog is asking. The description is what carries that,
// so the real markup has to point it at the text the operator is deciding on.
// The notes are named even when absent; a named element is read while hidden, so an absent note
// must also be empty, which the first case holds.
describe("the rate choice as a screen reader meets it", () => {
  const dialog = (): HTMLElement => document.getElementById("rate-choice")!;
  const cancel = (): void => (document.getElementById("rate-choice-cancel") as HTMLButtonElement).click();

  it("is described by the disagreement alone when no note applies", async () => {
    document.body.innerHTML = APP_BODY;
    const result = askRateChoice("48 kHz", "96 kHz", null);
    expect(describedText(dialog())).toBe(t().rateChoice.intro("48 kHz", "96 kHz"));
    cancel();
    await result;
  });

  it("is described by the disagreement and every note that applies, in reading order", async () => {
    document.body.innerHTML = APP_BODY;
    const result = askRateChoice("48 kHz", "192 kHz", "high-rate note", "release note", "adopt note");
    expect(describedText(dialog())).toBe(
      [t().rateChoice.intro("48 kHz", "192 kHz"), "high-rate note", "adopt note", "release note"].join(" "),
    );
    cancel();
    await result;
  });
});

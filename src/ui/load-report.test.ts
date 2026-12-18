// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ copyText: vi.fn<(text: string) => Promise<boolean>>() }));
// Only the clipboard is stubbed. The rest of ./dom stays real so that adding an
// import to load-report.ts fails here as a missing behaviour, not as a missing
// mock export — and so the modal's inert claim runs the code it ships with.
vi.mock("./dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dom")>()),
  copyText: mocks.copyText,
}));

import { t } from "../i18n";
import { APP_BODY, describedText } from "../main.test-util";
import { closeLoadReport, showLoadReport } from "./load-report";

function installDom(): void {
  document.body.innerHTML = `
    <div id="app"></div>
    <div id="load-report" hidden>
      <h1 id="load-report-title"></h1>
      <p id="load-report-intro"></p>
      <pre id="load-report-body"></pre>
      <button id="load-report-copy"></button>
      <button id="load-report-close"></button>
    </div>`;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.copyText.mockResolvedValue(true);
  installDom();
});

describe("showLoadReport", () => {
  it("renders the default report, copies it and restores the button on close", async () => {
    showLoadReport("invalid connection");
    const scrim = document.getElementById("load-report") as HTMLElement;
    const copy = document.getElementById("load-report-copy") as HTMLButtonElement;
    const close = document.getElementById("load-report-close") as HTMLButtonElement;

    expect(scrim.hidden).toBe(false);
    expect(document.getElementById("load-report-title")?.textContent).toBe(t().loadReport.title);
    expect(document.getElementById("load-report-intro")?.textContent).toBe(t().loadReport.intro);
    expect(document.getElementById("load-report-body")?.textContent).toBe("invalid connection");
    expect(document.activeElement).toBe(close);

    copy.click();
    await vi.waitFor(() => expect(copy.textContent).toBe(t().loadReport.copied));
    expect(mocks.copyText).toHaveBeenCalledWith("invalid connection");

    close.click();
    expect(scrim.hidden).toBe(true);
    expect(copy.textContent).toBe(t().loadReport.copy);
  });

  it("selects the report when clipboard copying is unavailable", async () => {
    mocks.copyText.mockResolvedValue(false);
    const removeAllRanges = vi.fn();
    const addRange = vi.fn();
    vi.spyOn(window, "getSelection").mockReturnValue({ removeAllRanges, addRange } as unknown as Selection);
    showLoadReport("copy me");

    (document.getElementById("load-report-copy") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(addRange).toHaveBeenCalledOnce());
    expect(removeAllRanges).toHaveBeenCalledOnce();
    expect(copyTextLabel()).toBe(t().loadReport.copy);
  });

  it("offers an explicit proceed action and dismisses before running it", () => {
    const run = vi.fn(() => {
      expect((document.getElementById("load-report") as HTMLElement).hidden).toBe(true);
    });
    showLoadReport("warning", { title: "Compare", intro: "Differences", proceed: { label: "Open", run } });
    const proceed = document.getElementById("load-report-proceed") as HTMLButtonElement;
    expect(proceed.textContent).toBe("Open");
    expect(document.getElementById("load-report-title")?.textContent).toBe("Compare");
    expect(document.getElementById("load-report-intro")?.textContent).toBe("Differences");

    proceed.click();
    expect(run).toHaveBeenCalledOnce();
    expect(document.getElementById("load-report-proceed")).toBeNull();
  });

  // A decision is about the document it was raised for, so closing on a replacement takes a
  // decision down and leaves a report that offers nothing where it is.
  it("closes a decision report on request and leaves an informational one", () => {
    const scrim = document.getElementById("load-report") as HTMLElement;
    const run = vi.fn();
    showLoadReport("slot", { title: "T", intro: "I", proceed: { label: "Load anyway", run } });
    closeLoadReport();
    expect(scrim.hidden).toBe(true);
    expect(document.getElementById("app")!.inert).toBe(false);
    expect(document.getElementById("load-report-proceed")).toBeNull();
    expect(run).not.toHaveBeenCalled();

    showLoadReport("invalid connection");
    closeLoadReport();
    expect(scrim.hidden).toBe(false);
  });

  it("removes a stale proceed button when the next report is informational", () => {
    showLoadReport("first", { title: "First", intro: "First", proceed: { label: "Continue", run: vi.fn() } });
    expect(document.getElementById("load-report-proceed")).not.toBeNull();
    showLoadReport("second");
    expect(document.getElementById("load-report-proceed")).toBeNull();
    expect(document.getElementById("load-report-body")?.textContent).toBe("second");
    (document.getElementById("load-report-close") as HTMLButtonElement).click();
  });

  // A re-show used to claim the app's inert hold a second time and release only the
  // second, so proceeding from the re-shown report dismissed the modal and left the
  // whole app unreachable until a reload.
  it("gives the app back after a re-show, whichever action ends it", () => {
    const app = (): HTMLElement => document.getElementById("app") as HTMLElement;
    const run = vi.fn();
    showLoadReport("first", { title: "First", intro: "First", proceed: { label: "Continue", run } });
    expect(app().inert).toBe(true);

    showLoadReport("second", { title: "Second", intro: "Second", proceed: { label: "Continue", run } });
    expect(app().inert).toBe(true);
    (document.getElementById("load-report-proceed") as HTMLButtonElement).click();
    expect(run).toHaveBeenCalledOnce(); // the first show's handler is gone, not doubled
    expect((document.getElementById("load-report") as HTMLElement).hidden).toBe(true);
    expect(app().inert).toBe(false);

    // And the same through Close, which is the path a re-show left bound twice.
    showLoadReport("third");
    showLoadReport("fourth");
    expect(app().inert).toBe(true);
    (document.getElementById("load-report-close") as HTMLButtonElement).click();
    expect(app().inert).toBe(false);
  });
});

function copyTextLabel(): string | null {
  return document.getElementById("load-report-copy")?.textContent ?? null;
}

// A screen reader announces a dialog by its name and its description, and focus opens on a
// button, which says nothing of what the dialog is asking. The description is what carries that,
// so the real markup has to point it at the text that says what went wrong.
// The report itself stays out: it is as long as the plan's problems, and it takes the focus by Tab.
describe("the load report as a screen reader meets it", () => {
  it("is described by its intro and not by the report", () => {
    document.body.innerHTML = APP_BODY;
    showLoadReport("connection CH 1 -> MIX 9: no such bus");
    expect(describedText(document.getElementById("load-report")!)).toBe(t().loadReport.intro);
    closeLoadReport();
  });
});

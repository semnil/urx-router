// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  desktop: true,
  resetFine: vi.fn(),
  // The shell's answer to a trim of the recent-plans list: the list it keeps after it.
  trimRecent: vi.fn(async (_max: number) => [] as unknown[]),
}));

vi.mock("../core/platform", () => ({ isTauri: () => mocks.desktop, recentPlans: { trim: mocks.trimRecent } }));
vi.mock("../core/env", () => ({ DEMO: false }));
vi.mock("./fine", () => ({ resetFine: mocks.resetFine }));

import { getSettings, resetSettingsCache, SETTINGS_DEFAULTS, updateSettings } from "../core/settings";
import type { AppSettings } from "../core/settings";
import { setLang, t } from "../i18n";
import { en } from "../i18n/en";
import { ja } from "../i18n/ja";
import { PrefsPanel, type PrefsHooks, type UpdateCheckOutcome } from "./prefs";
import { decl, RULES } from "./style-css.test-util";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function change(select: HTMLSelectElement, value: string): void {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function row(label: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>(".prefs-row")].find(
    (candidate) => candidate.querySelector(".lbl")?.textContent === label,
  );
  if (!found) throw new Error(`missing preference row: ${label}`);
  return found;
}

function install(experimental: { on?: boolean } = {}) {
  const hooks: PrefsHooks = {
    onDeviceScopeChanged: vi.fn(),
    isDeviceScopeHeld: vi.fn(() => false),
    onRecentChanged: vi.fn(),
    onWarningsChanged: vi.fn(),
    onFineChanged: vi.fn(),
    checkUpdates: vi.fn(async (): Promise<UpdateCheckOutcome> => ({ kind: "upToDate" })),
    setPreventSleep: vi.fn(async () => null),
    isExperimental: () => experimental.on ?? false,
    themeMode: () => "auto",
    onThemeMode: vi.fn(),
  };
  const panel = new PrefsPanel(hooks);
  return { panel, hooks };
}

beforeEach(() => {
  mocks.desktop = true;
  mocks.resetFine.mockReset();
  localStorage.clear();
  resetSettingsCache();
  setLang("en");
  document.body.innerHTML = `
    <div id="prefs-modal" hidden>
      <div id="prefs-box"></div>
    </div>
  `;
});

describe("PrefsPanel", () => {
  it("renders browser-only locks and dismisses only from outside or Escape", () => {
    mocks.desktop = false;
    const { panel } = install();
    panel.open();

    expect(panel.isOpen()).toBe(true);
    expect(document.querySelector("#prefs-title")).not.toBeNull();
    expect(document.querySelector("#prefs-update-now")).toBeNull();
    expect(
      [...document.querySelectorAll<HTMLButtonElement>("#prefs-device-scope button")].every((b) => b.disabled),
    ).toBe(true);
    expect(row(t().prefs.preventSleep).classList.contains("locked")).toBe(true);
    expect(document.activeElement).toBe(document.querySelector(".consent-btn-secondary"));

    document.querySelector("#prefs-box")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(panel.isOpen()).toBe(true);
    document.querySelector("#prefs-modal")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(panel.isOpen()).toBe(false);

    panel.open();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(panel.isOpen()).toBe(false);
  });

  it("applies immediate settings and notifies each owning surface", async () => {
    const { panel, hooks } = install();
    panel.open();

    change(document.querySelector("#prefs-theme") as HTMLSelectElement, "dark");
    expect(hooks.onThemeMode).toHaveBeenCalledWith("dark");

    document.querySelectorAll<HTMLButtonElement>("#prefs-device-scope button")[1].click();
    expect(getSettings().deviceScope).toBe("scene");

    row(t().prefs.warnRate).querySelectorAll<HTMLButtonElement>("button")[1].click();
    expect(getSettings().warnRate).toBe(false);
    expect(hooks.onWarningsChanged).toHaveBeenCalledOnce();

    // Its own row and its own key. The panel is the only writer of any settings key, and
    // the rows are built from two helpers, so one wired to another's key silences the
    // wrong card — or moves a setting the operator was not touching — with nothing to see
    // it. Every key the panel writes is pressed somewhere in this case for that reason.
    //
    // Pressed back ON as well, which takes two more readings the OFF press cannot. A row
    // whose buttons both wrote its OFF value reads the same from one press; and the panel
    // re-renders on apply, so the ON button is live here only if the rebuilt row read the
    // stored value back — a row built from a constant leaves ON already selected, where a
    // press is a no-op the widget swallows.
    const ducker = (i: number): void =>
      row(t().prefs.warnDucker).querySelectorAll<HTMLButtonElement>("button")[i].click();
    ducker(1);
    expect(getSettings().warnDucker).toBe(false);
    expect(hooks.onWarningsChanged).toHaveBeenCalledTimes(2);
    ducker(0);
    expect(getSettings().warnDucker).toBe(true);
    expect(hooks.onWarningsChanged).toHaveBeenCalledTimes(3);

    // The third row of the same section, and the one that must NOT notify: it gates a
    // device-write confirmation rather than a card, so there is nothing on screen to
    // repaint. Its key is the reading that separates it from the two above.
    row(t().prefs.warnFirmware).querySelectorAll<HTMLButtonElement>("button")[1].click();
    expect(getSettings().warnFirmware).toBe(false);
    expect(getSettings().warnRate).toBe(false);
    expect(getSettings().warnDucker).toBe(true);
    expect(hooks.onWarningsChanged).toHaveBeenCalledTimes(3);

    row(t().prefs.fine).querySelectorAll<HTMLButtonElement>("button")[1].click();
    expect(getSettings().fineLatch).toBe(true);
    expect(mocks.resetFine).toHaveBeenCalledOnce();
    expect(hooks.onFineChanged).toHaveBeenCalledOnce();

    change(document.querySelector("#prefs-wheel") as HTMLSelectElement, "4");
    expect(getSettings().wheelSteps).toBe(4);

    row(t().prefs.saveScope).querySelectorAll<HTMLButtonElement>("button")[1].click();
    expect(getSettings().saveScope).toBe("scene");

    change(row(t().prefs.exportScale).querySelector("select")!, "3");
    expect(getSettings().exportScale).toBe(3);

    change(row(t().prefs.exportBg).querySelector("select")!, "dark");
    expect(getSettings().exportTheme).toBe("dark");

    change(row(t().prefs.recent).querySelector("select")!, "12");
    expect(getSettings().recentMax).toBe(12);
    expect(mocks.trimRecent).toHaveBeenLastCalledWith(12);
    await expect(vi.mocked(hooks.onRecentChanged).mock.lastCall![0]).resolves.toEqual([]);
    row(t().prefs.recent).querySelector<HTMLButtonElement>(".prefs-btn")!.click();
    expect(mocks.trimRecent).toHaveBeenLastCalledWith(0);
    await expect(vi.mocked(hooks.onRecentChanged).mock.lastCall![0]).resolves.toEqual([]);

    row(t().prefs.updateLaunch).querySelectorAll<HTMLButtonElement>("button")[1].click();
    expect(getSettings().updateCheck).toBe(false);

    change(document.querySelector("#prefs-lang") as HTMLSelectElement, "ja");
    expect(document.documentElement.lang).toBe("ja");
    expect(localStorage.getItem("urx-lang")).toBe("ja");

    setLang("en");
    // The device scope is not locked while Live sync is up: a change hands the shell the
    // session to build again, and choosing the scope already in force hands it nothing.
    const scope = row(t().prefs.scope);
    expect(scope.classList.contains("locked")).toBe(false);
    const scopeButton = (i: number): HTMLButtonElement =>
      document.querySelectorAll<HTMLButtonElement>("#prefs-device-scope button")[i];
    scopeButton(1).click();
    expect(getSettings().deviceScope).toBe("scene");
    expect(hooks.onDeviceScopeChanged).toHaveBeenCalledTimes(1);
    scopeButton(1).click();
    expect(hooks.onDeviceScopeChanged).toHaveBeenCalledTimes(1);
    scopeButton(0).click();
    expect(getSettings().deviceScope).toBe("all");
    expect(hooks.onDeviceScopeChanged).toHaveBeenCalledTimes(2);
  });

  it("holds the device scope still while a session starts, with no tag, and lets it go once the session is up", () => {
    const { panel, hooks } = install();
    vi.mocked(hooks.isDeviceScopeHeld).mockReturnValue(true);
    panel.open();
    const scope = row(t().prefs.scope);
    expect(scope.classList.contains("locked")).toBe(true);
    expect([...scope.querySelectorAll<HTMLButtonElement>("button")].every((b) => b.disabled)).toBe(true);
    expect(scope.textContent, "the row says nothing of the desktop app").not.toContain(t().prefs.desktopOnly);

    vi.mocked(hooks.isDeviceScopeHeld).mockReturnValue(false);
    panel.refresh();
    expect(row(t().prefs.scope).classList.contains("locked")).toBe(false);
  });

  // Every committed change rebuilds the box, and so does the shell's refresh while it is
  // open (a language switch, a Live sync start or end). The grid the rebuild replaces is the box's scrolling region, so neither the
  // control the operator used nor the offset they scrolled to may go with it: focus left
  // on <body> sends the next Tab back to the top of the modal.
  it("keeps the focused control and the grid's scroll offset across a rebuild", () => {
    const { panel } = install();
    panel.open();
    const grid = (): HTMLElement => document.querySelector(".prefs-grid") as HTMLElement;
    const first = grid();
    first.scrollTop = 300;

    const latch = (): HTMLButtonElement => document.querySelectorAll<HTMLButtonElement>("#prefs-fine button")[1];
    const pressed = latch();
    pressed.focus();
    pressed.click();
    expect(getSettings().fineLatch).toBe(true);
    expect(grid()).not.toBe(first); // the press really rebuilt the grid
    expect(document.activeElement).toBe(latch());
    expect(document.activeElement).not.toBe(pressed);
    expect(grid().scrollTop).toBe(300);

    const wheel = (): HTMLSelectElement => document.querySelector("#prefs-wheel") as HTMLSelectElement;
    const changed = wheel();
    changed.focus();
    change(changed, "4");
    expect(getSettings().wheelSteps).toBe(4);
    expect(document.activeElement).toBe(wheel());
    expect(document.activeElement).not.toBe(changed);
    expect(grid().scrollTop).toBe(300);

    // A rebuild with no input at all: the shell's refresh while the modal is open.
    const save = (): HTMLButtonElement => document.querySelectorAll<HTMLButtonElement>("#prefs-save-scope button")[0];
    const held = save();
    held.focus();
    panel.refresh();
    expect(document.activeElement).toBe(save());
    expect(document.activeElement).not.toBe(held);
    expect(grid().scrollTop).toBe(300);
  });

  it("stores the sleep preference only when the OS hold succeeds", async () => {
    const { panel, hooks } = install();
    vi.mocked(hooks.setPreventSleep).mockResolvedValueOnce("permission denied").mockResolvedValueOnce(null);
    panel.open();

    row(t().prefs.preventSleep).querySelectorAll<HTMLButtonElement>("button")[0].click();
    await vi.waitFor(() => expect(document.querySelector("#prefs-sleep-error")?.textContent).toBe("permission denied"));
    expect(getSettings().preventSleep).toBe(false);

    row(t().prefs.preventSleep).querySelectorAll<HTMLButtonElement>("button")[0].click();
    await vi.waitFor(() => expect(getSettings().preventSleep).toBe(true));
    expect(document.querySelector("#prefs-sleep-error")?.textContent).toBe("");
    expect(hooks.setPreventSleep).toHaveBeenNthCalledWith(1, true);
    expect(hooks.setPreventSleep).toHaveBeenNthCalledWith(2, true);
  });

  // The refusal is written into the note on screen when the OS answers, not into the one the
  // press saw: a render while the answer was outstanding replaced that one.
  it("reports a sleep refusal that lands after a re-render", async () => {
    const { panel, hooks } = install();
    const answer = deferred<string | null>();
    vi.mocked(hooks.setPreventSleep).mockReturnValueOnce(answer.promise);
    panel.open();
    row(t().prefs.preventSleep).querySelectorAll<HTMLButtonElement>("button")[0].click();
    const before = document.querySelector("#prefs-sleep-error");
    panel.refresh();
    expect(document.querySelector("#prefs-sleep-error"), "the premise: the render replaced the note").not.toBe(before);
    answer.resolve("permission denied");
    await vi.waitFor(() => expect(document.querySelector("#prefs-sleep-error")?.textContent).toBe("permission denied"));
    expect(getSettings().preventSleep).toBe(false);
  });

  it("locks dismissal during an update check and reports every terminal outcome", async () => {
    const flight = deferred<UpdateCheckOutcome>();
    const { panel, hooks } = install();
    vi.mocked(hooks.checkUpdates).mockReturnValueOnce(flight.promise);
    panel.open();

    const title = document.querySelector("#prefs-title");
    (document.querySelector("#prefs-update-now") as HTMLButtonElement).click();
    expect(document.querySelector("#prefs-update-note")?.textContent).toBe(t().prefs.checking);
    expect((document.querySelector(".consent-btn-secondary") as HTMLButtonElement).disabled).toBe(true);
    panel.requestClose();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    panel.refresh();
    expect(panel.isOpen()).toBe(true);
    expect(document.querySelector("#prefs-title")).toBe(title);

    flight.resolve({ kind: "upToDate" });
    await vi.waitFor(() => expect(document.querySelector("#prefs-update-note")?.textContent).toBe(t().prefs.upToDate));

    vi.mocked(hooks.checkUpdates).mockResolvedValueOnce({ kind: "declined", version: "9.9.9" });
    (document.querySelector("#prefs-update-now") as HTMLButtonElement).click();
    await vi.waitFor(() =>
      expect(document.querySelector("#prefs-update-note")?.textContent).toBe(t().prefs.updateAvailable("9.9.9")),
    );

    vi.mocked(hooks.checkUpdates).mockRejectedValueOnce(new Error("network"));
    (document.querySelector("#prefs-update-now") as HTMLButtonElement).click();
    await vi.waitFor(() =>
      expect(document.querySelector("#prefs-update-note")?.textContent).toBe(t().prefs.updateCheckFailed),
    );
    expect(document.querySelector("#prefs-update-note")?.classList.contains("warn")).toBe(true);

    vi.mocked(hooks.checkUpdates).mockResolvedValueOnce({ kind: "installing" });
    (document.querySelector("#prefs-update-now") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector("#prefs-update-note")?.textContent).toBe(""));

    vi.mocked(hooks.checkUpdates).mockResolvedValueOnce({ kind: "busy" });
    (document.querySelector("#prefs-update-now") as HTMLButtonElement).click();
    await vi.waitFor(() =>
      expect(document.querySelector("#prefs-update-note")?.textContent).toBe(t().status.deviceLinkBusy),
    );
    expect(document.querySelector("#prefs-update-note")?.classList.contains("warn")).toBe(true);

    panel.requestClose();
    expect(panel.isOpen()).toBe(false);
  });

  it("disables the grid while a check is in flight and renders what changed meanwhile at the settle", async () => {
    const flight = deferred<UpdateCheckOutcome>();
    const { panel, hooks } = install();
    vi.mocked(hooks.checkUpdates).mockReturnValueOnce(flight.promise);
    panel.open();
    const controls = () => [
      ...document.querySelectorAll<HTMLButtonElement | HTMLSelectElement>(".prefs-grid button, .prefs-grid select"),
    ];
    expect(controls().filter((c) => !c.disabled).length).toBeGreaterThan(0);

    (document.querySelector("#prefs-update-now") as HTMLButtonElement).click();
    expect(controls().filter((c) => !c.disabled)).toEqual([]);

    // What the shell does on a language switch while open, and a setting changed elsewhere.
    setLang("ja");
    updateSettings({ deviceScope: "scene" });
    panel.refresh();
    expect(document.querySelector("#prefs-title")?.textContent).toBe(en.prefs.title);

    flight.resolve({ kind: "upToDate" });
    await vi.waitFor(() => expect(document.querySelector("#prefs-update-note")?.textContent).toBe(t().prefs.upToDate));
    expect(document.querySelector("#prefs-title")?.textContent).toBe(ja.prefs.title);
    expect((document.querySelector("#prefs-lang") as HTMLSelectElement).disabled).toBe(false);
    expect((document.querySelector("#prefs-update-now") as HTMLButtonElement).disabled).toBe(false);
    const scopeButtons = [...document.querySelectorAll<HTMLButtonElement>("#prefs-device-scope button")];
    expect(scopeButtons.every((b) => !b.disabled)).toBe(true);
    expect(scopeButtons[1].getAttribute("aria-pressed"), "the scope changed meanwhile is drawn").toBe("true");
    expect((document.querySelector(".consent-btn-secondary") as HTMLButtonElement).disabled).toBe(false);
  });

  // A control the flight disables has to look disabled, whatever kind it is: a toggle or a
  // select left at its live face reads as usable while it refuses the press. Asked of the
  // controls the flight actually disables, so a kind added to the grid is covered the day
  // it is added.
  it("gives every control the flight disables a stylesheet dim", () => {
    const flight = deferred<UpdateCheckOutcome>();
    const { panel, hooks } = install();
    vi.mocked(hooks.checkUpdates).mockReturnValueOnce(flight.promise);
    panel.open();
    (document.querySelector("#prefs-update-now") as HTMLButtonElement).click();
    const dims = RULES.filter((r) => decl(r.body, "cursor") === "not-allowed" && decl(r.body, "opacity") !== undefined);
    const dimmed = (c: Element): boolean => dims.some((r) => r.selector.split(",").some((s) => c.matches(s.trim())));
    const flown = [...document.querySelectorAll<HTMLElement>(".prefs-grid button, .prefs-grid select")];
    // The premise: every kind of control the grid carries is in flight.
    expect(flown.every((c) => (c as HTMLButtonElement).disabled)).toBe(true);
    for (const kind of [".prefs-btn", ".prefs-toggle button", ".prefs-select"])
      expect(
        flown.some((c) => c.matches(kind)),
        kind,
      ).toBe(true);

    expect(flown.filter((c) => !dimmed(c)).map((c) => c.outerHTML)).toEqual([]);
  });
});

// Experimental mode is decided once, as the page starts: the row stores what the next start takes, and says so where
// this page runs with the other.
describe("PrefsPanel: experimental features", () => {
  const restart = (): HTMLElement | null => document.querySelector("#prefs-experimental-restart");

  it("stores the next start's mode and asks for a restart while it differs from this page's", () => {
    const { panel } = install({ on: false });
    panel.open();
    expect(getSettings().experimental).toBe(false);
    expect(restart(), "nothing to restart for").toBeNull();
    // The panel rebuilds on apply, so each press finds its button again.
    const press = (i: number): void =>
      row(t().prefs.experimental).querySelectorAll<HTMLButtonElement>(".prefs-toggle button")[i]!.click();
    press(0);
    expect(getSettings().experimental).toBe(true);
    expect(restart()?.textContent).toBe(t().prefs.experimentalRestartOn);
    press(1);
    expect(getSettings().experimental).toBe(false);
    expect(restart(), "back to what this page runs with").toBeNull();
  });

  it("asks for a restart to turn it off on a page that started with it", () => {
    updateSettings({ experimental: true });
    const { panel } = install({ on: true });
    panel.open();
    expect(restart()).toBeNull();
    row(t().prefs.experimental).querySelectorAll<HTMLButtonElement>(".prefs-toggle button")[1]!.click();
    expect(restart()?.textContent).toBe(t().prefs.experimentalRestartOff);
  });

  it("is a desktop app row", () => {
    mocks.desktop = false;
    const { panel } = install();
    panel.open();
    const r = row(t().prefs.experimental);
    expect(r.classList.contains("locked")).toBe(true);
    expect(r.textContent).toContain(t().prefs.desktopOnly);
    updateSettings({ experimental: true });
    panel.refresh();
    expect(restart(), "no restart in a browser, where the mode never turns on").toBeNull();
  });
});

// Every row renders from the value in the store, and the panel rebuilds itself on apply,
// so a row rendered from a constant instead is not merely wrong to look at: the widget
// drops a press on the button it already shows as selected, and the operator is left with
// a switch that does nothing. Writing the key is the other half and is pressed above; this
// is the half a press cannot reach, because a press on a row already showing the value it
// would write is the press that gets dropped.
//
// A table rather than a case per row, and its own coverage is asserted against
// SETTINGS_DEFAULTS: the risk is per row, and a preference added tomorrow cannot arrive
// without a row here.

type RowPin = {
  key: keyof AppSettings;
  label: () => string;
  /** A button group: the index that must read aria-pressed="true". */
  pressed?: number;
  /** A dropdown: the value it must show. */
  value?: string;
};

const READ_BACK: RowPin[] = [
  { key: "deviceScope", label: () => t().prefs.scope, pressed: 1 },
  { key: "saveScope", label: () => t().prefs.saveScope, pressed: 1 },
  { key: "warnFirmware", label: () => t().prefs.warnFirmware, pressed: 1 },
  { key: "warnRate", label: () => t().prefs.warnRate, pressed: 1 },
  { key: "warnDucker", label: () => t().prefs.warnDucker, pressed: 1 },
  { key: "fineLatch", label: () => t().prefs.fine, pressed: 1 },
  { key: "wheelSteps", label: () => t().prefs.wheel, value: "4" },
  { key: "exportScale", label: () => t().prefs.exportScale, value: "3" },
  { key: "exportTheme", label: () => t().prefs.exportBg, value: "light" },
  { key: "recentMax", label: () => t().prefs.recent, value: "12" },
  { key: "updateCheck", label: () => t().prefs.updateLaunch, pressed: 1 },
  { key: "preventSleep", label: () => t().prefs.preventSleep, pressed: 0 },
  { key: "experimental", label: () => t().prefs.experimental, pressed: 0 },
];

/** The stored record every row below is read against — each key away from its default. */
const STORED: AppSettings = {
  deviceScope: "scene",
  saveScope: "scene",
  updateCheck: false,
  warnFirmware: false,
  warnRate: false,
  warnDucker: false,
  wheelSteps: 4,
  fineLatch: true,
  preventSleep: true,
  exportScale: 3,
  exportTheme: "light",
  recentMax: 12,
  experimental: true,
};

describe("PrefsPanel rows read the stored value back", () => {
  it("renders every row from the store, not from a constant", () => {
    expect(READ_BACK.map((r) => r.key).sort()).toEqual(Object.keys(SETTINGS_DEFAULTS).sort());
    for (const r of READ_BACK) expect(STORED[r.key], r.key).not.toEqual(SETTINGS_DEFAULTS[r.key]);

    const { panel } = install();
    panel.open();
    updateSettings(STORED);
    panel.refresh();

    for (const r of READ_BACK) {
      const el = row(r.label());
      if (r.value !== undefined) {
        expect(el.querySelector("select")!.value, r.key).toBe(r.value);
        continue;
      }
      const buttons = [...el.querySelectorAll<HTMLButtonElement>(".prefs-toggle button")];
      expect(buttons.length, r.key).toBeGreaterThan(1);
      expect(
        buttons.map((b) => b.getAttribute("aria-pressed")),
        r.key,
      ).toEqual(buttons.map((_, i) => String(i === r.pressed)));
    }
  });
});

// Preferences modal (the toolbar gear): every user preference in one place,
// applied immediately on change (no OK/cancel — matching how the toolbar
// toggles already behave) and persisted via core/settings. Language and theme
// are the exception: they keep their own stores (`urx-lang` in i18n, `urx-theme`
// in the shell), read before settings load so the first paint is already right.
// The content is rebuilt on every open and on refresh(), so it always reflects
// the current language, the live-sync lock, and the stored values; a refresh keeps
// the focused control and the grid's scroll offset. Rows that
// need the desktop shell (device scope, updates, firmware warning, computer
// sleep, recent plans, experimental features) render disabled with a "Desktop app only" tag elsewhere,
// per build:
//   browser (E2E)  — device / update / firmware / sleep / recent rows locked
//   demo (Pages)   — those plus the export rows (the demo has no export)

import { version } from "../../package.json";
import {
  el,
  holdAppInert,
  preserveSettingsView,
  settingsChoice,
  settingsNote,
  settingsRow,
  settingsSection,
  settingsSelect,
  wireDismiss,
} from "./dom";
import { getLang, LANG_NAMES, LANGS, setLang, t } from "../i18n";
import {
  EXPORT_SCALE_CHOICES,
  getSettings,
  RECENT_MAX_CHOICES,
  updateSettings,
  WHEEL_STEP_CHOICES,
} from "../core/settings";
import type { AppSettings } from "../core/settings";
import { DEMO } from "../core/env";
import { isTauri } from "../core/platform";
import { resetFine } from "./fine";
import { trimRecent } from "../core/storage";
import type { RecentEntry } from "../core/storage";

/** Theme mode, mirroring the analyze tools: an explicit palette, or `auto` =
 *  follow the OS color scheme. The shell owns application and persistence
 *  (`localStorage("urx-theme")`); the modal only reads and picks the mode. */
export type ThemeMode = "light" | "dark" | "auto";

/** What a manual update check came to, for the inline note beside the version.
 *  "installing" is nominal only — an accepted update restarts the app. */
export type UpdateCheckOutcome =
  | { kind: "upToDate" }
  | { kind: "failed" }
  | { kind: "declined"; version: string }
  | { kind: "installing" }
  // Accepted, and refused because a device action holds the link the install takes.
  | { kind: "busy" };

export interface PrefsHooks {
  /** The device scope changed. A session is built for one scope (its snapshot and its
   *  notify registration), so the shell builds it again for the new one. */
  onDeviceScopeChanged: () => void;
  /** A session is starting, the one a scope change starts again included: the device scope
   *  holds still until it is up or has failed. */
  isDeviceScopeHeld: () => boolean;
  /** The recent-plans store changed (trim / clear); the shell re-renders. */
  onRecentChanged: (list: Promise<RecentEntry[]>) => void;
  /** A warning-visibility toggle changed; the shell re-renders the warning cards. */
  onWarningsChanged: () => void;
  /** The fine-tuning entry style changed; the shell rebuilds both views so the
   *  FINE tag hints name the new style. */
  onFineChanged: () => void;
  /** Manual update check. The modal stays open and the resolved outcome lands
   *  on the inline note; an accepted update closes the modal on the shell side
   *  before the download status takes over. */
  checkUpdates: () => Promise<UpdateCheckOutcome>;
  /** Take or release the computer's idle-sleep hold — the one setting the OS can
   *  refuse. Resolves with null once it took, or the refusal text for the inline
   *  note; the shell owns the call so the launch re-take shares it. */
  setPreventSleep: (on: boolean) => Promise<string | null>;
  /** Experimental mode, as this page started with it: the scope note also names the diagnostics' coverage. */
  isExperimental: () => boolean;
  /** Current theme mode, read on every render. */
  themeMode: () => ThemeMode;
  /** A theme mode was picked; the shell resolves, applies and persists it. */
  onThemeMode: (mode: ThemeMode) => void;
}

export class PrefsPanel {
  private readonly scrim: HTMLElement;
  private readonly box: HTMLElement;
  // While a manual update check is in flight, every dismissal path locks (the
  // Close button disables, outside press and Escape are ignored): the outcome
  // has nowhere to land once the modal is gone. The grid's controls disable with
  // it, the Check now button among them. Held for the check and its confirm, which the
  // check's timeout and the operator's answer bound; an accepted update's
  // download runs after the hook has answered, outside the lock.
  private checking = false;
  // Outside press / Escape dismissal (the MIDI panel's idiom — every setting
  // applies immediately, so leaving this way loses nothing). `keep`: only a
  // press that starts on the scrim itself dismisses, so a drag that starts
  // inside the box and ends on the scrim must not close.
  private readonly dismiss = wireDismiss({
    scrim: () => this.scrim,
    keep: (target) => target !== this.scrim,
    close: () => this.requestClose(),
  });
  /** Held while the modal is up; see holdAppInert. */
  private releaseInert: (() => void) | null = null;

  constructor(private readonly hooks: PrefsHooks) {
    this.scrim = document.getElementById("prefs-modal") as HTMLElement;
    this.box = document.getElementById("prefs-box") as HTMLElement;
  }

  open(): void {
    this.render();
    this.releaseInert ??= holdAppInert(this.scrim);
    this.scrim.hidden = false;
    this.dismiss.attach();
    // preventScroll: the grid is the scrolling region (render() starts it at the
    // top); focusing the fixed Close action must not scroll anything into view.
    this.box.querySelector<HTMLButtonElement>(".consent-btn-secondary")?.focus({ preventScroll: true });
  }

  /** The one user-facing close: every dismissal path (Close button, outside
   *  press, Escape) funnels here so the in-flight lock is a single check.
   *  `close` stays raw for the shell (an accepted update closes mid-check). */
  requestClose(): void {
    if (!this.checking) this.close();
  }

  close(): void {
    this.dismiss.detach();
    this.releaseInert?.();
    this.releaseInert = null;
    this.scrim.hidden = true;
  }

  isOpen(): boolean {
    return !this.scrim.hidden;
  }

  /** Re-render in place (a setting or the live-sync lock changed while open).
   *  Deferred while a check is in flight — a rebuild would lift the dismissal
   *  lock and the disabled controls — and taken when the check settles. */
  refresh(): void {
    if (this.isOpen() && !this.checking) this.render();
  }

  private render(): void {
    const m = t().prefs;
    const s = getSettings();
    const desktop = isTauri();
    const carry = this.isOpen() ? preserveSettingsView(this.box) : null;
    this.box.replaceChildren();

    const title = el("h2", "");
    title.id = "prefs-title";
    title.textContent = m.title;

    // Left column: language & theme (moved off the toolbar), the two scope
    // settings, and the warnings.
    const left = el("div", "prefs-col");
    {
      const sec = this.section(m.uiSection);
      // Language: a dropdown over the registry (ready for more languages),
      // labelled with native names so the row is readable whichever language is
      // active. setLang() notifies the shell, whose listener re-renders this
      // modal in the new language.
      const langSel = this.select(LANGS, getLang(), (v) => LANG_NAMES[v], setLang);
      langSel.id = "prefs-lang";
      // Theme mode: same choice order as the export background below. No local
      // refresh — the select already shows the pick, and the modal is
      // CSS-variable themed, so the palette flip restyles it without DOM work.
      const themeSel = this.select(
        ["auto", "dark", "light"] as const,
        this.hooks.themeMode(),
        (v) => (v === "auto" ? m.themeAuto : v === "dark" ? m.themeDark : m.themeLight),
        (v) => this.hooks.onThemeMode(v),
      );
      themeSel.id = "prefs-theme";
      sec.append(this.row(m.language, langSel), this.row(m.theme, themeSel), this.note(m.uiNote));
      left.append(sec);
    }
    {
      const sec = this.section(m.deviceSection);
      const locked = !desktop || this.hooks.isDeviceScopeHeld();
      const scopeToggle = this.choice(m.scopeAll, m.scopeScene, s.deviceScope === "all", (all) => {
        this.apply({ deviceScope: all ? "all" : "scene" });
        this.hooks.onDeviceScopeChanged();
      });
      scopeToggle.id = "prefs-device-scope";
      sec.append(
        this.row(m.scope, scopeToggle, locked, !desktop),
        this.note(m.deviceNote),
        this.note(this.hooks.isExperimental() ? `${m.sceneNote} ${m.diagNote}` : m.sceneNote),
      );
      left.append(sec);
    }
    {
      const sec = this.section(m.planSection);
      const saveToggle = this.choice(m.planFull, m.scopeScene, s.saveScope === "full", (full) =>
        this.apply({ saveScope: full ? "full" : "scene" }),
      );
      saveToggle.id = "prefs-save-scope";
      // The share URL exists only in the demo build; the desktop note sticks to
      // the file-save semantics.
      sec.append(this.row(m.saveScope, saveToggle), this.note(DEMO ? `${m.planNoteShare} ${m.planNote}` : m.planNote));
      left.append(sec);
    }
    {
      const sec = this.section(m.warnSection);
      sec.append(
        this.row(
          m.warnFirmware,
          this.onOff(s.warnFirmware, (on) => this.apply({ warnFirmware: on })),
          !desktop,
        ),
        this.row(
          m.warnRate,
          this.onOff(s.warnRate, (on) => {
            this.apply({ warnRate: on });
            this.hooks.onWarningsChanged();
          }),
        ),
        this.row(
          m.warnDucker,
          this.onOff(s.warnDucker, (on) => {
            this.apply({ warnDucker: on });
            this.hooks.onWarningsChanged();
          }),
        ),
        this.note(m.warnNote),
      );
      left.append(sec);
    }

    // Right column: controls, files & export, and — last, as the one section
    // that is information rather than a preference — the version block.
    const right = el("div", "prefs-col");
    {
      const sec = this.section(m.controlsSection);
      const fineToggle = this.choice(m.fineHold, m.fineLatch, !s.fineLatch, (hold) => {
        this.apply({ fineLatch: !hold });
        // Leaving either style mid-mode would strand it under the other style's
        // exit rules; start the new style from coarse.
        resetFine();
        this.hooks.onFineChanged();
      });
      fineToggle.id = "prefs-fine";
      const wheelSel = this.select(WHEEL_STEP_CHOICES, s.wheelSteps, m.wheelOption, (v) =>
        this.apply({ wheelSteps: v }),
      );
      wheelSel.id = "prefs-wheel";
      sec.append(this.row(m.wheel, wheelSel), this.row(m.fine, fineToggle), this.note(m.controlsNote));
      right.append(sec);
    }
    {
      const sec = this.section(m.sleepSection);
      // A refusal lands on a note that is always in the DOM (empty notes collapse),
      // the update check's idiom: reporting must not depend on a render pass.
      const failed = this.note("");
      failed.classList.add("warn");
      failed.id = "prefs-sleep-error";
      const sleepToggle = this.onOff(s.preventSleep, (on) => void this.applyKeepAwake(on));
      sleepToggle.id = "prefs-prevent-sleep";
      sec.append(this.row(m.preventSleep, sleepToggle, !desktop), this.note(m.sleepNote), failed);
      right.append(sec);
    }
    {
      const sec = this.section(m.filesSection);
      sec.append(
        this.row(
          m.exportScale,
          this.select(
            EXPORT_SCALE_CHOICES,
            s.exportScale,
            (v) => `${v}×`,
            (v) => this.apply({ exportScale: v }),
          ),
          DEMO,
        ),
        this.note(m.exportNote),
        this.row(
          m.exportBg,
          this.select(
            ["active", "dark", "light"] as const,
            s.exportTheme,
            (v) => (v === "active" ? m.exportBgActive : v === "dark" ? m.exportBgDark : m.exportBgLight),
            (v) => this.apply({ exportTheme: v }),
          ),
          DEMO,
        ),
      );
      const recentCtl = el("div", "ctl");
      recentCtl.append(
        this.select(
          RECENT_MAX_CHOICES,
          s.recentMax,
          (v) => String(v),
          (v) => {
            this.apply({ recentMax: v });
            this.hooks.onRecentChanged(trimRecent(v));
          },
        ),
        this.button(m.clearRecent, () => this.hooks.onRecentChanged(trimRecent(0))),
      );
      sec.append(this.row(m.recent, recentCtl, !desktop));
      right.append(sec);
    }
    {
      // Experimental mode is decided once, as the page starts, so the row stores what the next start takes; what this
      // page runs with is the note's to say where the two differ.
      const sec = this.section(m.experimentalSection);
      const toggle = this.onOff(s.experimental, (on) => this.apply({ experimental: on }));
      toggle.id = "prefs-experimental";
      sec.append(this.row(m.experimental, toggle, !desktop), this.note(m.experimentalNote));
      if (desktop && s.experimental !== this.hooks.isExperimental()) {
        const restart = this.note(s.experimental ? m.experimentalRestartOn : m.experimentalRestartOff);
        restart.id = "prefs-experimental-restart";
        restart.classList.add("warn");
        sec.append(restart);
      }
      right.append(sec);
    }
    {
      const sec = this.section(m.versionSection);
      sec.append(
        this.row(
          m.updateLaunch,
          this.onOff(s.updateCheck, (on) => this.apply({ updateCheck: on })),
          !desktop,
        ),
      );
      const ver = el("span", "prefs-ver");
      ver.id = "prefs-version";
      ver.textContent = `URX Router ${version}`;
      const verRow = el("div", "prefs-row");
      if (desktop) {
        const wrap = el("span", "lblc");
        const note = el("span", "prefs-update-note");
        note.id = "prefs-update-note";
        wrap.append(ver, note);
        const check = this.button(m.updateNow, () => void this.runUpdateCheck(note));
        check.id = "prefs-update-now";
        verRow.append(wrap, check);
      } else {
        verRow.append(ver);
      }
      sec.append(verRow);
      right.append(sec);
    }

    const grid = el("div", "prefs-grid");
    grid.append(left, right);

    const actions = el("div", "consent-actions");
    const close = el("button", "consent-btn-secondary") as HTMLButtonElement;
    close.type = "button";
    close.textContent = m.close;
    close.addEventListener("click", () => this.requestClose());
    actions.append(close);

    this.box.append(title, grid, actions);
    carry?.();
  }

  // Manual update check, reported inline beside the version — the modal stays
  // open, so a "no update" answer is seen where it was asked for instead of on
  // a status line hidden behind the scrim. Only an accepted update leaves the
  // modal (the shell closes it before the download status takes over).
  private async runUpdateCheck(note: HTMLElement): Promise<void> {
    // The Close button's disabled face makes the requestClose lock visible;
    // refresh() is deferred while checking, so the node cannot be swapped
    // out from under the flight. Every control of the grid is disabled with it: a
    // setting changed now would be stored and not drawn until the render below.
    const closeBtn = this.box.querySelector<HTMLButtonElement>(".consent-btn-secondary")!;
    this.checking = true;
    closeBtn.disabled = true;
    for (const control of this.box.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>(
      ".prefs-grid button, .prefs-grid select, .prefs-grid input",
    ))
      control.disabled = true;
    note.classList.remove("warn");
    note.textContent = t().prefs.checking;
    // The hook resolves with an outcome for every expected path; a rejection
    // (an unexpected throw) must still land on a defined state — never leave
    // the row stuck on "Checking…" with a dead button.
    let outcome: UpdateCheckOutcome;
    try {
      outcome = await this.hooks.checkUpdates();
    } catch {
      outcome = { kind: "failed" };
    } finally {
      this.checking = false;
    }
    // The accepted-update path closes the modal mid-flight (the shell calls
    // `close` before the download), and the next open renders it fresh.
    if (!this.isOpen()) return;
    // Rendered again at the settle: the grid's controls come back, and a refresh asked
    // for during the flight — a language switch, the live-sync lock — lands. The
    // outcome is written into the fresh row, in the language that row was drawn in.
    // Focus goes back to Check now: the press that started the flight was its last
    // place, and nothing in the modal could take it while every control was disabled.
    this.render();
    const fresh = this.box.querySelector<HTMLElement>("#prefs-update-note");
    if (!fresh) return;
    note = fresh;
    if (!this.box.contains(document.activeElement))
      this.box.querySelector<HTMLButtonElement>("#prefs-update-now")?.focus({ preventScroll: true });
    const m = t().prefs;
    if (outcome.kind === "upToDate") {
      note.textContent = m.upToDate;
    } else if (outcome.kind === "declined") {
      note.textContent = m.updateAvailable(outcome.version);
    } else if (outcome.kind === "failed") {
      note.classList.add("warn");
      note.textContent = m.updateCheckFailed;
    } else if (outcome.kind === "busy") {
      note.classList.add("warn");
      note.textContent = t().status.deviceLinkBusy;
    } else {
      note.textContent = "";
    }
  }

  // The OS decides: during a session the setting is stored only once the hold took,
  // so an ON face never claims a suppression nothing is keeping. Off-line there is
  // nothing to take, so the toggle only stores and the hold waits for the next
  // session. A refusal leaves the row where it was, explained below it.
  private async applyKeepAwake(on: boolean): Promise<void> {
    const failed = await this.hooks.setPreventSleep(on);
    // Found again after the await, as the update check's note is: a render while the OS answered
    // (another setting, the language, a session ending) replaced the note the press saw.
    const note = this.box.querySelector<HTMLElement>("#prefs-sleep-error");
    if (note) note.textContent = failed ?? "";
    if (!failed) this.apply({ preventSleep: on });
  }

  private apply(patch: Partial<AppSettings>): void {
    updateSettings(patch);
    this.refresh();
  }

  private section(titleText: string): HTMLElement {
    return settingsSection(titleText);
  }

  // `locked` disables the control (not applicable in this build / state); `tag` adds
  // the dashed "Desktop app only" pill and defaults to the lock, since a locked row
  // is desktop-gated at every site except the device scope (which also locks while a
  // session starts, without the tag).
  private row(labelText: string, control: HTMLElement, locked = false, tag = locked): HTMLElement {
    return settingsRow(labelText, control, { locked, tag: tag ? t().prefs.desktopOnly : undefined });
  }

  private note(text: string): HTMLElement {
    return settingsNote(text);
  }

  // Two-value toggle in the inspector's two-button idiom; the active face lights.
  private choice(aLabel: string, bLabel: string, aActive: boolean, pick: (a: boolean) => void): HTMLElement {
    return settingsChoice([aLabel, bLabel], aActive ? 0 : 1, (i) => pick(i === 0));
  }

  private onOff(on: boolean, apply: (on: boolean) => void): HTMLElement {
    // ON/OFF faces reuse the inspector's strings (cross-namespace reads are the
    // established pattern — console.ts and fine.ts read t().inspector.* too).
    const wrap = this.choice(t().inspector.on, t().inspector.off, on, apply);
    wrap.classList.add("narrow");
    return wrap;
  }

  private select<T extends string | number>(
    choices: readonly T[],
    current: T,
    label: (v: T) => string,
    apply: (v: T) => void,
  ): HTMLSelectElement {
    return settingsSelect(choices, current, label, apply);
  }

  private button(labelText: string, onClick: () => void): HTMLButtonElement {
    const b = el("button", "prefs-btn") as HTMLButtonElement;
    b.type = "button";
    b.textContent = labelText;
    b.addEventListener("click", onClick);
    return b;
  }
}

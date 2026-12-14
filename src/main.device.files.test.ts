// @vitest-environment jsdom

// Files reaching the plan on the desktop: the settings-file import, drops, and the load report.
//
// The setup, the teardown and the helpers every desktop case shares are `main.device.test-util.ts`'s,
// which also states what the device table does and does not model.

import { describe, expect, it, vi } from "vitest";
import { $, bootApp, deviceCommands, statusText, unwrittenRead } from "./main.test-util";
import type { TauriShell } from "./main.test-util";
import { PARAMS } from "./core/control/params";
import { channelControl, sendControl } from "./core/control/translate";
import { applySourceState } from "./core/control/readback";
import { getModel } from "./models";
import { defaultPlan } from "./models/initial-state";
import type { Plan } from "./core/plan";
import { CURRENT_FIELDS, buildUrxf, sampleUrxf } from "./core/control/urxf.test-util";
import type { Field } from "./core/control/urxf.test-util";
import { formatRate, trackCountCeiling } from "./core/constraints";
import { SETTLE_TIMEOUT_MS } from "./core/control/settle";
import { IDLE_FULL_MS } from "./core/control/follow";
import { levelToVd } from "./core/control/vd";
import { EDIT_MENU_EVENT, EDIT_REDO_ID, EDIT_UNDO_ID } from "./core/platform";
import { t } from "./i18n";
import {
  OUTPUT_FACTORY_RAW,
  PROCESSING_FACTORY_RAW,
  PROCESSING_FACTORY_TEXT,
} from "./core/control/processing-factory.test-util";
import {
  SLOW,
  bootDevice,
  bootExperimental,
  chooseRate,
  invoked,
  live,
  fetchEnded,
  dialogs,
  confirms,
  errors,
  byMessage,
  syncCountFor,
  countedHead,
  notifyChannel,
  oscFace,
  paramRow,
  selectNode,
  turnOscOn,
  deviceWrites,
  nameWriteLog,
  deviceReadAt,
  deviceWriteAt,
} from "./main.device.test-util";

// The experimental `.urxf` import: the unit's own microSD settings file read onto the plan
// already open, through the same device→plan inverse a fetch uses. Nothing is sent to
// hardware — the file is the source — so the whole flow is reachable with no device on the
// link, and the absence of writes is part of what each case says.
//
// Driven through the shell rather than through a module mock: the dialog and the file read
// are two Tauri commands, so answering them is the same seam every other case here uses.
// A `.urxf` dropped on the window while a device action holds the link. The menu entry greys
// for every holder; the drop has to be refused the same way, at its entry and again once its
// confirms are answered, since the window keeps running behind them.

describe("a settings file dropped while a device action holds the link", () => {
  const PATH = "C:/urx/backup.urxf";
  const boot = (over: Record<string, unknown> = {}): Promise<TauriShell> =>
    bootExperimental({
      read_binary_file: () => sampleUrxf().buffer,
      pick_save_path: null,
      ...over,
    });

  it("refuses the drop while Live sync is still connecting", SLOW, async () => {
    let connect!: () => void;
    const connecting = new Promise<void>((r) => (connect = r));
    const table = deviceCommands({ "plugin:dialog|message": "Ok" });
    const vdConnect = table.vd_connect as (a: Record<string, unknown>) => unknown;
    const shell = await boot({
      vd_connect: async (a: Record<string, unknown>) => {
        await connecting;
        return vdConnect(a);
      },
      vd_disconnect: table.vd_disconnect,
    });
    await vi.waitFor(() => expect($("btn-open-settings").hidden).toBe(false), { timeout: 10_000 });
    $("btn-live").click();
    await invoked(shell, "vd_connect");
    expect(shell.emit("tauri://drag-drop", { paths: [PATH] })).toBe(1);
    await vi.waitFor(() => expect(statusText()).toBe(t().status.deviceLinkBusy), { timeout: 10_000 });
    expect(shell.count("read_binary_file")).toBe(0);
    expect(confirms(shell)).toEqual([]);
    connect();
  });

  // A Live-sync start or a Fetch refuses to read while the import's flow runs, but a write
  // does not consult it: one started behind the import's confirm holds the link when that
  // confirm is answered, and is converging the plan the import would overwrite.
  it("refuses the import when a write took the link behind its confirm", SLOW, async () => {
    let answer!: (v: string) => void;
    const importing = new Promise<string>((r) => (answer = r));
    const importHead = t().confirm.importSettings("\u0000", "URX44V").split("\u0000")[0]!;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const reading = new Promise<void>((r) => (asked = r));
    const table = deviceCommands({});
    const vdGet = table.vd_get as (a: Record<string, unknown>) => unknown;
    let first = true;
    const shell = await boot({
      "plugin:dialog|message": (a: Record<string, unknown>) =>
        a.buttons === "OkCancel" && String(a.message ?? "").startsWith(importHead) ? importing : "Ok",
      vd_get: async (a: Record<string, unknown>) => {
        if (first) {
          first = false;
          asked();
          await held;
        }
        return vdGet(a);
      },
    });
    await vi.waitFor(() => expect($("btn-open-settings").hidden).toBe(false), { timeout: 10_000 });
    expect(shell.emit("tauri://drag-drop", { paths: [PATH] })).toBe(1);
    await vi.waitFor(() => expect(confirms(shell).length).toBe(1), { timeout: 10_000 });
    $("btn-write").click();
    await reading;
    const rate = $<HTMLSelectElement>("rate-picker").value;
    answer("Ok");
    await vi.waitFor(() => expect(statusText()).toBe(t().status.deviceLinkBusy), { timeout: 10_000 });
    expect($<HTMLSelectElement>("rate-picker").value).toBe(rate);
    release();
    await vi.waitFor(() => expect($("btn-write").textContent).toBe(t().toolbar.writeDevice), { timeout: 20_000 });
    expect(statusText()).not.toContain(countedHead(t().status.settingsPartial(0, 0, 0)));
  });
});

describe("importing a settings file", () => {
  const PATH = "C:/urx/backup.urxf";

  /** Boot with the import armed and `read_binary_file` answering `bytes`. */
  const bootImport = async (bytes: Uint8Array, agree = true): Promise<TauriShell> => {
    const shell = await bootExperimental(
      {
        pick_open_path: PATH,
        // The bytes come back as the raw IPC response body, which platform.ts wraps in a
        // Uint8Array — so what this hands over is the buffer, not a number array.
        read_binary_file: () => bytes.buffer,
        // A partial import offers to save its report, and every confirm here says Ok. A
        // dismissed save dialog keeps that offer from becoming the outcome under test: left
        // unanswered the save rejects, and `showError` then blanks the very status line
        // these cases are reading.
        pick_save_path: null,
      },
      agree,
    );
    await vi.waitFor(() => expect($("btn-open-settings").hidden).toBe(false), { timeout: 10_000 });
    return shell;
  };

  // The sample carries six parameters where a unit's own file carries hundreds, so this is
  // the PARTIAL path — which is the one worth pinning: what did not come through has to be
  // counted rather than swallowed, and the nodes still showing their plan default have to be
  // flagged as such on the board. Same provenance rule as a device fetch.
  //
  // The frame is rebuilt from the numbers in it rather than matched as a substring, so the
  // message that renders them is pinned by KEY. Rebuilding cannot pin the numbers
  // themselves — the expectation is built from the same digits — so the count of them is
  // asserted separately: `settingsPartial` renders its third figure as an optional tail,
  // and a regression that dropped that tail while nodes were genuinely unread would
  // reconstruct to the shorter string and pass.
  it("reads what the file carries, counts what it does not, and writes nothing", SLOW, async () => {
    const shell = await bootImport(sampleUrxf());
    $("btn-open-settings").click();
    await vi.waitFor(() => expect(statusText()).not.toContain("URX44V"), { timeout: 15_000 });

    const counts = [...statusText().matchAll(/\d+/g)].map((m) => Number(m[0]));
    expect(counts).toHaveLength(3); // applied, failed, and the unread tail that is optional
    expect(statusText()).toBe(t().status.settingsPartial(counts[0], counts[1], counts[2]));
    expect(counts[0]).toBeGreaterThan(0); // something landed
    expect(counts[1]).toBeGreaterThan(0); // and the rest is reported

    // The "?" badge: a node whose body did not come through keeps its plan default and the
    // board says so, rather than presenting a default as if the file had confirmed it.
    const flagged = [...$("graph-host").querySelectorAll("g.node[data-id]")].filter((g) =>
      [...g.querySelectorAll("text")].some((el) => el.textContent === "?"),
    );
    expect(flagged.length).toBeGreaterThan(0);

    // Nothing was sent anywhere: the file is the source, and no link is opened at all.
    expect(deviceWrites(shell)).toBe(0);
    expect(nameWriteLog(shell).length).toBe(0);
    expect(shell.count("vd_connect")).toBe(0);
  });

  // A file holding +48V and HI-Z both on for CH 3 (jack y 2), a state the app never sets
  // itself. The import takes it as it is, where a document's load turns +48V off, and the
  // status line leads with the note that names the channel.
  //
  // The file answers every address the import reads, so the whole plan comes through and
  // the rest of the line is the full import's own message. The addresses are the ones a
  // read of the default plan asks when answered with the same values, so the file stays
  // complete as the read grows.
  it("takes +48V and HI-Z both on from the file as they are, and leads the line with the note", SLOW, async () => {
    const { applySourceState } = await import("./core/control/readback");
    const { defaultPlan } = await import("./models/initial-state");
    const value = (id: number, y: number): number =>
      id === PARAMS.SAMPLE_RATE.id
        ? 48_000
        : (id === PARAMS.PHANTOM.id || id === PARAMS.HI_Z.id) && y === 2
          ? 1
          : unwrittenRead({ paramId: id, x: 0, y });
    const asked = new Map<number, { str: boolean; len: number }>();
    const ask = (str: boolean, id: number, y: number): void => {
      asked.set(id, { str, len: Math.max(asked.get(id)?.len ?? 0, y + 1) });
    };
    const expected = await applySourceState(getModel("URX44V"), defaultPlan("URX44V"), {
      get: async (paramId, x, y) => (ask(false, paramId + x, y), value(paramId + x, y)),
      getStr: async (paramId, x, y) => (ask(true, paramId + x, y), ""),
    });
    expect(expected.errors, "the premise: every address the read asks is answered").toEqual([]);
    const fields = [...asked].map(([id, a]): Field =>
      a.str
        ? { id, typecode: 4, elemSize: 16, values: Array<string>(a.len).fill("") }
        : (() => {
            // A value past the signed range is a tagged port ref, which the unit's own files
            // hold as unsigned.
            const values = Array.from({ length: a.len }, (_, y) => value(id, y));
            return { id, typecode: values.some((v) => v > 0x7fffffff) ? 1 : 2, elemSize: 4, values };
          })(),
    );

    const shell = await bootImport(buildUrxf([{ chunk: "CURRENT", block: "CSF_BACKUP", label: "", fields }]));
    $("btn-open-settings").click();
    await vi.waitFor(
      () =>
        expect(statusText()).toBe(
          `${t().status.phantomHiZBothOn("CH 3")} — ${t().status.settingsImported("backup.urxf", expected.applied)}`,
        ),
      { timeout: 15_000 },
    );

    // The plan holds the file's values, read back through a save: both on for jack 3, which CH 3
    // reads, both off for jack 4, the other HI-Z jack.
    shell.answer("pick_save_path", "/tmp/imported.json");
    shell.answer("write_text_file", null);
    $("btn-save").click();
    await vi.waitFor(() => expect(shell.count("write_text_file")).toBe(1), { timeout: 10_000 });
    const saved = shell.args[shell.invokes.indexOf("write_text_file")] as { contents: string };
    const { nodeParams } = JSON.parse(saved.contents);
    expect(nodeParams["in.micline_3_4"]).toMatchObject({ phantomL: true, hiZL: true, phantomR: false, hiZR: false });
    expect(deviceWrites(shell)).toBe(0);
  });

  // A file holding MIX 1's Pan Link on with CH 1's send into it at R40 and CH 1 at R20. The import
  // takes the send pan as the file holds it, where a document's load sets it to CH 1's R20, and
  // the status line carries the import's own message alone. Built the way the case above builds
  // its file.
  it("takes a linked MIX's send pan from the file as it is", SLOW, async () => {
    const { applySourceState } = await import("./core/control/readback");
    const sendPans = sendControl(getModel("URX44V"), "ch1", "bus.mix1")!.pan;
    const held: Record<number, number> = {
      [PARAMS.PAN_LINK.id]: 1,
      [channelControl(getModel("URX44V"), "ch1")!.pan]: 20,
      ...Object.fromEntries(sendPans.map((id) => [id, 40])),
    };
    const value = (id: number, y: number): number =>
      id === PARAMS.SAMPLE_RATE.id
        ? 48_000
        : y === 0 && id in held
          ? held[id]
          : unwrittenRead({ paramId: id, x: 0, y });
    const asked = new Map<number, { str: boolean; len: number }>();
    const ask = (str: boolean, id: number, y: number): void => {
      asked.set(id, { str, len: Math.max(asked.get(id)?.len ?? 0, y + 1) });
    };
    const expected = await applySourceState(getModel("URX44V"), defaultPlan("URX44V"), {
      get: async (paramId, x, y) => (ask(false, paramId + x, y), value(paramId + x, y)),
      getStr: async (paramId, x, y) => (ask(true, paramId + x, y), ""),
    });
    expect(expected.errors, "the premise: every address the read asks is answered").toEqual([]);
    const fields = [...asked].map(([id, a]): Field =>
      a.str
        ? { id, typecode: 4, elemSize: 16, values: Array<string>(a.len).fill("") }
        : (() => {
            const values = Array.from({ length: a.len }, (_, y) => value(id, y));
            return { id, typecode: values.some((v) => v > 0x7fffffff) ? 1 : 2, elemSize: 4, values };
          })(),
    );

    const shell = await bootImport(buildUrxf([{ chunk: "CURRENT", block: "CSF_BACKUP", label: "", fields }]));
    $("btn-open-settings").click();
    await vi.waitFor(() => expect(statusText()).toBe(t().status.settingsImported("backup.urxf", expected.applied)), {
      timeout: 15_000,
    });

    shell.answer("pick_save_path", "/tmp/imported.json");
    shell.answer("write_text_file", null);
    $("btn-save").click();
    await vi.waitFor(() => expect(shell.count("write_text_file")).toBe(1), { timeout: 10_000 });
    const { nodeParams, connections } = JSON.parse(
      (shell.args[shell.invokes.indexOf("write_text_file")] as { contents: string }).contents,
    ) as Plan;
    const pan = (to: string): number | undefined =>
      connections.find((c) => c.from === "ch1:out" && c.to === to)?.params?.pan;
    // The premise: the file put the plan in the state a load would have set.
    expect(nodeParams["bus.mix1"]?.panLink).toBe(true);
    expect(pan("bus.stereo:in")).toBe(20);
    expect(pan("bus.mix1:in")).toBe(40);
    expect(deviceWrites(shell)).toBe(0);
  });

  // The file names no model — its header reads "URX" for every variant — so the operator
  // vouches for the one on screen. Declining that confirm must leave the plan alone, and
  // the status has to say the import did not happen.
  it("makes the operator vouch for the model, and abandons the import when declined", SLOW, async () => {
    const shell = await bootImport(sampleUrxf(), false);
    $("btn-open-settings").click();
    await vi.waitFor(() => expect(statusText()).toBe(t().status.canceled), { timeout: 15_000 });
    expect(shell.count("read_binary_file")).toBe(1); // read, then refused — not the reverse

    // WHICH question was asked. This message is the app's only statement that a settings
    // file names no unit and that the model on screen is the operator's to check, and
    // nothing else in the repository pins it — the inventory spec puts the shell's native
    // confirms out of scope, so a version that dropped the model from that sentence would
    // ask the operator to vouch for nothing.
    expect(confirms(shell)).toEqual([t().confirm.importSettings("backup.urxf", "URX44V")]);

    // And that nothing landed. The status line cannot say so — the decline branch writes it
    // itself — and the apply mutates the plan in place without touching the shell, so no
    // command count can see it either. The "?" badge is the witness: it is drawn only from
    // the unread set an import or a readback leaves behind, and the accept case above pins
    // its non-zero side on the same surface.
    const flagged = [...$("graph-host").querySelectorAll("g.node[data-id]")].filter((g) =>
      [...g.querySelectorAll("text")].some((el) => el.textContent === "?"),
    );
    expect(flagged).toHaveLength(0);
    expect(errors(shell)).toEqual([]); // abandoned, not failed
  });

  // With no session up the import settles the plan the way a read does: the edit made before it is
  // no longer in the history.
  it("drops the undo history with no session up, as a read does", SLOW, async () => {
    const shell = await bootImport(sampleUrxf());
    turnOscOn();
    expect(oscFace(), "the premise: the edit landed").toBe("ON");
    selectNode("ch1"); // the press that ends the edit's entry
    await new Promise((r) => setTimeout(r, 0));
    $("btn-open-settings").click();
    await vi.waitFor(() => expect(statusText()).toContain(t().status.settingsPartial(0, 0, 0).split(" ")[0]), {
      timeout: 15_000,
    });
    expect(shell.emit(EDIT_MENU_EVENT, EDIT_UNDO_ID)).toBe(1);
    expect(statusText()).toBe(t().status.nothingToUndo);
  });

  // A dismissed file dialog is not a failure and not a cancel of anything: nothing was
  // asked and nothing happened, so the status line must not move at all.
  it("does nothing when the file dialog is dismissed", SLOW, async () => {
    const shell = await bootImport(sampleUrxf());
    shell.answer("pick_open_path", null);
    const before = statusText();
    $("btn-open-settings").click();
    await invoked(shell, "pick_open_path");
    await new Promise((r) => setTimeout(r, 100));
    expect(statusText()).toBe(before);
    expect(shell.count("read_binary_file")).toBe(0);
  });

  // Reading and parsing share one failure surface, which is why neither entry point
  // carries its own catch. A file that is not a settings file at all is the parser's own
  // typed refusal, and it has to arrive as a localized reason rather than as a raw code.
  it("reports a file that is not a settings file", SLOW, async () => {
    const shell = await bootImport(new Uint8Array(128));
    $("btn-open-settings").click();
    await vi.waitFor(() => expect(dialogs(shell).length).toBeGreaterThan(0), { timeout: 15_000 });
    // Exactly one dialog, and it REPORTED rather than asked: the six `error.urxf` reasons
    // share one surface, so naming the reason is what keeps this case distinct from the
    // one below rather than both passing on "some dialog appeared".
    expect(dialogs(shell)).toHaveLength(1);
    expect(errors(shell)).toEqual([t().status.settingsError(t().error.urxf.notUrxf)]);
  });

  // A well-formed file carrying only stored scenes. CURRENT is the unit's live settings and
  // the only chunk with a place in a plan — a scene's values have nowhere to go — so this
  // is a distinct refusal from "not a settings file", reached through the same surface.
  it("reports a settings file with no CURRENT chunk", SLOW, async () => {
    const shell = await bootImport(buildUrxf([{ chunk: "SCENE", block: "SCENE", label: "My Data 1", fields: [] }]));
    $("btn-open-settings").click();
    await vi.waitFor(() => expect(dialogs(shell).length).toBeGreaterThan(0), { timeout: 15_000 });
    expect(statusText()).toBe(""); // showError cleared the line rather than leaving progress on it
    expect(shell.count("vd_connect")).toBe(0);
    // The reason, not just a refusal: collapsing the six `error.urxf` messages into one,
    // or mapping this file onto `notUrxf`, would leave both cases green.
    expect(errors(shell)).toEqual([t().status.settingsError(t().error.urxf.noCurrent)]);
  });

  // During a session the import is an edit: the menu entry stays open, and what the file
  // carries goes to the unit through the session's own flush.
  it("keeps the import open while a live session is up", SLOW, async () => {
    await bootImport(sampleUrxf());
    expect($<HTMLButtonElement>("btn-open-settings").disabled).toBe(false);

    $("btn-live").click();
    await vi.waitFor(() => expect(live().getAttribute("aria-checked")).toBe("true"), { timeout: 25_000 });
    expect($<HTMLButtonElement>("btn-open-settings").disabled).toBe(false);
  });

  // During a session the import is an edit. A file that changes how the unit is clocked is asked
  // about before anything is imported, and imports nothing when the operator declines or the
  // microSD recorder holds a file.
  describe("during a live session", () => {
    const RATE = PARAMS.SAMPLE_RATE.id;
    const FOLLOW = PARAMS.FOLLOW_USB.id;
    const COUNT = PARAMS.SD_REC_TRACK_COUNT.id;
    const unit = (followUsb: boolean, rate = 48_000, playback = 0, tracks?: number): Record<string, number> => ({
      [`${FOLLOW}/0/0`]: followUsb ? 1 : 0,
      [`${RATE}/0/0`]: rate,
      [`${PARAMS.SD_PLAYBACK.id}/0/0`]: playback,
      ...(tracks === undefined ? {} : { [`${COUNT}/0/0`]: tracks / 2 }),
    });
    const file = (followUsb: boolean, rate: number, tracks?: number): Uint8Array =>
      buildUrxf([
        {
          chunk: "CURRENT",
          block: "CSF_BACKUP",
          label: "",
          fields: [
            ...CURRENT_FIELDS,
            { id: RATE, typecode: 2, elemSize: 4, values: [rate] },
            { id: FOLLOW, typecode: 1, elemSize: 1, values: [followUsb ? 1 : 0] },
            ...(tracks === undefined
              ? []
              : [{ id: COUNT, typecode: 1, elemSize: 1, values: [tracks / 2] } satisfies Field]),
          ],
        },
      ]);
    /** The recorder's Track Count and the rate the plan on screen holds, read back through a save. */
    const savedRecorder = async (shell: TauriShell): Promise<{ tracks: number | undefined; rate: number }> => {
      shell.answer("pick_save_path", "/tmp/imported.json");
      shell.answer("write_text_file", null);
      const before = shell.count("write_text_file");
      $("btn-save").click();
      await vi.waitFor(() => expect(shell.count("write_text_file")).toBe(before + 1), { timeout: 10_000 });
      const saved: Plan = JSON.parse(
        (shell.args[shell.invokes.lastIndexOf("write_text_file")] as { contents: string }).contents,
      );
      return { tracks: saved.nodeParams["out.sdrec"]?.sdRecTrackCount, rate: saved.sampleRate };
    };
    /** The unit `seed`, the import armed with `bytes`, a session up — under the Scene only device
     *  scope where `scene` — and every confirm answered by `answer`. The unit accepts and does not
     *  keep a write `ignoreWrite` names. */
    const liveImport = async (
      bytes: Uint8Array,
      seed: Record<string, number>,
      answer: (message: string) => string | Promise<string> = () => "Ok",
      scene = false,
      ignoreWrite?: (a: Record<string, unknown>) => boolean,
      alsoMoves?: (a: Record<string, unknown>, held: Map<string, number>) => void,
      /** A write it names lands only once the promise it hands back settles. */
      holdWrite?: (a: Record<string, unknown>) => Promise<void> | undefined,
      /** A read it names is answered only once the promise it hands back settles, with what the
       *  unit holds then. */
      holdRead?: (a: Record<string, unknown>) => Promise<void> | undefined,
    ): Promise<TauriShell> => {
      const commands = deviceCommands(
        {
          pick_open_path: PATH,
          read_binary_file: () => bytes.buffer,
          pick_save_path: null,
          "plugin:dialog|message": (a: Record<string, unknown>) =>
            a.buttons === "OkCancel" ? answer(String(a.message ?? "")) : "Ok",
        },
        seed,
        ignoreWrite,
        alsoMoves,
      );
      const set = commands.vd_set as (a: Record<string, unknown>) => unknown;
      if (holdWrite) commands.vd_set = (a: Record<string, unknown>) => holdWrite(a)?.then(() => set(a)) ?? set(a);
      const get = commands.vd_get as (a: Record<string, unknown>) => unknown;
      if (holdRead) commands.vd_get = (a: Record<string, unknown>) => holdRead(a)?.then(() => get(a)) ?? get(a);
      const shell = (await bootApp({
        ...(scene ? { seed: { "urx-settings": JSON.stringify({ deviceScope: "scene" }) } } : {}),
        experimental: true,
        tauri: commands,
      }))!;
      await vi.waitFor(() => expect($("btn-open-settings").hidden).toBe(false), { timeout: 10_000 });
      $("btn-live").click();
      await vi.waitFor(() => expect(live().getAttribute("aria-checked")).toBe("true"), { timeout: 25_000 });
      return shell;
    };
    /** The values written to `paramId` from invoke `from` on, in order. */
    // Whichever way a write went, `vd_set` or through the control package (`deviceWriteAt`).
    const written = (shell: TauriShell, paramId: number, from: number): number[] =>
      shell.invokes.flatMap((_, i) => {
        const w = i >= from ? deviceWriteAt(shell, i) : null;
        return w && w.paramId === paramId ? [w.value] : [];
      });
    const importNow = async (shell: TauriShell): Promise<number> => {
      const from = shell.invokes.length;
      expect(shell.emit("tauri://drag-drop", { paths: [PATH] })).toBe(1);
      await vi.waitFor(() =>
        expect(confirms(shell)).toContain(t().confirm.importSettingsLive("backup.urxf", "URX44V")),
      );
      return from;
    };
    const imported = (): Promise<void> =>
      vi.waitFor(() => expect(statusText()).toContain(t().status.settingsPartial(0, 0, 0).split(" ")[0]), {
        timeout: 15_000,
      });
    const reclock = t().confirm.reclock(formatRate(48_000), formatRate(96_000));

    it("asks about another rate with Follow USB off on both, and writes it once agreed", SLOW, async () => {
      const shell = await liveImport(file(false, 96_000), unit(false));
      const from = await importNow(shell);
      await imported();
      expect(
        confirms(shell).some((m) => m.startsWith(reclock)),
        "asked as a rate chosen in the app",
      ).toBe(true);
      await vi.waitFor(() => expect(written(shell, RATE, from)).toContain(96_000), { timeout: 15_000 });
      expect(written(shell, FOLLOW, from), "Follow USB is the file's already").toEqual([]);
    });

    // With Follow USB on at the unit — the file's own, or turned on by the import — the unit takes its clock from the
    // computer and the control package refuses a rate written then: the import imports the rest, writes no rate,
    // asks nothing about one, and says so.
    it.each([
      ["on on both", true],
      ["turned on by the file", false],
    ])("writes no other rate with Follow USB %s, and says so", SLOW, async (_, unitFollow) => {
      const shell = await liveImport(file(true, 96_000), unit(unitFollow));
      const from = await importNow(shell);
      await vi.waitFor(() => expect(statusText()).toContain(t().status.settingsRateFollowUsb), { timeout: 15_000 });
      expect(
        confirms(shell).some((m) => m.startsWith(reclock)),
        "nothing asks about a rate that is not written",
      ).toBe(false);
      // The rest of the file goes to the unit in the import's flush.
      await vi.waitFor(
        () =>
          expect(
            shell.invokes.some(
              (_, i) => i >= from && deviceWriteAt(shell, i) !== null && deviceWriteAt(shell, i)?.paramId !== FOLLOW,
            ),
            "the import's flush",
          ).toBe(true),
        { timeout: 15_000 },
      );
      expect(written(shell, RATE, from)).toEqual([]);
      expect(written(shell, FOLLOW, from)).toEqual(unitFollow ? [] : [1]);
      expect($<HTMLSelectElement>("rate-picker").value).toBe("48000");
      expect(live().getAttribute("aria-checked"), "the session goes on").toBe("true");
    });

    // Follow USB turned on at the unit while the re-clock confirm is up: what the confirm agreed to was asked with it
    // off, and a rate written now is one the control package refuses. The import keeps the unit's rate, as one made
    // under Follow USB on does, says so, and the session goes on.
    it("keeps the rate when Follow USB comes on behind the re-clock confirm", SLOW, async () => {
      let shell: TauriShell | undefined;
      shell = await liveImport(file(false, 96_000), unit(false), async (message) => {
        if (shell && message.startsWith(reclock)) {
          notifyChannel(shell).onmessage([{ param_id: FOLLOW, x: 0, y: 0, value: 1 }]);
          await shell.delivered();
        }
        return "Ok";
      });
      const from = await importNow(shell);
      await vi.waitFor(() => expect(statusText()).toContain(t().status.settingsRateFollowUsb), { timeout: 15_000 });
      expect(
        confirms(shell).some((m) => m.startsWith(reclock)),
        "the premise: the re-clock was asked",
      ).toBe(true);
      expect(written(shell, RATE, from)).toEqual([]);
      expect($<HTMLSelectElement>("rate-picker").value).toBe("48000");
      expect(live().getAttribute("aria-checked"), "the session goes on").toBe("true");
    });

    // A rate the unit does not run at is not the file's rate: nothing asks about re-clocking to
    // it and nothing writes it.
    it("neither asks about nor writes a rate the unit does not run at", SLOW, async () => {
      const shell = await liveImport(file(false, 32_000), unit(false));
      const from = await importNow(shell);
      await imported();
      expect(
        confirms(shell).filter((m) => m.startsWith(t().confirm.reclock(formatRate(48_000), formatRate(32_000)))),
        "asked about a rate the unit does not run at",
      ).toEqual([]);
      expect(written(shell, RATE, from)).not.toContain(32_000);
      expect($<HTMLSelectElement>("rate-picker").value).toBe("48000");
    });

    it("imports nothing when the operator declines the re-clock", SLOW, async () => {
      const shell = await liveImport(file(false, 96_000), unit(false), (m) =>
        m.startsWith(reclock) ? "Cancel" : "Ok",
      );
      const from = await importNow(shell);
      await vi.waitFor(() => expect(statusText()).toBe(t().status.canceled), { timeout: 15_000 });
      expect(
        shell.invokes.slice(from).filter((_, i) => deviceWriteAt(shell, from + i) !== null),
        "nothing was written",
      ).toEqual([]);
      expect($<HTMLSelectElement>("rate-picker").value).toBe("48000");
    });

    it.each([
      ["another rate", false, 96_000],
      ["Follow USB turned on", true, 48_000],
    ])("imports nothing for %s while the microSD recorder is recording", SLOW, async (_, fileFollow, rate) => {
      const shell = await liveImport(file(fileFollow, rate), unit(false, 48_000, 3));
      const from = await importNow(shell);
      await vi.waitFor(() => expect(errors(shell)).toContain(t().error.settingsClockDuringRecording), {
        timeout: 15_000,
      });
      expect(
        shell.invokes.slice(from).filter((_, i) => deviceWriteAt(shell, from + i) !== null),
        "nothing was written",
      ).toEqual([]);
    });

    it("turns Follow USB on as the toolbar does, before the rest is written", SLOW, async () => {
      const shell = await liveImport(file(true, 48_000), unit(false));
      const from = await importNow(shell);
      await imported();
      expect(
        confirms(shell).some((m) => m.startsWith(t().confirm.followUsbOn)),
        "asked as the toolbar asks",
      ).toBe(true);
      expect(written(shell, FOLLOW, from)).toEqual([1]);
      const sets = shell.invokes.map((_, i) => (i >= from && deviceWriteAt(shell, i) ? i : -1)).filter((i) => i >= 0);
      expect(deviceWriteAt(shell, sets[0]!)?.paramId, "Follow USB goes first").toBe(FOLLOW);
    });

    // A Follow USB write that fails ends the session with the error, and the file is not imported.
    it("imports nothing when the Follow USB write fails, and ends the session with the error", SLOW, async () => {
      const shell = await liveImport(file(true, 48_000), unit(false));
      shell.failOnce("vd_set", new Error(`broker-rejected: ${PARAMS.FOLLOW_USB.id}:0:0 response_code 400`));
      await importNow(shell);
      await vi.waitFor(
        () =>
          expect(errors(shell)).toEqual([
            t().status.liveError(t().error.shell.brokerRejected(`${PARAMS.FOLLOW_USB.id}:0:0 response_code 400`)),
          ]),
        {
          timeout: 15_000,
        },
      );
      expect(live().getAttribute("aria-checked")).toBe("false");
      // The "?" badge is drawn from the unread set an import leaves, and this file leaves one.
      const flagged = [...$("graph-host").querySelectorAll("g.node[data-id]")].filter((g) =>
        [...g.querySelectorAll("text")].some((el) => el.textContent === "?"),
      );
      expect(flagged).toHaveLength(0);
    });

    it.each([
      ["agrees", "Ok", [0]],
      ["declines", "Cancel", []],
    ])(
      "asks about turning Follow USB off at the same rate, and writes it where the operator %s",
      SLOW,
      async (_, reply, follow) => {
        const off = t().confirm.followUsbOffImport(formatRate(48_000));
        const shell = await liveImport(file(false, 48_000), unit(true), (m) => (m === off ? reply : "Ok"));
        const from = await importNow(shell);
        await vi.waitFor(() => expect(confirms(shell)).toContain(off), { timeout: 15_000 });
        if (reply === "Ok") await imported();
        else await vi.waitFor(() => expect(statusText()).toBe(t().status.canceled), { timeout: 15_000 });
        expect(written(shell, FOLLOW, from)).toEqual(follow);
      },
    );

    it("turns Follow USB off before writing the file's other rate", SLOW, async () => {
      const shell = await liveImport(file(false, 96_000), unit(true));
      const from = await importNow(shell);
      await imported();
      expect(
        confirms(shell).some((m) => m.startsWith(reclock)),
        "asked about the rate",
      ).toBe(true);
      await vi.waitFor(() => expect(written(shell, RATE, from)).toContain(96_000), { timeout: 15_000 });
      const first = (id: number): number =>
        shell.invokes.findIndex((_, i) => i >= from && deviceWriteAt(shell, i)?.paramId === id);
      expect(first(FOLLOW), "Follow USB is off first").toBeLessThan(first(RATE));
    });

    it("keeps the rate under the Scene only device scope, asking nothing about it", SLOW, async () => {
      const shell = await liveImport(file(false, 96_000), unit(false), () => "Ok", true);
      const from = await importNow(shell);
      await vi.waitFor(() => expect(statusText()).toContain(t().status.settingsRateKept(formatRate(48_000))), {
        timeout: 15_000,
      });
      expect(confirms(shell).some((m) => m.startsWith(reclock))).toBe(false);
      // A rate the session took would lead the flush that writes the rest.
      await vi.waitFor(
        () =>
          expect(
            shell.invokes.some((_, i) => i >= from && deviceWriteAt(shell, i) !== null),
            "the import's flush",
          ).toBe(true),
        { timeout: 15_000 },
      );
      expect(written(shell, RATE, from)).toEqual([]);
    });

    // The unit keeps its own Track Count through an import, since nothing writes it, so the plan
    // keeps the one the session read: whatever the file's, at the rate the unit runs, and under a
    // rate the import takes at what that rate leaves of it, as the unit does.
    it.each([
      ["the same rate, fewer tracks", 48_000, 8, 2, 8],
      ["the same rate, more tracks", 48_000, 2, 8, 2],
      ["another rate, agreed, that lowers the unit's", 96_000, 16, 4, 8],
    ])("keeps the unit's Track Count for a file with %s", SLOW, async (_, fileRate, unitTracks, fileTracks, kept) => {
      const shell = await liveImport(file(false, fileRate, fileTracks), unit(false, 48_000, 0, unitTracks));
      const from = await importNow(shell);
      await imported();
      await importDone(shell);
      if (fileRate !== 48_000)
        await vi.waitFor(() => expect(written(shell, RATE, from)).toContain(fileRate), { timeout: 15_000 });
      expect(await savedRecorder(shell)).toEqual({ tracks: kept, rate: fileRate });
      if (fileRate === 48_000) {
        for (const [step, done] of [
          [EDIT_UNDO_ID, t().status.undone],
          [EDIT_REDO_ID, t().status.redone],
        ] as const) {
          await editMenu(shell, step);
          expect(statusText()).toBe(done);
          expect(await savedRecorder(shell), `after ${step}`).toEqual({ tracks: kept, rate: fileRate });
        }
      }
      expect(written(shell, COUNT, from), "nothing writes the Track Count").toEqual([]);
    });

    // A count the file carries wrong is reported as it is outside a session — one failure and one node not read more
    // than the same file carrying a count the unit has — and the plan keeps the unit's.
    it.each([
      ["a count the unit has", 8, 0],
      ["0 tracks", 0, 1],
    ])("reports a Track Count the file carries wrong, keeping the unit's: %s", SLOW, async (_, fileTracks, more) => {
      const shell = await liveImport(file(false, 48_000, fileTracks), unit(false, 48_000, 0, 16));
      await importNow(shell);
      await imported();
      await importDone(shell);
      const [, failed, unread] = /(\d+) failed, (\d+) nodes? not read/.exec(statusText()) ?? [];
      // What the same file carrying 8 tracks reports, read off its own run: the file's other fields.
      expect([Number(failed) - more, Number(unread) - more]).toEqual([152, 50]);
      expect(await savedRecorder(shell)).toEqual({ tracks: 16, rate: 48_000 });
    });

    // Under the Scene only device scope the rate is the unit's as well, so a file's rate that
    // would lower the Track Count does not lower it, whatever the file says about the count.
    it.each([
      ["two tracks", 2],
      ["no Track Count", undefined],
      ["more tracks than its rate carries", 16],
    ])("keeps the rate and the Track Count under Scene only for a file with %s", SLOW, async (_, fileTracks) => {
      const shell = await liveImport(file(false, 192_000, fileTracks), unit(false, 48_000, 0, 16), () => "Ok", true);
      const from = await importNow(shell);
      await vi.waitFor(() => expect(statusText()).toContain(t().status.settingsRateKept(formatRate(48_000))), {
        timeout: 15_000,
      });
      await importDone(shell);
      expect(await savedRecorder(shell)).toEqual({ tracks: 16, rate: 48_000 });
      expect(written(shell, RATE, from)).toEqual([]);
    });

    /** The unit's own rule: a rate it moves to lowers its Track Count to that rate's ceiling, and
     *  nothing raises it back. */
    const unitLowersTrackCount = (a: Record<string, unknown>, held: Map<string, number>): void => {
      const at = `${COUNT}/0/0`;
      const pairs = held.get(at);
      if (a.paramId === RATE && pairs !== undefined)
        held.set(at, Math.min(pairs, trackCountCeiling(a.value as number) / 2));
    };
    /** The parameters the app read from invoke `from` on, in order. */
    const readsFrom = (shell: TauriShell, from: number): number[] =>
      shell.invokes.flatMap((_, i) => {
        const r = i >= from ? deviceReadAt(shell, i) : null;
        return r ? [r.paramId] : [];
      });
    /** The Track Count reads the app made from invoke `from` on. */
    const countReads = (shell: TauriShell, from: number): number =>
      readsFrom(shell, from).filter((id) => id === COUNT).length;
    /** Put the plan on `rate` through the picker during the session, and close the entry. */
    const pickLive = async (shell: TauriShell, rate: number): Promise<void> => {
      const from = shell.invokes.length;
      chooseRate(rate);
      await vi.waitFor(() => expect(written(shell, RATE, from)).toContain(rate), { timeout: 15_000 });
      selectNode("ch1"); // the press that ends the edit's entry
    };
    /** Undo or redo a rate during the session, then wait for the Track Count read that follows
     *  it once the session's writes have settled, and for the plan to hold `expected`. */
    const stepAndReread = async (
      shell: TauriShell,
      step: string,
      expected: { tracks: number; rate: number },
    ): Promise<void> => {
      const at = await editMenu(shell, step);
      await vi.waitFor(() => expect(countReads(shell, at)).toBeGreaterThan(0), { timeout: 15_000 });
      await vi.waitFor(async () => expect(await savedRecorder(shell), `after ${step}`).toEqual(expected), {
        timeout: 15_000,
      });
    };

    // The unit lowers its Track Count to a rate's ceiling and never raises it back, so undoing a
    // rate that lowered it during the session leaves the plan at the count the unit kept — the
    // rate an import took and the one the picker took alike — and redoing it keeps that too.
    it.each([
      ["an import", true],
      ["the rate picker", false],
    ])("keeps the Track Count a rate lowered when %s's rate is undone and redone", SLOW, async (_, imports) => {
      const shell = await liveImport(
        file(false, 96_000),
        unit(false, 48_000, 0, 16),
        () => "Ok",
        false,
        undefined,
        unitLowersTrackCount,
      );
      if (imports) {
        const from = await importNow(shell);
        await importDone(shell);
        await vi.waitFor(() => expect(written(shell, RATE, from)).toContain(96_000), { timeout: 15_000 });
      } else await pickLive(shell, 96_000);
      expect(await savedRecorder(shell)).toEqual({ tracks: 8, rate: 96_000 });
      await stepAndReread(shell, EDIT_UNDO_ID, { tracks: 8, rate: 48_000 });
      await stepAndReread(shell, EDIT_REDO_ID, { tracks: 8, rate: 96_000 });
    });

    // What the plan holds after such an undo is read from the unit, not predicted. Undone before
    // the session sent it — the flush ahead of it still holding the link — the rate never reached
    // the unit, which still runs at 48 kHz with 16 tracks, and so the plan holds 16 again.
    //
    // Redone, the rate goes out, and the unit acks it before it runs at it: here it re-clocks, and
    // lowers its count, 110 ms after the ack, announcing both then. The count is read once the
    // unit has announced the rate, so the plan takes the 8 it lands on, not the 16 a read
    // straight after the ack would still be answered.
    //
    // And a rate chosen while the read waits for an announcement is the one the count then
    // follows: with that rate's write held, nothing reads the count, and once the unit has
    // re-clocked to it the plan holds the 2 tracks it left.
    it.each([
      ["undoing a rate the session had not sent", "undo"],
      ["redoing it once the unit has announced the rate", "redo"],
      ["choosing another rate while the read waits", "next"],
    ] as const)("reads the unit's Track Count after %s", SLOW, async (_, then) => {
      const redoes = then !== "undo";
      let release = (): void => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let holding = false;
      let releaseNext = (): void => {};
      const heldNext = new Promise<void>((resolve) => (releaseNext = resolve));
      // Where the invokes stood when the next rate's write reached the unit and was held.
      let nextHeldAt = -1;
      let shell!: TauriShell;
      // Where the invokes stood when the unit announced the rate it re-clocked to.
      let announcedAt = -1;
      let running = 48_000;
      const reclocksLate = (a: Record<string, unknown>, unitHolds: Map<string, number>): void => {
        if (a.paramId !== RATE) return;
        const target = a.value as number;
        unitHolds.set(`${RATE}/0/0`, running); // acked, and not running at it yet
        setTimeout(() => {
          running = target;
          unitHolds.set(`${RATE}/0/0`, target);
          unitLowersTrackCount(a, unitHolds);
          announcedAt = shell.invokes.length;
          notifyChannel(shell).onmessage([
            { param_id: RATE, x: 0, y: 0, value: target },
            { param_id: COUNT, x: 0, y: 0, value: unitHolds.get(`${COUNT}/0/0`)! },
          ]);
        }, 110);
      };
      shell = await liveImport(
        file(false, 48_000),
        unit(false, 48_000, 0, 16),
        () => "Ok",
        false,
        undefined,
        redoes ? reclocksLate : unitLowersTrackCount,
        (a) => {
          if (holding && a.paramId === OSC) return held;
          if (then === "next" && a.paramId === RATE && a.value === 192_000) {
            nextHeldAt = shell.invokes.length;
            return heldNext;
          }
          return undefined;
        },
      );
      try {
        holding = true;
        const from = shell.invokes.length;
        turnOscOn(); // its flush holds the link while the rate is chosen and undone
        await vi.waitFor(() => expect(written(shell, OSC, from)).toEqual([1]), { timeout: 15_000 });
        chooseRate(96_000);
        await vi.waitFor(() => expect($<HTMLSelectElement>("rate-picker").value).toBe("96000"), { timeout: 15_000 });
        selectNode("ch1"); // the press that ends the edit's entry
        await editMenu(shell, EDIT_UNDO_ID);
        await vi.waitFor(() => expect($<HTMLSelectElement>("rate-picker").value).toBe("48000"), { timeout: 15_000 });
        // The read waits for the session's writes; a CUE press, which never did, still goes out.
        const cueFrom = shell.invokes.length;
        selectNode("ch1");
        [...paramRow(t().inspector.cue).querySelectorAll<HTMLButtonElement>("button")]
          .find((b) => b.textContent === t().inspector.on)!
          .click();
        await vi.waitFor(() => expect(written(shell, PARAMS.CUE_MONO.id, cueFrom)).toEqual([1]), { timeout: 15_000 });
        const released = shell.invokes.length;
        release();
        if (then === "next") {
          // Once the held flush has ended, the read waits for an announcement the 48 kHz never
          // makes, and the next rate is chosen inside that wait.
          await synced();
          chooseRate(192_000);
          await vi.waitFor(() => expect(nextHeldAt).toBeGreaterThan(-1), { timeout: 15_000 });
          // An absence over the whole of that wait's bound, and past it.
          await new Promise((resolve) => setTimeout(resolve, SETTLE_TIMEOUT_MS + 100));
          expect(countReads(shell, nextHeldAt), "a read while the next rate's write is held").toBe(0);
          releaseNext();
          await vi.waitFor(() => expect(announcedAt).toBeGreaterThan(-1), { timeout: 15_000 });
          await vi.waitFor(async () => expect(await savedRecorder(shell)).toEqual({ tracks: 2, rate: 192_000 }), {
            timeout: 15_000,
          });
          return;
        }
        await vi.waitFor(() => expect(countReads(shell, released)).toBeGreaterThan(0), { timeout: 15_000 });
        // The count is read on its own once the session's writes settle, not by the full
        // reconcile follow runs after the link has been quiet a while, which reads it as well.
        const reads = readsFrom(shell, released);
        expect(reads.slice(0, reads.indexOf(COUNT)), "read before the Track Count").not.toContain(PARAMS.CH_FADER.id);
        await vi.waitFor(async () => expect(await savedRecorder(shell)).toEqual({ tracks: 16, rate: 48_000 }), {
          timeout: 15_000,
        });
        expect(written(shell, RATE, from), "the rate never went out").toEqual([]);
        if (redoes) {
          const at = await editMenu(shell, EDIT_REDO_ID);
          await vi.waitFor(() => expect(written(shell, RATE, at)).toEqual([96_000]), { timeout: 15_000 });
          await vi.waitFor(() => expect(announcedAt).toBeGreaterThan(-1), { timeout: 15_000 });
          await vi.waitFor(async () => expect(await savedRecorder(shell)).toEqual({ tracks: 8, rate: 96_000 }), {
            timeout: 15_000,
          });
          // From the rate's write on: the confirm ahead of it reads the count as well, for the drop it names.
          const sentAt = shell.invokes.findIndex((_, i) => i >= at && deviceWriteAt(shell, i)?.paramId === RATE);
          const firstRead = shell.invokes.findIndex((_, i) => i > sentAt && deviceReadAt(shell, i)?.paramId === COUNT);
          expect(firstRead, "the count is read after the unit announced the rate").toBeGreaterThanOrEqual(announcedAt);
        }
      } finally {
        release(); // a case that fails part-way does not leave the next one a held write
        releaseNext();
      }
    });

    // And a move on the unit's own panel while that read waits: the read of the unit the move
    // schedules waits for the count to be taken, as it waits for a flush. Run first, it would
    // bring the unit's count in beside the move as a change the unit made, and drop the undo
    // and redo history.
    it("keeps the history when the unit's panel moves while the Track Count read waits", SLOW, async () => {
      let releaseOsc = (): void => {};
      const oscHeld = new Promise<void>((resolve) => (releaseOsc = resolve));
      let holdingOsc = false;
      let releaseCount = (): void => {};
      const countHeld = new Promise<void>((resolve) => (releaseCount = resolve));
      let holdingCount = false;
      // Where the invokes stood when the count read reached the unit and was held.
      let countHeldAt = -1;
      let unitHolds: Map<string, number> | undefined;
      let shell!: TauriShell;
      shell = await liveImport(
        file(false, 48_000),
        unit(false, 48_000, 0, 16),
        () => "Ok",
        false,
        undefined,
        (a, held) => {
          unitHolds = held;
          unitLowersTrackCount(a, held);
        },
        (a) => (holdingOsc && a.paramId === OSC ? oscHeld : undefined),
        (a) => {
          if (!holdingCount || a.paramId !== COUNT) return undefined;
          holdingCount = false;
          countHeldAt = shell.invokes.length;
          return countHeld;
        },
      );
      try {
        holdingOsc = true;
        const from = shell.invokes.length;
        turnOscOn(); // its flush holds the link while the rate is chosen and undone
        await vi.waitFor(() => expect(written(shell, OSC, from)).toEqual([1]), { timeout: 15_000 });
        chooseRate(96_000);
        await vi.waitFor(() => expect($<HTMLSelectElement>("rate-picker").value).toBe("96000"), { timeout: 15_000 });
        selectNode("ch1"); // the press that ends the edit's entry
        await editMenu(shell, EDIT_UNDO_ID);
        await vi.waitFor(() => expect($<HTMLSelectElement>("rate-picker").value).toBe("48000"), { timeout: 15_000 });
        holdingCount = true;
        releaseOsc();
        await vi.waitFor(() => expect(countHeldAt).toBeGreaterThan(-1), { timeout: 15_000 });
        // CH 1's fader moved on the unit: taken as it arrives, and read again by the read of the
        // whole unit the quiet after it schedules.
        const moved = shell.invokes.length;
        unitHolds!.set(`${PARAMS.CH_FADER.id}/0/0`, levelToVd(-10));
        notifyChannel(shell).onmessage([{ param_id: PARAMS.CH_FADER.id, x: 0, y: 0, value: levelToVd(-10) }]);
        await shell.delivered();
        // An absence over the delay of that read, and past it. The unit-state reads the SIM view
        // takes go on beside it; the fader and the count are the plan's, and that read's.
        await new Promise((resolve) => setTimeout(resolve, IDLE_FULL_MS * 2));
        expect(
          readsFrom(shell, moved).filter((id) => id === PARAMS.CH_FADER.id || id === COUNT),
          "a read of the unit while the Track Count read waits",
        ).toEqual([]);
        const released = shell.invokes.length;
        releaseCount();
        await vi.waitFor(async () => expect(await savedRecorder(shell)).toEqual({ tracks: 16, rate: 48_000 }), {
          timeout: 15_000,
        });
        // The read the move scheduled is kept, not dropped: it runs once the count is taken.
        await vi.waitFor(() => expect(readsFrom(shell, released)).toContain(PARAMS.CH_FADER.id), { timeout: 15_000 });
        const at = await editMenu(shell, EDIT_REDO_ID);
        expect(statusText()).not.toBe(t().status.nothingToRedo);
        await vi.waitFor(() => expect(written(shell, RATE, at)).toEqual([96_000]), { timeout: 15_000 });
        await vi.waitFor(async () => expect(await savedRecorder(shell)).toEqual({ tracks: 8, rate: 96_000 }), {
          timeout: 15_000,
        });
      } finally {
        releaseOsc(); // a case that fails part-way does not leave the next one a held write or read
        releaseCount();
      }
    });

    // A Track Count read that fails says so, and the reads of the unit that waited for it go on.
    it("reports a Track Count read after an undo that fails, and follows the unit again", SLOW, async () => {
      // Set once the undo's re-clock confirm has been answered: the read that names its drop
      // ahead of it reads the count as well.
      let armed = false;
      let failing = false;
      let unitHolds: Map<string, number> | undefined;
      const shell = await liveImport(
        file(false, 48_000),
        unit(false, 48_000, 0, 16),
        () => {
          failing = armed;
          return "Ok";
        },
        false,
        undefined,
        (a, held) => {
          unitHolds = held;
          unitLowersTrackCount(a, held);
        },
        undefined,
        (a) => {
          if (!failing || a.paramId !== COUNT) return undefined;
          failing = false;
          return Promise.reject(new Error("refused"));
        },
      );
      await pickLive(shell, 96_000);
      armed = true;
      await editMenu(shell, EDIT_UNDO_ID);
      await vi.waitFor(
        () =>
          expect(errors(shell)).toContain(t().error.trackCountRereadAfterHistory(t().error.followReadIncomplete(1))),
        { timeout: 15_000 },
      );
      // CH 1's fader moved on the unit after it: the read of the whole unit the quiet after it
      // schedules runs.
      const moved = shell.invokes.length;
      unitHolds!.set(`${PARAMS.CH_FADER.id}/0/0`, levelToVd(-10));
      notifyChannel(shell).onmessage([{ param_id: PARAMS.CH_FADER.id, x: 0, y: 0, value: levelToVd(-10) }]);
      await shell.delivered();
      await vi.waitFor(() => expect(readsFrom(shell, moved)).toContain(PARAMS.CH_FADER.id), { timeout: 15_000 });
    });

    // A Track Count read after an undo that fails says so, and names the undo rather than a write:
    // here the session had not sent the rate the undo took back, so no rate went out at all. The
    // unit holds a count the read refuses, as it does after a write outside the count's range.
    it("reports a failed Track Count read after undoing a rate the session had not sent", SLOW, async () => {
      let release = (): void => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let holding = false;
      const shell = await liveImport(
        file(false, 48_000),
        unit(false, 48_000, 0, 16),
        () => "Ok",
        false,
        undefined,
        (a, unitHolds) => {
          if (a.paramId === OSC && holding) unitHolds.set(`${COUNT}/0/0`, 0);
        },
        (a) => (holding && a.paramId === OSC ? held : undefined),
      );
      try {
        holding = true;
        const from = shell.invokes.length;
        turnOscOn(); // its flush holds the link while the rate is chosen and undone
        await vi.waitFor(() => expect(written(shell, OSC, from)).toEqual([1]), { timeout: 15_000 });
        chooseRate(96_000);
        await vi.waitFor(() => expect($<HTMLSelectElement>("rate-picker").value).toBe("96000"), { timeout: 15_000 });
        selectNode("ch1"); // the press that ends the edit's entry
        await editMenu(shell, EDIT_UNDO_ID);
        await vi.waitFor(() => expect($<HTMLSelectElement>("rate-picker").value).toBe("48000"), { timeout: 15_000 });
        const released = shell.invokes.length;
        release();
        await vi.waitFor(() => expect(countReads(shell, released)).toBeGreaterThan(0), { timeout: 15_000 });
        await vi.waitFor(
          () =>
            expect(errors(shell)).toContain(t().error.trackCountRereadAfterHistory(t().error.followReadIncomplete(1))),
          { timeout: 15_000 },
        );
        expect(written(shell, RATE, from), "the rate never went out").toEqual([]);
      } finally {
        release(); // a case that fails part-way does not leave the next one a held write
      }
    });

    // What stays the unit's is still read from the file, so a value the file carries wrong or not
    // at all is reported as it is outside a session, though the plan keeps the unit's either way.
    it.each([
      ["a rate the unit does not run at, under Scene only", () => file(false, 32_000, 4), true, "sample rate:"],
      [
        "no rate, under Scene only",
        () =>
          buildUrxf([
            {
              chunk: "CURRENT",
              block: "CSF_BACKUP",
              label: "",
              fields: [...CURRENT_FIELDS, { id: FOLLOW, typecode: 1, elemSize: 1, values: [0] }],
            },
          ]),
        true,
        "sample rate:",
      ],
      ["no Track Count", () => file(false, 48_000), false, "SD Rec track count:"],
    ])("reports a file with %s", SLOW, async (_, bytes, scene, reported) => {
      const shell = await liveImport(bytes(), unit(false, 48_000, 0, 16), () => "Ok", scene);
      shell.answer("pick_save_path", "/tmp/import-errors.md");
      shell.answer("write_text_file", null);
      const before = shell.count("write_text_file");
      const from = await importNow(shell);
      await vi.waitFor(() => expect(shell.count("write_text_file")).toBe(before + 1), { timeout: 15_000 });
      const report = (shell.args[shell.invokes.lastIndexOf("write_text_file")] as { contents: string }).contents;
      expect(report).toContain(reported);
      expect(written(shell, RATE, from)).toEqual([]);
      expect(await savedRecorder(shell)).toEqual({ tracks: 16, rate: 48_000 });
    });

    /** Undo or redo from the Edit menu, pressed again while a follow read in flight refuses it —
     *  a refused press is left where it was, so the next one is the same press. The invoke the
     *  press that went through started from. */
    const editMenu = async (shell: TauriShell, id: string): Promise<number> => {
      let from = 0;
      await vi.waitFor(
        () => {
          from = shell.invokes.length;
          expect(shell.emit(EDIT_MENU_EVENT, id)).toBe(1);
          expect(statusText()).not.toBe(t().status.undoDeviceBusy);
        },
        { timeout: 15_000, interval: 50 },
      );
      return from;
    };
    /** The flush carrying the last edit has ended: it writes how many commands it sent. */
    const synced = (): Promise<void> =>
      vi.waitFor(() => expect(syncCountFor(statusText(), t().status.liveSynced)).not.toBeNaN(), { timeout: 15_000 });
    /** The import has run to its end: its last step offers to save the report of what the file
     *  did not carry. */
    const importDone = (shell: TauriShell): Promise<void> => invoked(shell, "pick_save_path");
    // The file moves CH 1's input source off the jack the unit holds, and carries nothing else.
    const SOURCE = PARAMS.INPUT_SOURCE.id;
    const OSC = PARAMS.OSC_ON.id;
    const sourceFile = (): Uint8Array =>
      buildUrxf([
        {
          chunk: "CURRENT",
          block: "CSF_BACKUP",
          label: "",
          fields: [{ id: SOURCE, typecode: 1, elemSize: 4, values: [0x80000100] }],
        },
      ]);
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

    // The import is one undo step: its undo and redo reach the unit through the session, and the
    // edit made before it stays in the history behind it.
    it("is one undo step the session writes, with the history before it kept", SLOW, async () => {
      const shell = await liveImport(sourceFile(), unit(false));
      turnOscOn();
      selectNode("ch1"); // the press that ends the edit's entry
      await tick();
      await vi.waitFor(() => expect(written(shell, OSC, 0)).toEqual([1]), { timeout: 15_000 });
      const from = await importNow(shell);
      await importDone(shell);
      await vi.waitFor(() => expect(written(shell, SOURCE, from)).toEqual([256]), { timeout: 15_000 });

      let at = await editMenu(shell, EDIT_UNDO_ID);
      expect(statusText()).toBe(t().status.undone);
      await synced();
      expect({ source: written(shell, SOURCE, at), osc: written(shell, OSC, at) }, "the import alone").toEqual({
        source: [0],
        osc: [],
      });

      at = await editMenu(shell, EDIT_UNDO_ID);
      await synced();
      expect({ source: written(shell, SOURCE, at), osc: written(shell, OSC, at) }, "the edit before it").toEqual({
        source: [],
        osc: [0],
      });

      at = await editMenu(shell, EDIT_REDO_ID);
      await synced();
      expect(written(shell, OSC, at)).toEqual([1]);
      at = await editMenu(shell, EDIT_REDO_ID);
      expect(statusText()).toBe(t().status.redone);
      await synced();
      expect({ source: written(shell, SOURCE, at), osc: written(shell, OSC, at) }, "the import again").toEqual({
        source: [256],
        osc: [],
      });
    });

    // An entry still open on either side of the import is not part of it: a press held across the
    // import keeps the edits made before and after it open, and each undo takes one of the three.
    it("keeps the edits made on either side of it out of its undo step", SLOW, async () => {
      const shell = await liveImport(sourceFile(), unit(false));
      // By way of another node: a second press on the oscillator inside the board's double-press
      // window opens its note editor.
      const pressOsc = (face: string): void => {
        selectNode("ch1");
        selectNode("bus.osc");
        [...paramRow(t().inspector.oscOn).querySelectorAll<HTMLButtonElement>("button")]
          .find((b) => b.textContent === face)!
          .click();
      };
      const held = $("statusbar");
      held.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 7, bubbles: true }));
      // Each edit reaches the unit before the next step, so every undo below has a value to send.
      pressOsc("ON");
      await vi.waitFor(() => expect(written(shell, OSC, 0)).toEqual([1]), { timeout: 15_000 });
      const from = await importNow(shell);
      await importDone(shell);
      await vi.waitFor(() => expect(written(shell, SOURCE, from)).toEqual([256]), { timeout: 15_000 });
      pressOsc("OFF");
      held.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7, bubbles: true }));
      await vi.waitFor(() => expect(written(shell, OSC, 0)).toEqual([1, 0]), { timeout: 15_000 });

      let at = await editMenu(shell, EDIT_UNDO_ID);
      await synced();
      expect({ source: written(shell, SOURCE, at), osc: written(shell, OSC, at) }, "the edit after it").toEqual({
        source: [],
        osc: [1],
      });

      at = await editMenu(shell, EDIT_UNDO_ID);
      await synced();
      expect({ source: written(shell, SOURCE, at), osc: written(shell, OSC, at) }, "the import alone").toEqual({
        source: [0],
        osc: [],
      });

      at = await editMenu(shell, EDIT_UNDO_ID);
      await synced();
      expect({ source: written(shell, SOURCE, at), osc: written(shell, OSC, at) }, "the edit before it").toEqual({
        source: [],
        osc: [0],
      });
    });

    // Under Follow USB on the import writes no rate (the unit takes its clock from the computer), so its undo step
    // carries none: it undoes and redoes during the session, writing no rate, with the edit before it still behind it.
    it("keeps the rate it did not write out of its undo step", SLOW, async () => {
      const bytes = buildUrxf([
        {
          chunk: "CURRENT",
          block: "CSF_BACKUP",
          label: "",
          fields: [
            { id: SOURCE, typecode: 1, elemSize: 4, values: [0x80000100] },
            { id: RATE, typecode: 2, elemSize: 4, values: [96_000] },
            { id: FOLLOW, typecode: 1, elemSize: 1, values: [1] },
          ],
        },
      ]);
      const shell = await liveImport(bytes, unit(true));
      turnOscOn();
      selectNode("ch1"); // the press that ends the edit's entry
      await tick();
      await vi.waitFor(() => expect(written(shell, OSC, 0)).toEqual([1]), { timeout: 15_000 });
      const from = await importNow(shell);
      await importDone(shell);
      await vi.waitFor(() => expect(written(shell, SOURCE, from)).toEqual([256]), { timeout: 15_000 });
      expect(written(shell, RATE, from), "the file's rate is not written").toEqual([]);
      expect(statusText()).toContain(t().status.settingsRateFollowUsb);
      expect($<HTMLSelectElement>("rate-picker").value).toBe("48000");

      const sent = (at: number): Record<string, number[]> => ({
        source: written(shell, SOURCE, at),
        rate: written(shell, RATE, at),
        osc: written(shell, OSC, at),
      });
      let at = await editMenu(shell, EDIT_UNDO_ID);
      expect(statusText()).toBe(t().status.undone);
      await synced();
      expect(sent(at), "the import, without the rate").toEqual({ source: [0], rate: [], osc: [] });

      at = await editMenu(shell, EDIT_UNDO_ID);
      await synced();
      expect(sent(at), "the edit before it").toEqual({ source: [], rate: [], osc: [0] });

      at = await editMenu(shell, EDIT_REDO_ID);
      await synced();
      at = await editMenu(shell, EDIT_REDO_ID);
      expect(statusText()).toBe(t().status.redone);
      await synced();
      expect(sent(at), "the import again, without the rate").toEqual({ source: [256], rate: [], osc: [] });
    });

    // The same move made on the redo side: the import undone with Follow USB off, then Follow USB
    // turned on and the unit moving to the file's rate itself. The redo carries no rate any more,
    // so it applies during the session, writing the source and no rate. The unit lowers its Track
    // Count at the file's rate, as the unit does: one that kept 16 tracks at 96 kHz would hold
    // another count than the plan after the undo, and the read that brings the unit's rate back
    // would then carry the count with it and drop the history.
    it("takes a rate the unit moved out of the redo step that would move it", SLOW, async () => {
      const bytes = buildUrxf([
        {
          chunk: "CURRENT",
          block: "CSF_BACKUP",
          label: "",
          fields: [
            { id: SOURCE, typecode: 1, elemSize: 4, values: [0x80000100] },
            { id: RATE, typecode: 2, elemSize: 4, values: [96_000] },
            { id: FOLLOW, typecode: 1, elemSize: 1, values: [0] },
          ],
        },
      ]);
      const table = deviceCommands(
        {
          pick_open_path: PATH,
          read_binary_file: () => bytes.buffer,
          pick_save_path: null,
          "plugin:dialog|message": "Ok",
        },
        unit(false, 48_000, 0, 16),
        undefined,
        unitLowersTrackCount,
      );
      const shell = (await bootApp({ experimental: true, tauri: table }))!;
      await vi.waitFor(() => expect($("btn-open-settings").hidden).toBe(false), { timeout: 10_000 });
      $("btn-live").click();
      await vi.waitFor(() => expect(live().getAttribute("aria-checked")).toBe("true"), { timeout: 25_000 });
      const from = await importNow(shell);
      await importDone(shell);
      await vi.waitFor(() => expect(written(shell, SOURCE, from)).toEqual([256]), { timeout: 15_000 });
      expect(written(shell, RATE, from), "the file's rate went to the unit").toContain(96_000);

      // The undo moves the rate, so it is asked about before it applies.
      let at = await editMenu(shell, EDIT_UNDO_ID);
      await vi.waitFor(
        () =>
          expect({ source: written(shell, SOURCE, at), rate: written(shell, RATE, at) }, "the import undone").toEqual({
            source: [0],
            rate: [48_000],
          }),
        { timeout: 15_000 },
      );

      // Follow USB on, and the unit at the file's rate, both on its own panel.
      const panel = table.vd_set as (a: Record<string, unknown>) => unknown;
      panel({ paramId: FOLLOW, x: 0, y: 0, value: 1 });
      notifyChannel(shell).onmessage([{ param_id: FOLLOW, x: 0, y: 0, value: 1 }]);
      await shell.delivered();
      panel({ paramId: RATE, x: 0, y: 0, value: 96_000 });
      notifyChannel(shell).onmessage([{ param_id: RATE, x: 0, y: 0, value: 96_000 }]);
      await shell.delivered();
      await vi.waitFor(() => expect($<HTMLSelectElement>("rate-picker").value).toBe("96000"), { timeout: 20_000 });

      at = await editMenu(shell, EDIT_REDO_ID);
      expect(statusText()).toBe(t().status.redone);
      await synced();
      expect({ source: written(shell, SOURCE, at), rate: written(shell, RATE, at) }, "the import again").toEqual({
        source: [256],
        rate: [],
      });
      at = await editMenu(shell, EDIT_UNDO_ID);
      expect(statusText()).toBe(t().status.undone);
      await synced();
      expect({ source: written(shell, SOURCE, at), rate: written(shell, RATE, at) }, "and undone").toEqual({
        source: [0],
        rate: [],
      });
    });

    // The nodes the file does not carry hold what the session read from the unit, so none is
    // flagged as unread, while the import's status line still counts them. The line is read where
    // the import offers its report, since the flush that follows writes its own.
    it("flags none of the nodes the file did not carry, and counts them on its line", SLOW, async () => {
      let line = "";
      const shell = await liveImport(sourceFile(), unit(false), (message) => {
        if (message === t().confirm.deviceErrorExport) line = statusText();
        return "Ok";
      });
      await importNow(shell);
      await importDone(shell);
      const counts = [...line.matchAll(/\d+/g)].map((m) => Number(m[0]));
      expect(line).toBe(t().status.settingsPartial(counts[0], counts[1], counts[2]));
      expect(counts[2], "nodes the file did not carry").toBeGreaterThan(0);
      const flagged = [...$("graph-host").querySelectorAll("g.node[data-id]")].filter((g) =>
        [...g.querySelectorAll("text")].some((el) => el.textContent === "?"),
      );
      expect(flagged).toHaveLength(0);
    });

    // A file that carries an HPF frequency outside the 40 … 120 Hz the control link writes. The
    // import is written to the unit as an edit, less that value: the plan takes it, the session
    // sends nothing for it, and the import's line says which channel.
    //
    // The file answers every number the read of CH 1 asks for: the ids are collected from a read
    // against a source that answers them all, so the list is the reader's own.
    it("says which HPF frequency of the file it could not send", SLOW, async () => {
      const model = getModel("URX44V");
      const numbers = new Set<number>();
      const strings = new Set<number>();
      // Every address a full read asks for, found by a read of a unit nothing wrote: the control
      // package refuses a 0 at some processing and output addresses and a blank preset, and a
      // refused read would end the walk of its channel or bus there.
      const unwritten = (id: number): number => PROCESSING_FACTORY_RAW[id] ?? OUTPUT_FACTORY_RAW[id] ?? 0;
      const unwrittenText = (id: number): string => PROCESSING_FACTORY_TEXT[id] ?? "";
      await applySourceState(model, defaultPlan("URX44V"), {
        get: async (id, x) => (numbers.add(id + x), unwritten(id + x)),
        getStr: async (id, x) => (strings.add(id + x), unwrittenText(id + x)),
      });
      const HPF = PARAMS.HPF_FREQ.id;
      const fields: Field[] = [
        ...[...numbers].map((id): Field => ({
          id,
          typecode: 1,
          elemSize: 4,
          // CH 1 at 250 Hz, a stop of the knob outside the window; CH 2 at 100 Hz, inside it;
          // CH 3 at the 300 Hz the unit already holds, which the import therefore does not move.
          values: Array.from({ length: 64 }, (_, y) => (id === HPF ? ([2500, 1000, 3000][y] ?? 800) : unwritten(id))),
        })),
        ...[...strings].map((id): Field => ({
          id,
          typecode: 4,
          elemSize: 16,
          values: Array(64).fill(unwrittenText(id)),
        })),
      ];
      let line = "";
      const shell = await liveImport(
        buildUrxf([{ chunk: "CURRENT", block: "CSF_BACKUP", label: "", fields }]),
        { ...unit(false), [`${HPF}/0/2`]: 3000 },
        (message) => {
          if (message === t().confirm.deviceErrorExport) line = statusText();
          return "Ok";
        },
      );
      const from = await importNow(shell);
      await imported();
      if (!line) line = statusText();
      // CH 1 alone: CH 3's frequency is outside the window too, and is the unit's own.
      expect(line).toContain(t().status.hpfFreqNotSent("CH 1", 1));
      expect(line).not.toContain("CH 3");
      // CH 2's is inside the window and goes out; CH 1's never does.
      await vi.waitFor(() => expect(written(shell, HPF, from)).toEqual([1000]), { timeout: 15_000 });
    });

    // A file whose USB MAIN OUT A holds its halves apart — CH 1 on L, MIX 1's R side on R. The plan
    // takes the lanes, the session writes nothing to that output, and the import's line names it.
    it("says which output of the file it does not write, its L and R coming from different sources", SLOW, async () => {
      const model = getModel("URX44V");
      const numbers = new Set<number>();
      const strings = new Set<number>();
      const unwritten = (id: number): number => PROCESSING_FACTORY_RAW[id] ?? OUTPUT_FACTORY_RAW[id] ?? 0;
      const unwrittenText = (id: number): string => PROCESSING_FACTORY_TEXT[id] ?? "";
      await applySourceState(model, defaultPlan("URX44V"), {
        get: async (id, x) => (numbers.add(id + x), unwritten(id + x)),
        getStr: async (id, x) => (strings.add(id + x), unwrittenText(id + x)),
      });
      const USB_A = PARAMS.USB_OUT_SRC_A.id;
      const fields: Field[] = [
        ...[...numbers].map((id): Field => ({
          id,
          typecode: 1,
          elemSize: 4,
          values: Array.from({ length: 64 }, (_, y) => (id === USB_A && y < 2 ? [0, 289][y] : unwritten(id))),
        })),
        ...[...strings].map((id): Field => ({
          id,
          typecode: 4,
          elemSize: 16,
          values: Array(64).fill(unwrittenText(id)),
        })),
      ];
      let line = "";
      const shell = await liveImport(
        buildUrxf([{ chunk: "CURRENT", block: "CSF_BACKUP", label: "", fields }]),
        unit(false),
        (message) => {
          if (message === t().confirm.deviceErrorExport) line = statusText();
          return "Ok";
        },
      );
      const from = await importNow(shell);
      await imported();
      if (!line) line = statusText();
      expect(line).toContain(t().status.splitNotSent("USB MAIN OUT A", 1));
      // The board holds what the file held: a line per half…
      const lanes = [...$("graph-host").querySelectorAll('.wire-hit[data-to="out.usbmain_a:in"]')].map(
        (el) => `${el.getAttribute("data-from")} ${el.getAttribute("data-lane")}`,
      );
      expect(lanes.sort()).toEqual(["bus.mix1:out R", "ch1:out L"]);
      // …and the session sends neither half, while the rest of the import goes out.
      await vi.waitFor(() => expect(shell.invokes.slice(from).some((cmd) => cmd === "vd_set")).toBe(true), {
        timeout: 15_000,
      });
      expect(written(shell, USB_A, from)).toEqual([]);
    });
  });

  // The confirms ask about a session or about none, and the import goes ahead only in the state
  // they asked about: one asked to write to the unit does not change the plan alone once the
  // session has ended behind it.
  it("imports nothing when the session ended behind its confirm", SLOW, async () => {
    let ended = false;
    const shell = await bootImport(sampleUrxf(), false);
    // The confirm is answered once the session has ended and given the link back.
    shell.answer("plugin:dialog|message", async (a: Record<string, unknown>) => {
      if (a.message === t().confirm.importSettingsLive("backup.urxf", "URX44V") && !ended) {
        ended = true;
        $("btn-live").click();
        await invoked(shell, "vd_disconnect");
        await vi.waitFor(() => expect($<HTMLButtonElement>("btn-fetch").disabled, "the link is back").toBe(false));
      }
      return "Ok";
    });
    $("btn-live").click();
    await vi.waitFor(() => expect(live().getAttribute("aria-checked")).toBe("true"), { timeout: 25_000 });
    const from = shell.invokes.length;
    expect(shell.emit("tauri://drag-drop", { paths: [PATH] })).toBe(1);
    await vi.waitFor(() => expect(statusText()).toBe(t().status.canceled), { timeout: 15_000 });
    expect(ended, "the session ended behind the confirm").toBe(true);
    expect(
      shell.invokes.slice(from).filter((_, i) => deviceWriteAt(shell, from + i) !== null),
      "nothing was written",
    ).toEqual([]);
  });
});

// Drag & drop, the DESKTOP delivery: the shell intercepts the drop before the webview
// sees it, so it arrives as an event carrying a real path rather than as anything the DOM
// produces. Two suites already stand either side of what that reaches — `e2e/dropzone.spec.ts`
// drives the browser delivery end to end through DOM drag events, and `src/ui/dropzone.test.ts`
// drives the shell adapter against a mocked `listenEvent` — so what is left is the ENTRY's
// own wiring: which caption, which refusal, and what each of its two registrations does with
// a real path.
//
// The `.urxf` half of that wiring cannot be reached from a browser at all: it is registered
// behind experimental mode, which is never on off Tauri, so a caption naming a
// settings file and a refusal naming one are unreachable there — which is why
// `e2e/inventory.spec.ts` records `dropzone.planOrSettings` under `neverShown`. The
// live-session refusal above pins that a dropped `.urxf` reaches the import flow at all; what
// the registration HANDS it is pinned by the last case here, because that flow refuses and
// returns before it calls the reader.

describe("dropping a file onto the window", () => {
  const PLAN_PATH = "C:/urx/dropped.json";

  /** What a dropped path reads back as. The sample rate is the witness because it is read
   *  straight off the file: an emptied `connections` moves the board too, but only by the
   *  difference `ensureFixedConnections` leaves after putting the model's fixed wires back,
   *  so reading it means predicting that restoration. */
  // STREAMING's source is written out, as every plan the app saves carries it: a document
  // without it loads with a note leading the status line, which is not what this is about.
  const droppedPlan = JSON.stringify({
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    sampleRate: 96_000,
    connections: [{ from: "bus.stereo:out", to: "bus.stream:in", kind: "source" }],
  });

  const advert = (): HTMLElement => $("dropzone");
  const caption = (): string => $("dropzone-label").textContent ?? "";
  const rate = (): string => $<HTMLSelectElement>("rate-picker").value;

  /**
   * Let a drop that was going to act get as far as its first read.
   *
   * `take()` hands the file to its handler synchronously, but every read behind it sits past
   * an `await`, so in the emit's own tick an ACCEPTED drop has read nothing and moved
   * nothing either: `read_text_file` is 0 and the rate picker still says 48000
   * immediately after the drop that goes on to load. Every "and nothing happened" assertion
   * here is taken after this, or it is satisfied by the very behaviour it exists to refuse.
   *
   * What the `await` buys is exact: a timer callback runs only once the microtask queue is
   * empty, and that path holds no timer of its own. What the 100 ms buys is a guess, against
   * a read that some day arrives on a timer — so the accepted case asserts the read HAS
   * landed by then. A refusal cannot make that assertion (an absence has no command to wait
   * on), which is why the window is pinned there rather than here.
   */
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));

  /** Wait for the experimental gate to arm the settings-file import — the registration that
   *  puts `.urxf` on the drop target. The reveal of the menu entry and that registration are
   *  two statements of one synchronous block (only the link-stats view sits between them),
   *  so the entry showing means the extension is taken. */
  const armed = (): Promise<void> =>
    vi.waitFor(() => expect($("btn-open-settings").hidden).toBe(false), { timeout: 10_000 });

  it("raises the advert on a drag, and takes it back down", SLOW, async () => {
    const shell = await bootDevice();
    expect(advert().hidden).toBe(true);

    // One handler, not zero: an event nobody listens for would leave every assertion
    // below describing an app that was never asked to do anything.
    expect(shell.emit("tauri://drag-enter")).toBe(1);
    expect(advert().hidden).toBe(false);
    expect(caption(), "a start with experimental mode off offers the plan alone").toBe(t().dropzone.plan);

    expect(shell.emit("tauri://drag-leave")).toBe(1);
    expect(advert().hidden).toBe(true);
  });

  // The caption is read at the drag, after the experimental gate has settled, rather than
  // composed with the board before it: a start with experimental mode on offers the settings
  // file. `e2e/inventory.spec.ts` records `dropzone.planOrSettings` as never shown on the DOM
  // drag path, so this is also the one place it is displayed.
  it("offers the settings file in the caption at a start with the import armed", SLOW, async () => {
    const shell = await bootExperimental();
    await armed();
    expect(shell.emit("tauri://drag-enter")).toBe(1);
    expect(caption()).toBe(t().dropzone.planOrSettings);
  });

  // A refused drop is a routine "not that file": the status line says which file and what
  // this build would have taken, and nothing is read to find that out.
  it("refuses an extension nothing is registered for, by name and before reading", SLOW, async () => {
    const shell = await bootDevice();
    expect(shell.emit("tauri://drag-enter")).toBe(1);

    expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/notes.txt"] })).toBe(1);
    expect(statusText()).toBe(t().status.dropUnsupported("notes.txt"));
    // The advert comes down with the refusal — left up it would cover the app, and the
    // status line saying why would be behind it.
    expect(advert().hidden).toBe(true);

    // Matched to a handler before the file was opened, so an extension nothing takes cannot
    // arrive later as a parse error. Neither read command is in the stub's table, so a build
    // that read this file would be REFUSED by the shell and report it — which is what the
    // dialog assertion catches, and why these three are worth having together.
    await settle();
    expect(shell.count("read_text_file")).toBe(0);
    expect(shell.count("read_binary_file")).toBe(0);
    expect(dialogs(shell)).toEqual([]); // the status line, not a modal
  });

  // Same refusal with the settings import armed, and it has to name the second extension:
  // the message that does not is a build lying about what it accepts. It also says the
  // match is by extension rather than a fallback — `.txt` is refused with a handler present.
  it("names the settings file in that refusal too, once the import is armed", SLOW, async () => {
    const shell = await bootExperimental();
    await armed();

    expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/notes.txt"] })).toBe(1);
    expect(statusText()).toBe(t().status.dropUnsupportedSettings("notes.txt"));

    await settle();
    expect(shell.count("read_binary_file")).toBe(0);
    expect(dialogs(shell)).toEqual([]);
  });

  // The other refusal. Its message names no file — which one was meant to win is exactly
  // what the app will not guess — so what it can be held to is that neither was opened.
  it("refuses more than one file at a time, and reads none of them", SLOW, async () => {
    const shell = await bootDevice({ read_text_file: () => droppedPlan });

    expect(shell.emit("tauri://drag-drop", { paths: [PLAN_PATH, "C:/urx/second.json"] })).toBe(1);
    expect(statusText()).toBe(t().status.dropMultiple);

    await settle();
    expect(shell.count("read_text_file")).toBe(0);
    expect(rate()).toBe("48000"); // the plan on the board, untouched
  });

  // The accepted half, and the part a browser drop cannot have: the shell hands over a
  // real path, so the plan lands the way File > Open lands one — named on the status line
  // and remembered in the recent list. That last half is asserted nowhere else in the entry
  // suites — `main.boot.test.ts`'s Open case reaches `rememberRecent` and then reads only the
  // status line — and the path here is the only one that arrived from a read: the other file
  // flows mock `core/storage`, so the path they carry is the mock's own.
  it("opens a dropped plan and remembers where it came from", SLOW, async () => {
    const shell = await bootDevice({ read_text_file: () => droppedPlan });
    expect(rate()).toBe("48000"); // the plan the drop replaces

    expect(shell.emit("tauri://drag-drop", { paths: [PLAN_PATH] })).toBe(1);
    // The window the refusals above measure their absences in — asserted from the one side
    // that can: by the time a settle is over, the drop that WAS going to read has read.
    await settle();
    expect(shell.count("read_text_file")).toBe(1);

    await vi.waitFor(() => expect(statusText()).toBe(t().status.openedFrom("dropped.json")), { timeout: 10_000 });
    // The dropped document is what is on screen, not just what the status line names.
    expect(rate()).toBe("96000");

    const rows = (): string[] =>
      [...$("inspector").querySelectorAll(".recent-row")].map((row) => row.textContent ?? "");
    await vi.waitFor(() => expect(rows().some((text) => text.includes("dropped.json"))).toBe(true));
    expect(shell.args[shell.invokes.indexOf("remember_recent_plan")]).toMatchObject({ path: PLAN_PATH });
  });

  // A file dragged onto the MIDI control window is raised by the shell for THAT window, and
  // this window takes only the drag events raised for itself: no advert and no load follow
  // here. The same drop raised for this window is the positive control — without it a stub
  // that delivered nothing would satisfy every absence above it.
  it("ignores a file dropped on the MIDI control window", SLOW, async () => {
    const shell = await bootDevice({ read_text_file: () => droppedPlan });

    expect(shell.emit("tauri://drag-enter", undefined, "midi")).toBe(0);
    expect(advert().hidden).toBe(true);
    expect(shell.emit("tauri://drag-drop", { paths: [PLAN_PATH] }, "midi")).toBe(0);
    await settle();
    expect(shell.count("read_text_file")).toBe(0);
    expect(rate()).toBe("48000");

    expect(shell.emit("tauri://drag-drop", { paths: [PLAN_PATH] })).toBe(1);
    await vi.waitFor(() => expect(rate()).toBe("96000"), { timeout: 10_000 });
  });

  // A file is a load as a link is: a document naming no STREAMING source opens with the STEREO
  // a new plan carries, drawn on the board, and the note leads the line that names the file.
  it("gives a dropped plan naming no STREAMING source STEREO, and says so ahead of the file", SLOW, async () => {
    const bare = JSON.stringify({ ...JSON.parse(droppedPlan), connections: [] });
    const shell = await bootDevice({ read_text_file: () => bare });

    expect(shell.emit("tauri://drag-drop", { paths: [PLAN_PATH] })).toBe(1);
    await vi.waitFor(() => expect(rate()).toBe("96000"), { timeout: 10_000 });
    expect(statusText()).toBe([t().status.streamingSourceSupplied, t().status.openedFrom("dropped.json")].join(" — "));
    const drawn = $("graph-host").querySelectorAll('.wire-hit[data-to="bus.stream:in"]');
    expect([...drawn].map((w) => (w as SVGElement).dataset.from)).toEqual(["bus.stereo:out"]);
  });

  // The other side of that memory: the entry remembers a path only once the plan behind it
  // has actually loaded. A list that collected every path dropped at it would offer rows
  // that reproduce the same failure on every press.
  it("does not remember a dropped file that would not open", SLOW, async () => {
    const shell = await bootDevice({ read_text_file: () => "{" });

    expect(shell.emit("tauri://drag-drop", { paths: [PLAN_PATH] })).toBe(1);
    await vi.waitFor(() => expect(errors(shell).length).toBeGreaterThan(0), { timeout: 10_000 });

    expect(shell.count("remember_recent_plan")).toBe(0);
    expect($("inspector").querySelector(".recent-row")).toBeNull();
  });

  // The `.urxf` registration's payload, which the live-session refusal above cannot reach:
  // that flow returns before it calls the reader at all. Declined at the confirm, because
  // reaching the confirm is already the whole claim — the bytes were read and parsed by
  // then — and the file name in that question comes from the drop's own payload, while the
  // menu entry composes it from the dialog's path instead.
  it("reads a dropped settings file, and names it where the operator vouches for the model", SLOW, async () => {
    const bytes = sampleUrxf();
    const shell = await bootExperimental({ read_binary_file: () => bytes.buffer }, false);
    await armed();

    expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/backup.urxf"] })).toBe(1);
    await vi.waitFor(() => expect(statusText()).toBe(t().status.canceled), { timeout: 15_000 });

    expect(shell.count("read_binary_file")).toBe(1);
    expect(confirms(shell)).toEqual([t().confirm.importSettings("backup.urxf", "URX44V")]);
  });
});

// While a MIX bus's Pan Link is on, the unit holds each send pan into it at its source's own PAN /
// BAL and the write sends none of them. A document loaded from a file sets them there, as a link
// does (main.flows.test.ts), whichever way the file arrives: the Open dialog, a drop, or a
// scene-scoped document opened over the plan on screen. A device read and the unit's own
// settings file bring the unit's values in, and those are kept as they arrive.

describe("a linked MIX's send pans on load", () => {
  /** CH 1 at R20 and CH 2 at L13 with both sends into MIX 1 at R40, MIX 1's Pan Link on. */
  const linkedPlan = (): Plan => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], panLink: true };
    const pan = (from: string, to: string, value: number): void => {
      const c = plan.connections.find((w) => w.from === `${from}:out` && w.to === `${to}:in`)!;
      c.params = { ...c.params, pan: value };
    };
    pan("ch1", "bus.stereo", 20);
    pan("ch2", "bus.stereo", -13);
    pan("ch1", "bus.mix1", 40);
    pan("ch2", "bus.mix1", 40);
    return plan;
  };
  const document = async (sceneOnly = false): Promise<string> => {
    const { serialize } = await import("./core/plan");
    return serialize(linkedPlan(), sceneOnly ? { sceneOnly: true } : {});
  };
  /** The plan on screen, read back through a save. */
  const savedPlan = async (shell: TauriShell): Promise<Plan> => {
    shell.answer("pick_save_path", "/tmp/linked-saved.json");
    shell.answer("write_text_file", null);
    const before = shell.count("write_text_file");
    $("btn-save").click();
    await vi.waitFor(() => expect(shell.count("write_text_file")).toBe(before + 1), { timeout: 10_000 });
    return JSON.parse((shell.args[shell.invokes.lastIndexOf("write_text_file")] as { contents: string }).contents);
  };
  /** The pan on each wire from CH 1 and CH 2 into `to`. */
  const pansInto = (plan: Plan, to = "bus.mix1:in"): Record<string, number | undefined> =>
    Object.fromEntries(
      plan.connections
        .filter((c) => (c.from === "ch1:out" || c.from === "ch2:out") && c.to === to)
        .map((c) => [c.from, c.params?.pan]),
    );
  const savedSendPans = async (shell: TauriShell): Promise<Record<string, number | undefined>> =>
    pansInto(await savedPlan(shell));
  const aligned = (file: string): string =>
    [t().status.linkedSendPansAligned(2), t().status.openedFrom(file)].join(" — ");

  it("sets them on a plan opened from the Open dialog", SLOW, async () => {
    const text = await document();
    const shell = await bootDevice({ pick_open_path: "C:/urx/linked.json", read_text_file: () => text });
    $("btn-open").click();
    await vi.waitFor(() => expect(statusText()).toBe(aligned("linked.json")), { timeout: 10_000 });
    expect(await savedSendPans(shell)).toEqual({ "ch1:out": 20, "ch2:out": -13 });
  });

  it("sets them on a dropped plan", SLOW, async () => {
    const text = await document();
    const shell = await bootDevice({ read_text_file: () => text });
    expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/linked.json"] })).toBe(1);
    await vi.waitFor(() => expect(statusText()).toBe(aligned("linked.json")), { timeout: 10_000 });
    expect(await savedSendPans(shell)).toEqual({ "ch1:out": 20, "ch2:out": -13 });
  });

  // MIX 1's Pan Link and every send are inside the scene, so they come from the document and not
  // from the plan on screen, and the load sets them the same way.
  it("sets them on a scene-scoped document opened over a plan", SLOW, async () => {
    const text = await document(true);
    const shell = await bootDevice({ read_text_file: () => text });
    expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/scene.json"] })).toBe(1);
    await vi.waitFor(() => expect(statusText()).toBe(aligned("scene.json")), { timeout: 10_000 });
    expect(await savedSendPans(shell)).toEqual({ "ch1:out": 20, "ch2:out": -13 });
  });

  it("keeps them as a dropped plan wrote them where MIX 1's Pan Link is off", SLOW, async () => {
    const { serialize } = await import("./core/plan");
    const plan = linkedPlan();
    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], panLink: false };
    const shell = await bootDevice({ read_text_file: () => serialize(plan) });
    expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/unlinked.json"] })).toBe(1);
    await vi.waitFor(() => expect(statusText()).toBe(t().status.openedFrom("unlinked.json")), { timeout: 10_000 });
    expect(await savedSendPans(shell)).toEqual({ "ch1:out": 40, "ch2:out": 40 });
  });

  // A unit whose MIX 1 Pan Link is on, reporting a CH 1 send pan other than CH 1's PAN. The read
  // takes what the unit reports rather than the load's value.
  it("keeps what a Fetch reads", SLOW, async () => {
    const shell = await bootDevice({}, true, { "589/0/0": 1, "141/0/0": 20, "147/0/0": 40, "153/0/0": 40 });
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    await fetchEnded();
    expect(statusText()).not.toContain(t().status.linkedSendPansAligned(1));
    const plan = await savedPlan(shell);
    // The premise: the read took the state a load would have set, Pan Link on and CH 1 at R20.
    expect(plan.nodeParams["bus.mix1"]?.panLink).toBe(true);
    expect(pansInto(plan, "bus.stereo:in")["ch1:out"]).toBe(20);
    expect(pansInto(plan)["ch1:out"]).toBe(40);
  });
});

// A document that needs a decision opens a report whose "Load anyway" runs later, from the
// modal, after the flow that opened it has let the latch go. Two surfaces still reach the plan
// under the modal — a MIDI controller and a drop — so the proceed asks again what the opening
// flow asked, and a replaced plan takes the report down with it.

// A scene-scoped document keeps the plan on screen's device-wide wires, sorted by kind — and the kind
// a document stores is restated from the rule table before that sort, so a device-wide wire stored under
// another kind does not ride in with the scene.
describe("a scene-scoped document's device-wide wires", () => {
  const recordWires = (plan: Plan): string[] =>
    plan.connections
      .filter((c) => c.to.startsWith("out.sdrec."))
      .map((c) => `${c.from} ${c.to}`)
      .sort();

  it.each(["record", "send", "patch"])(
    "keeps the record assigns on screen against one the document stores as %s",
    SLOW,
    async (kind) => {
      const { serialize } = await import("./core/plan");
      const doc = JSON.parse(serialize(defaultPlan("URX44V"), { sceneOnly: true }));
      doc.connections.push({ from: "bus.stereo:out", to: "out.sdrec.t7:in", kind });
      const shell = await bootDevice({ read_text_file: () => JSON.stringify(doc) });
      expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/scene.json"] })).toBe(1);
      await vi.waitFor(() => expect(statusText()).toContain("scene.json"), { timeout: 10_000 });
      shell.answer("pick_save_path", "/tmp/scene-saved.json");
      shell.answer("write_text_file", null);
      $("btn-save").click();
      await vi.waitFor(() => expect(shell.count("write_text_file")).toBe(1), { timeout: 10_000 });
      const saved = JSON.parse(
        (shell.args[shell.invokes.lastIndexOf("write_text_file")] as { contents: string }).contents,
      ) as Plan;
      expect(recordWires(saved)).toEqual(recordWires(defaultPlan("URX44V")));
    },
  );
});

describe("a load report's Load anyway", () => {
  const CC = 24;
  /** A plan two mono channels claim one 1-of insert-FX slot in: it loads only on request. */
  const contended = async (): Promise<string> => {
    const { serialize } = await import("./core/plan");
    const plan = defaultPlan("URX44V");
    const params = plan.nodeParams as Record<string, Record<string, unknown>>;
    params.ch1 = { ...params.ch1, insertFx: 512 };
    params.ch3 = { ...params.ch3, insertFx: 512 };
    return serialize(plan);
  };
  const bootWith = async (files: Record<string, string>, agree: (m: string) => boolean): Promise<TauriShell> =>
    (await bootApp({
      seed: {
        "urx-midi": JSON.stringify({
          input: "Controller In",
          models: {
            URX44V: [
              {
                control: "ch1/mute",
                addr: { type: "cc", channel: 0, controller: CC },
                mode: "absolute",
                button: "edge",
              },
            ],
          },
        }),
      },
      tauri: deviceCommands({
        "plugin:dialog|message": byMessage(agree),
        midi_list_inputs: ["Controller In"],
        midi_open_input: null,
        midi_close_input: null,
        read_text_file: (a: Record<string, unknown>) => files[String(a.path)],
      }),
    }))!;
  const proceed = (): HTMLButtonElement => $("load-report").querySelector<HTMLButtonElement>("#load-report-proceed")!;

  it("asks the discard confirm again for an edit made while the report was up", SLOW, async () => {
    const shell = await bootWith({ "C:/urx/contended.json": await contended() }, () => false);
    await invoked(shell, "midi_open_input");
    expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/contended.json"] })).toBe(1);
    await vi.waitFor(() => expect($("load-report").hidden).toBe(false), { timeout: 10_000 });

    const opened = shell.args[shell.invokes.indexOf("midi_open_input")] as {
      channel: { onmessage: (d: unknown) => void };
    };
    opened.channel.onmessage([{ bytes: [0xb0, CC, 127] }]);
    // The edit landed: CH 1 is muted, and its main send is drawn dashed.
    await vi.waitFor(
      () =>
        expect(
          $("graph-host")
            .querySelector('g:has(> .wire-hit[data-from="ch1:out"][data-to="bus.stereo:in"]) path:not(.wire-hit)')
            ?.getAttribute("stroke-dasharray"),
        ).toBe("1.5 4"),
      { timeout: 10_000 },
    );
    expect(confirms(shell)).toEqual([]);
    proceed().click();
    // Declined: the document does not load over the edit.
    await vi.waitFor(() => expect(confirms(shell)).toEqual([t().confirm.discard]), { timeout: 10_000 });
    expect(statusText()).not.toBe(t().status.openedFrom("contended.json"));
  });

  it("takes the report down when another plan replaces the one it was about", SLOW, async () => {
    const { serialize } = await import("./core/plan");
    const shell = await bootWith(
      { "C:/urx/contended.json": await contended(), "C:/urx/other.json": serialize(defaultPlan("URX44V")) },
      () => true,
    );
    expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/contended.json"] })).toBe(1);
    await vi.waitFor(() => expect($("load-report").hidden).toBe(false), { timeout: 10_000 });
    expect(shell.emit("tauri://drag-drop", { paths: ["C:/urx/other.json"] })).toBe(1);
    await vi.waitFor(() => expect(statusText()).toBe(t().status.openedFrom("other.json")), { timeout: 10_000 });
    expect($("load-report").hidden).toBe(true);
  });
});

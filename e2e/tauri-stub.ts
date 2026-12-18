import type { Page } from "@playwright/test";
import { SUPPORTED_SYSTEM_FIRMWARE } from "../src/core/control/firmware";
import {
  EFFECT_FACTORY_RAW_AT,
  FACTORY_RAW_BY_PARAM,
  PROCESSING_FACTORY_TEXT,
  RECORD_FACTORY_RAW_AT,
} from "../src/core/control/processing-factory.test-util";
import type { ModelId } from "../src/models/types";

type AnswerLater = (cmd: string, answer: Promise<unknown>) => Promise<unknown>;
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

declare global {
  interface Window {
    /** Settles a stub's answer to `cmd` through the queue `installAnswerQueue` puts on the page. */
    __urxAnswerLater: AnswerLater;
    /** Every command whose answer the queue has handed the app on this page, in the order handed. */
    __urxAnswered: string[];
    /** Answers one of the control package's calls (`installPackageCalls`). */
    __urxPackageCall: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    /** Answers the recent-plans commands, undefined for any other (`installRecentPlans`). */
    __urxRecentPlans: (
      cmd: string,
      args?: Record<string, unknown>,
    ) => Array<{ path: string; name: string; modelId: string }> | undefined;
  }
}

/**
 * The answer queue every Tauri stub settles through: each answer settles on a message-port
 * task of its own, in the order asked, as the shell's IPC answers — never in the microtask
 * that sent the command. An answer never settles ahead of one asked before it that is already
 * in; one still out (a held read, a scripted latency) holds back nothing asked after it. What a
 * command records (a write, a dialog, a read's value) is taken when it is sent; only the answer
 * waits. Installed as an init script of its own beside each stub and looked up when a command
 * is sent, since Playwright does not order init scripts. A spec's own stub installs it on the
 * same page or context and hands each answer to `window.__urxAnswerLater` with the command it
 * answers; `answerTimingOf` pins that it does. Each answer handed over is recorded in
 * `window.__urxAnswered`, which is what `untilAnswered` waits on.
 */
/**
 * The recent-plans list the shell keeps (src-tauri/src/fileaccess.rs), as an init script beside
 * each stub: `window.__urxRecentPlans(cmd, args)` answers the five list commands — front
 * insertion, de-duplication, the cap and the one hand-over — and is undefined for any other
 * command. The list is kept in localStorage under `urx-stub-recent`, so it outlives a reload as
 * the shell's file does. It grants no path; a spec answers the file commands itself.
 */
export function installRecentPlans(): void {
  type Entry = { path: string; name: string; modelId: string };
  const KEY = "urx-stub-recent";
  const w = window as unknown as { __urxRecentPlans?: Window["__urxRecentPlans"] };
  if (w.__urxRecentPlans) return;
  const held = (): Entry[] | null => {
    const raw = localStorage.getItem(KEY);
    return raw === null ? null : (JSON.parse(raw) as Entry[]);
  };
  const keep = (list: Entry[]): Entry[] => {
    localStorage.setItem(KEY, JSON.stringify(list));
    return list;
  };
  w.__urxRecentPlans = (cmd, args = {}) => {
    const list = held() ?? [];
    switch (cmd) {
      case "recent_plans":
        return list;
      case "remember_recent_plan": {
        const path = String(args.path);
        const entry = { path, name: path.split(/[\\/]/).pop() || path, modelId: String(args.modelId) };
        return keep([entry, ...list.filter((e) => e.path !== path)].slice(0, Number(args.max)));
      }
      case "forget_recent_plan":
        return keep(list.filter((e) => e.path !== args.path));
      case "trim_recent_plans":
        return keep(list.slice(0, Number(args.max)));
      case "adopt_recent_plans":
        return held() === null ? keep(args.entries as Entry[]) : list;
      default:
        return undefined;
    }
  };
}

/** The stub's recent-plans list, as the page's last change left it (`installRecentPlans`). */
export function recentPlansOf(page: Page): Promise<Array<{ path: string; name: string; modelId: string }>> {
  return page.evaluate(() => JSON.parse(localStorage.getItem("urx-stub-recent") ?? "[]"));
}

export function installAnswerQueue(): void {
  const w = window as unknown as { __urxAnswerLater?: AnswerLater; __urxAnswered?: string[] };
  if (w.__urxAnswerLater) return;
  const answered: string[] = [];
  w.__urxAnswered = answered;
  // One message-port task per answer, with no timer clamp between them.
  const port = new MessageChannel();
  let asked = 0;
  const due: Array<{ ticket: number; cmd: string; settle: () => void }> = [];
  // Each answer that comes in posts one message, and each message settles the earliest-asked
  // answer in, recording its command on the task that hands it over.
  port.port1.onmessage = () => {
    let first = 0;
    for (let i = 1; i < due.length; i++) if (due[i].ticket < due[first].ticket) first = i;
    const [next] = due.splice(first, 1);
    if (!next) return;
    answered.push(next.cmd);
    next.settle();
  };
  const queue = (ticket: number, cmd: string, settle: () => void): void => {
    due.push({ ticket, cmd, settle });
    port.port2.postMessage(null);
  };
  // The handlers are attached at once, so a refusal is never an unhandled rejection while it waits.
  w.__urxAnswerLater = (cmd, answer) => {
    const ticket = ++asked;
    return new Promise((resolve, reject) => {
      answer.then(
        (v) => queue(ticket, cmd, () => resolve(v)),
        (e: unknown) => queue(ticket, cmd, () => reject(e)),
      );
    });
  };
}

/**
 * The control package's calls (`src/core/package-transport.ts`), answered the same way by every
 * Tauri stub: a request is the `vd_get` / `vd_set` (a name's `vd_get_str` / `vd_set_str`) it stands
 * for, sent back through the page's own `__TAURI_INTERNALS__.invoke` so every hold, record, answer
 * order and latency the stub applies to those applies to it, and answered as the shell's K34
 * record; the package's other calls succeed. Installed as an init script of its own beside each stub, like the answer
 * queue, and looked up when a command is sent: a stub's invoke hands every `vd_package_*`
 * command to `window.__urxPackageCall`.
 */
export function installPackageCalls(): void {
  const w = window as unknown as {
    __urxPackageCall?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
  };
  if (w.__urxPackageCall) return;
  w.__urxPackageCall = (cmd, args) => {
    if (cmd !== "vd_package_request")
      return Promise.resolve(cmd === "vd_package_cancel" || cmd === "vd_package_finish" ? null : true);
    const method = String(args?.method);
    const write = method === "setNumeric" || method === "setText";
    const text = method === "setText" || method === "getName" || method === "getText";
    const address = { paramId: Number(args?.paramId), x: Number(args?.x), y: Number(args?.y) };
    // A channel's name and a string setting (the SSMCS preset) go as the string the unit holds
    // (vd_set_str / vd_get_str), a name read back as text and a string setting as the string.
    const sent = text ? (write ? "vd_set_str" : "vd_get_str") : write ? "vd_set" : "vd_get";
    const value = text ? String(args?.value ?? "") : Number(args?.value);
    return w.__TAURI_INTERNALS__.invoke(sent, write ? { ...address, value } : address).then(
      (read) => ({
        record: write
          ? { kind: "success", value: null, evidence: { state: "accepted" } }
          : method === "getName"
            ? { kind: "success", value: { kind: "text", value: String(read ?? "") }, evidence: { state: "read" } }
            : { kind: "success", value: String(read ?? ""), evidence: { state: "read" } },
      }),
      () => ({
        record: {
          kind: "failure",
          failure: { kind: "cause", code: write ? "device_rejected" : "response_timeout", phase: "response" },
          evidence: write ? { state: "rejected", responseCode: "0" } : { state: "unconfirmed" },
        },
      }),
    );
  };
}

/**
 * Start the page with experimental mode on: the Preferences row stored on, which is the one way into the mode. Merged
 * into whatever `urx-settings` holds when the script runs, at every load of the page, so a setting an init script
 * registered earlier survives it and one registered later replaces the record whole.
 */
export async function seedExperimental(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const stored = JSON.parse(localStorage.getItem("urx-settings") ?? "{}") as Record<string, unknown>;
    localStorage.setItem("urx-settings", JSON.stringify({ ...stored, experimental: true }));
  });
}

/**
 * Boot-time Tauri IPC stub for desktop-only UI: seeds the language / model /
 * consent gate and answers the constant boot-time queries. `commands` extends
 * or overrides the responses per spec — values must be serializable constants.
 * For a spec that needs a connected device (reads, writes, dialogs), use
 * stubTauriDevice below. Specs needing genuinely stateful handlers (midi.spec.ts
 * captures the input channel and records sent bytes) keep their own stub, answering
 * through the same queue.
 *
 * Every answer settles on a later task (`installAnswerQueue`). A microtask answer would
 * settle between two listeners of the native event whose handler sent the command, so a
 * chain of awaited commands started by one listener would run to its end before the next
 * listener of that event — an order the shell never produces.
 */
export async function stubTauriBoot(page: Page, commands: Record<string, unknown> = {}): Promise<void> {
  await page.addInitScript(installAnswerQueue);
  await page.addInitScript(installRecentPlans);
  await page.addInitScript((extra) => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-model", "URX44V");
    localStorage.setItem("urx-disclaimer-accepted", "1"); // skip the consent gate
    const responses: Record<string, unknown> = {
      self_test_requested: false,
      prepare_modified_requested: false,
      reset_storage_requested: false,
      "plugin:updater|check": null,
      ...extra,
    };
    // Every command the app asked for, in order. A spec that has to wait for a flow to
    // REACH a decision (a confirm raised, a check answered) has nothing else to wait on
    // here: a blind sleep is satisfied before the flow starts, so an absence asserted
    // after it is an absence of anything at all.
    const invokes: string[] = [];
    (window as unknown as { __urxInvokes: string[] }).__urxInvokes = invokes;
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      Channel: class {
        onmessage: (data: unknown) => void = () => {};
      },
      invoke: (cmd: string, args?: Record<string, unknown>) => {
        invokes.push(cmd);
        const recent = cmd in responses ? undefined : window.__urxRecentPlans(cmd, args);
        return window.__urxAnswerLater(
          cmd,
          recent !== undefined
            ? Promise.resolve(recent)
            : cmd in responses
              ? Promise.resolve(responses[cmd])
              : Promise.reject(new Error(`stub: unhandled command ${cmd}`)),
        );
      },
    };
  }, commands);
}

/**
 * The registrations a Live sync session makes on top of the reads: the notify
 * stream, the link watch and the meter stream. Without them the activation aborts
 * before the session counts as up, so pass them as `commands` in any spec that
 * turns Live sync on.
 */
export const LIVE_COMMANDS = {
  // A stub that routes no notifications answers that there are none to fetch: the page's fetch
  // ends at once. `stubTauriDevice` answers it itself, from what a spec delivers.
  vd_notifications: null,
  vd_params_subscribe: null,
  vd_params_unsubscribe: null,
  vd_watch_link: null,
  vd_meters_subscribe: null,
  vd_meters_unsubscribe: null,
  // The link ledger: read on every session teardown, appended to on an interval and
  // at the end. A session runs without them (the tracker treats an unreadable ledger
  // as a link that has gone), so they are here to exercise the real path rather than
  // to make one work. A spec asserting on the ledger overrides these.
  vd_link_stats: {
    sets: 0,
    gets: 0,
    param_subscribes: 0,
    meter_subscribes: 0,
    regist_frames: 0,
    unregist_frames: 0,
    deadlines: 0,
    stalled: 0,
  },
  append_link_log: "",
  // Stamped onto every ledger line: `tauri dev` and the installed app share one file.
  app_build_kind: "dev",
};

/** A device-connected Tauri stub: the boot half above, plus a vd link whose reads
 *  the spec supplies and whose writes and dialogs it can inspect afterwards. */
export interface DeviceStubOptions {
  /** The model both halves report: the stored UI selection and what vd_connect
   *  answers. One option for both — a mismatch is refused before any read, so a
   *  spec wanting one sets `urx-model` itself in its own init script. */
  model?: ModelId;
  /** null = the firmware read did not land. Omitted = the verified version. */
  firmware?: string | null;
  /** Broker reads, by param id. Returning undefined falls through to `get`. */
  values?: Record<number, number>;
  /** String reads, by "paramId:y" — a user-defined knob's Function and Parameter 1, say. An address
   *  not named here answers the `vd_get_str` constant. */
  strings?: Record<string, string>;
  /** Reject every vd_get not covered by `values` (a dead/failing link). */
  failReads?: boolean;
  /** What every confirm answers. Default "Cancel" — a spec that reaches one has
   *  usually already failed to abort. "Ok" for the specs whose subject is what
   *  happens AFTER the operator agrees. */
  confirm?: "Ok" | "Cancel";
  /** Extra constant command responses, as stubTauriBoot's `commands`. */
  commands?: Record<string, unknown>;
  /** Start with experimental mode on (`seedExperimental`). */
  experimental?: boolean;
}

/**
 * Stub a connected device. Answers `vd_connect` / `vd_get` / `vd_set` and the
 * constant boot-time queries, records every write and every dialog message, and
 * declines every confirm — a spec that reaches one has usually already failed to
 * abort, so agreeing would mask the thing under test. Use `writesOf` / `dialogsOf`
 * to read the record back.
 *
 * This exists because four specs had grown near-identical hand-rolled copies of it,
 * and adding one pre-read to the write path meant editing all of them.
 */
export async function stubTauriDevice(page: Page, opts: DeviceStubOptions = {}): Promise<void> {
  // Resolve the "omitted = verified version" default on the Node side so the stub
  // tracks the firmware gate (SUPPORTED_SYSTEM_FIRMWARE) automatically on a bump,
  // instead of hardcoding a version that drifts and trips the mismatch dialog.
  const firmware = opts.firmware === undefined ? SUPPORTED_SYSTEM_FIRMWARE : opts.firmware;
  if (opts.experimental) await seedExperimental(page);
  await page.addInitScript(installAnswerQueue);
  await page.addInitScript(installRecentPlans);
  await page.addInitScript(installPackageCalls);
  await page.addInitScript(
    (
      o: DeviceStubOptions & {
        factory: Readonly<Record<number, number>>;
        /** Unwritten raws by address, ahead of `factory`: each FX array's slots at its factory type, and each
         *  microSD Rec track's factory source. */
        factoryAt?: Readonly<Record<string, number>>;
        factoryText: Readonly<Record<number, string>>;
      },
    ) => {
      localStorage.setItem("urx-lang", "en");
      localStorage.setItem("urx-model", o.model ?? "URX44V");
      localStorage.setItem("urx-rate", "48000");
      localStorage.setItem("urx-disclaimer-accepted", "1"); // skip the consent gate
      const constants: Record<string, unknown> = {
        self_test_requested: false,
        prepare_modified_requested: false,
        reset_storage_requested: false,
        "plugin:updater|check": null,
        vd_disconnect: null,
        vd_get_str: "",
        // Every write registers for the unit's Console Lock notify while it runs, a session or
        // not (core/control/console-lock.ts), so the registration is answered for every spec;
        // a session still needs the rest of LIVE_COMMANDS to come up.
        vd_params_subscribe: null,
        vd_params_unsubscribe: null,
        ...(o.commands ?? {}),
      };
      const dialogs: string[] = [];
      const writes: Array<[number, number]> = [];
      const strWrites: Array<[number, number, string]> = [];
      const linkLog: string[] = [];
      const saved: string[] = [];
      // The device's numeric state, seeded from `values` and UPDATED by every write,
      // so a re-read answers what was written. Without that a converge loop
      // (client.ts sendConverging: send the diff, re-read, re-send whatever still
      // differs) sees an identical residual every round and re-sends it maxRounds
      // times — which makes any "how many commands went out" assertion a sample of a
      // transient instead of a settled write. Keyed by paramId alone, exactly as the
      // read half already was: one axis for both halves, or a write would be
      // invisible to the read that follows it.
      const values: Record<number, number> = { ...(o.values ?? {}) };
      // What a param nothing wrote or seeded answers where 0 is not a value the unit can hold
      // there: STREAMING's source (705 / 706), whose list offers STEREO / MIX 1 / MIX 2, answers
      // the factory STEREO as tagged port refs; and the HPF frequency (26) answers the factory
      // 80 Hz, since 0 is below the 20 Hz the knob stops at and reads as a frequency the control
      // link cannot write; and the stereo channels' Rec Point (264) answers the factory PRE FADER,
      // since a stereo channel has only PRE EQ and PRE FADER and the control package reads any
      // other raw as an invalid response. Written as the raw values the unit answers rather than
      // taken from the app's encoder; with them, the channel processing addresses whose raw 0 the
      // control package refuses answer their factory value (`PROCESSING_FACTORY_RAW`).
      const unwritten: Record<number, number> = { ...o.factory, 705: 0x80000100, 706: 0x80000101, 26: 800, 264: 4 };
      // The channels' input sources answer the factory routing, per instance: each mono slot
      // its own MIC/LINE jack (22), and the stereo channels AUX IN, USB MAIN A, B and C by
      // position (209 / 210). All 0 there would be every channel on jack 1, a state the unit's
      // own panel cannot produce (a mono pair takes one source together).
      const unwrittenAt: Record<string, number> = {
        ...o.factoryAt,
        "22:0:0": 0,
        "22:0:1": 1,
        "22:0:2": 2,
        "22:0:3": 3,
        "209:0:0": 256,
        "210:0:0": 257,
        "209:0:1": 512,
        "210:0:1": 513,
        "209:0:2": 514,
        "210:0:2": 515,
        "209:0:3": 516,
        "210:0:3": 517,
      };
      const w = window as unknown as {
        __urxDialogs: string[];
        __urxWrites: Array<[number, number]>;
        __urxStrWrites: Array<[number, number, string]>;
        __urxLinkLog: string[];
        __urxSaved: string[];
        __urxInstance: Record<string, number>;
        __urxNotify: { onmessage: (batch: unknown) => void } | null;
        __urxMeters: { addrs: Array<[number, number]>; channel: { onmessage: (batch: unknown) => void } } | null;
        __urxLink: { onmessage: (event: unknown) => void } | null;
        __urxNotifications: {
          open: boolean;
          failNext: boolean;
          runs: unknown[];
          waiter: { resolve: (runs: unknown[] | null) => void; reject: (error: Error) => void } | null;
          answer: () => void;
        };
        __urxRefuseReads: number[];
        __urxHoldReads: number[];
        __urxHeld: Array<{ id: number; go: () => void }>;
        __urxWriteEffects: Array<{ at: string; value: number; set: Array<[string, number]> }>;
        __urxRefuseCommands: string[];
        __urxHoldWrites: number[];
        __urxHeldWrites: Array<() => void>;
      };
      w.__urxHoldWrites = [];
      w.__urxHeldWrites = [];
      w.__urxWriteEffects = [];
      w.__urxRefuseCommands = [];
      w.__urxRefuseReads = [];
      w.__urxHoldReads = [];
      w.__urxHeld = [];
      w.__urxDialogs = dialogs;
      w.__urxWrites = writes;
      w.__urxStrWrites = strWrites;
      w.__urxLinkLog = linkLog;
      w.__urxSaved = saved;
      w.__urxNotify = null;
      w.__urxMeters = null;
      w.__urxLink = null;
      // The page fetches the connection's notifications (`vd_notifications`), and the shell answers
      // with every run routed since the last fetch, or waits for one (vd.rs `Outbox`); null once the
      // connection is closed. A spec's delivery is routed to the subscription's handler as the
      // shell routes one, and the page's fetch takes it.
      w.__urxNotifications = {
        open: false,
        failNext: false,
        runs: [],
        waiter: null,
        answer() {
          const waiter = this.waiter;
          if (waiter === null || (!this.failNext && this.open && this.runs.length === 0)) return;
          this.waiter = null;
          if (this.failNext) {
            this.failNext = false;
            waiter.reject(new Error("stub: the notification fetch failed"));
            return;
          }
          const runs = this.runs;
          this.runs = [];
          waiter.resolve(this.open ? runs : null);
        },
      };
      const outbox = w.__urxNotifications;
      const routing = (kind: string, handler: unknown) => ({
        onmessage: (updates: unknown) => {
          if (!outbox.open) return;
          outbox.runs.push({ kind, handler, updates });
          outbox.answer();
        },
      });
      // Per-instance state, empty until something writes. x/y default to 0 so a
      // scalar param has exactly one key whichever way it is addressed.
      const instance: Record<string, number> = {};
      w.__urxInstance = instance;
      const slotKey = (a?: Record<string, unknown>): string =>
        `${Number(a?.paramId)}:${Number(a?.x ?? 0)}:${Number(a?.y ?? 0)}`;
      (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
        Channel: class {
          onmessage: (data: unknown) => void = () => {};
        },
        invoke: (cmd: string, args?: Record<string, unknown>) => {
          // The control package's calls, answered as every stub answers them (`installPackageCalls`).
          if (cmd.startsWith("vd_package_")) return window.__urxPackageCall(cmd, args);
          if (w.__urxRefuseCommands.includes(cmd)) return Promise.reject(new Error(`stub: ${cmd} refused`));
          if (cmd === "plugin:dialog|message") {
            dialogs.push(String(args?.message ?? ""));
            return Promise.resolve(o.confirm ?? "Cancel");
          }
          if (cmd === "vd_notifications") {
            if (!outbox.open) return Promise.resolve(null);
            // One fetch outstanding at a time, as the page keeps it; a second one is the page's defect.
            if (outbox.waiter !== null)
              return Promise.reject(new Error("stub: a notification fetch is already outstanding"));
            return new Promise<unknown[] | null>((resolve, reject) => {
              const waiter = { resolve, reject };
              outbox.waiter = waiter;
              outbox.answer();
              // As the shell does, an empty answer when nothing came within a second.
              setTimeout(() => {
                if (outbox.waiter !== waiter) return;
                outbox.waiter = null;
                resolve([]);
              }, 1_000);
            });
          }
          if (cmd === "vd_disconnect") {
            outbox.open = false;
            outbox.runs = [];
            outbox.answer();
          }
          if (cmd === "vd_connect") {
            const model = o.model ?? "URX44V";
            outbox.open = true;
            outbox.runs = [];
            return Promise.resolve({
              model,
              label: model,
              firmware: o.firmware,
              epoch: 1,
            });
          }
          // Reads and writes are addressed by (paramId, x, y), not by paramId alone.
          // A scalar param has one instance and never notices; an array does — the
          // six compander engine slots share id 689 and differ only in y, so a store
          // keyed by id collapses them onto one value. Written that way, a round that
          // set all six read back as five still differing, and the converging write
          // spent a second round chasing an artifact of this fixture rather than
          // anything the app or a real unit does.
          //
          // `values` from the spec stays keyed by paramId and seeds EVERY instance:
          // that is what a spec means by `{ 689: -1000 }`, and per-instance state only
          // starts existing once something writes it.
          if (cmd === "vd_get") {
            const id = Number(args?.paramId);
            // Answered when the read is released, so a refusal set while it waited is the answer.
            const answer = (): Promise<unknown> => {
              if (w.__urxRefuseReads.includes(id)) return Promise.reject(new Error("read timeout"));
              const at = instance[slotKey(args)];
              if (at !== undefined) return Promise.resolve(at);
              const v = values[id];
              if (v !== undefined) return Promise.resolve(v);
              if (o.failReads) return Promise.reject(new Error("read timeout"));
              return Promise.resolve(unwrittenAt[slotKey(args)] ?? unwritten[id] ?? 0);
            };
            if (w.__urxHoldReads.includes(id))
              return new Promise<void>((go) => w.__urxHeld.push({ id, go })).then(answer);
            return answer();
          }
          if (cmd === "vd_set") {
            const land = (): null => {
              instance[slotKey(args)] = Number(args?.value);
              writes.push([Number(args?.paramId), Number(args?.value)]);
              for (const e of w.__urxWriteEffects)
                if (e.at === slotKey(args) && e.value === Number(args?.value))
                  for (const [k, v] of e.set) instance[k] = v;
              return null;
            };
            if (w.__urxHoldWrites.includes(Number(args?.paramId)))
              return new Promise<void>((go) => w.__urxHeldWrites.push(go)).then(land);
            return Promise.resolve(land());
          }
          if (cmd === "vd_get_str") {
            const s = o.strings?.[`${Number(args?.paramId)}:${Number(args?.y ?? 0)}`];
            if (s !== undefined) return Promise.resolve(s);
            // A string setting nothing wrote answers its factory text (`PROCESSING_FACTORY_TEXT`).
            const factory = o.factoryText[Number(args?.paramId)];
            if (factory !== undefined) return Promise.resolve(factory);
          }
          // Recorded with its y: the string params that need it (CH SETTING names,
          // the user-defined knob triples) are addressed per instance, so a spec
          // asserting on them needs to see which slot was written.
          if (cmd === "vd_set_str") {
            strWrites.push([Number(args?.paramId), Number(args?.y), String(args?.value ?? "")]);
            return Promise.resolve(null);
          }
          // Recorded rather than answered from `constants`, because the ledger log is
          // a sequence: what matters is which lines a session wrote and in what order,
          // not that the append was accepted. The path still comes from `constants`.
          if (cmd === "append_link_log") {
            linkLog.push(String(args?.line ?? ""));
            return Promise.resolve(constants.append_link_log ?? "");
          }
          // Keep the notify stream's route: a change made on the unit's own panel arrives
          // through it, and it is the only way a spec can deliver one. Captured beside the
          // constant answer rather than instead of it, so a spec that never registered the
          // live commands still meets the same refusal it always did.
          if (cmd === "vd_params_subscribe") w.__urxNotify = routing("params", args?.handler);
          // The link watch's channel, which is how the shell tells a session its link ended.
          if (cmd === "vd_watch_link") w.__urxLink = args?.channel as typeof w.__urxLink;
          // The meter registration likewise: what it names, and the route the unit's meter stream
          // would arrive through. A registration replaces the one before it, as the shell's does.
          if (cmd === "vd_meters_subscribe")
            w.__urxMeters = {
              addrs: args?.addrs as Array<[number, number]>,
              channel: routing("meters", args?.handler),
            };
          // Recorded beside the constant answer, so a spec that answers a save can read back
          // the document it wrote. Without an answer in `commands` the save is refused as before.
          if (cmd === "write_text_file") saved.push(String(args?.contents ?? ""));
          const recent = cmd in constants ? undefined : window.__urxRecentPlans(cmd, args);
          if (recent !== undefined) return Promise.resolve(recent);
          return cmd in constants
            ? Promise.resolve(constants[cmd])
            : Promise.reject(new Error(`stub: unhandled command ${cmd}`));
        },
      };
      // The table above records and answers a command when it is sent; the answer itself settles
      // through the queue.
      const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__;
      const answer = internals.invoke;
      internals.invoke = (cmd, args) => window.__urxAnswerLater(cmd, answer(cmd, args));
    },
    {
      ...opts,
      firmware,
      factory: FACTORY_RAW_BY_PARAM,
      factoryAt: { ...EFFECT_FACTORY_RAW_AT, ...RECORD_FACTORY_RAW_AT },
      factoryText: PROCESSING_FACTORY_TEXT,
    },
  );
}

/** Send each of `cmds` once through whichever stub the page carries, and report which answers
 *  settled inside the task that sent them and the order all of them settled in. A stub that
 *  answers through the queue settles none inside that task and all of them in the order sent.
 *  The probe's commands reach the stub like the app's, so pick ones whose answer records
 *  nothing; a refusal settles like any other answer. */
export const answerTimingOf = (page: Page, cmds: string[]): Promise<{ inSendingTask: string[]; order: string[] }> =>
  page.evaluate(async (list) => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string) => Promise<unknown> } })
      .__TAURI_INTERNALS__;
    const order: string[] = [];
    const answers = list.map((cmd) =>
      internals.invoke(cmd).then(
        () => order.push(cmd),
        () => order.push(cmd),
      ),
    );
    // A chain of microtasks keeps the sending task running, so nothing a later task settles lands inside it.
    for (let i = 0; i < 50; i++) await Promise.resolve();
    const inSendingTask = [...order];
    await Promise.all(answers);
    return { inSendingTask, order };
  }, cmds);

/** Wait until the queue has handed the app an answer to `cmd` on this page. That answer's task
 *  has run by then, and with it the app's own continuation of the answer up to its next await,
 *  so an absence asserted next is asserted after the point the answer would have produced it. */
export const untilAnswered = (page: Page, cmd: string): Promise<unknown> =>
  page.waitForFunction((c) => window.__urxAnswered.includes(c), cmd);

/** Every command the stub was invoked with, in order (`stubTauriBoot` only). */
export const invokesOf = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __urxInvokes: string[] }).__urxInvokes);

/** Dialog messages the stub was asked to show, in order. */
export const dialogsOf = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __urxDialogs: string[] }).__urxDialogs);

/** The failures the in-page error box (`ui/error-box.ts`) holds, in the order it took them. A Live sync
 *  drop goes there rather than to a native dialog, so `dialogsOf` never sees one; closing the box
 *  empties it. */
export const errorBoxOf = (page: Page): Promise<string[]> => page.locator("#error-box-body > p").allTextContents();

/** Every vd_set_str the stub received, as [paramId, y, value]. */
export const strWritesOf = (page: Page): Promise<Array<[number, number, string]>> =>
  page.evaluate(() => (window as unknown as { __urxStrWrites: Array<[number, number, string]> }).__urxStrWrites);

/** Every vd_set the stub received, as [paramId, value]. */
export const writesOf = (page: Page): Promise<Array<[number, number]>> =>
  page.evaluate(() => (window as unknown as { __urxWrites: Array<[number, number]> }).__urxWrites);

/** Move one ADDRESS on the stubbed device, the way a hand on the unit's panel does.
 *  `values` seeds every instance of a param id at once, which cannot say that one
 *  channel holds a value and its neighbour does not — the two members of a mono pair
 *  differ only in y. */
export const setDeviceValue = (page: Page, paramId: number, y: number, value: number, x = 0): Promise<void> =>
  page.evaluate(
    ([id, xx, yy, v]) => {
      (window as unknown as { __urxInstance: Record<string, number> }).__urxInstance[`${id}:${xx}:${yy}`] = v;
    },
    [paramId, x, y, value],
  );

/** The meter addresses the app registered last, as [meterId, x]. A registration replaces the
 *  one before it, so this is the whole set the app is reading; empty before the first. */
export const meterAddrsOf = (page: Page): Promise<Array<[number, number]>> =>
  page.evaluate(
    () => (window as unknown as { __urxMeters: { addrs: Array<[number, number]> } | null }).__urxMeters?.addrs ?? [],
  );

/** Deliver one batch of meter readings ([meterId, x, raw value]) to the registration the app
 *  made last, the way the shell forwards the unit's meter stream. */
export const pushMeters = (page: Page, frames: ReadonlyArray<readonly [number, number, number]>): Promise<void> =>
  page.evaluate((list) => {
    const w = window as unknown as { __urxMeters: { channel: { onmessage: (batch: unknown) => void } } | null };
    if (!w.__urxMeters) throw new Error("pushMeters: nothing registered for meters");
    w.__urxMeters.channel.onmessage(list.map(([meter_id, x, value]) => ({ meter_id, x, value })));
  }, frames);

/** Hold every write of these param ids from now on: the write is neither answered nor applied
 *  (nor recorded by `writesOf`) until `releaseHeldWrite` lands the oldest one, or a later call
 *  stops naming its id. Replaces the list set before, so `[]` lands every held write in the order
 *  sent. `heldWritesOf` says how many wait. */
export const setHeldWrites = (page: Page, paramIds: number[]): Promise<void> =>
  page.evaluate((ids) => {
    const w = window as unknown as { __urxHoldWrites: number[]; __urxHeldWrites: Array<() => void> };
    w.__urxHoldWrites = ids;
    if (!ids.length) for (const go of w.__urxHeldWrites.splice(0)) go();
  }, paramIds);

/** Land the oldest write `setHeldWrites` is holding. */
export const releaseHeldWrite = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const go = (window as unknown as { __urxHeldWrites: Array<() => void> }).__urxHeldWrites.shift();
    if (!go) throw new Error("releaseHeldWrite: no write is held");
    go();
  });

/** How many writes `setHeldWrites` is holding right now. */
export const heldWritesOf = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __urxHeldWrites: unknown[] }).__urxHeldWrites.length);

/** From now on, when a write puts `value` at (paramId, y), the stubbed device also moves each of
 *  `set` ([paramId, y, value], x 0) with no notify — a write on the unit that switches other
 *  addresses silently, such as turning the last input CUE off putting back the output cues the
 *  unit was holding. Adds to the effects set before. */
export const setWriteEffect = (
  page: Page,
  paramId: number,
  y: number,
  value: number,
  set: ReadonlyArray<readonly [number, number, number]>,
): Promise<void> =>
  page.evaluate(
    ([at, v, list]) => {
      const w = window as unknown as {
        __urxWriteEffects: Array<{ at: string; value: number; set: Array<[string, number]> }>;
      };
      w.__urxWriteEffects.push({ at, value: v, set: list.map(([id, yy, vv]) => [`${id}:0:${yy}`, vv]) });
    },
    [`${paramId}:0:${y}`, value, set.map((e) => [...e])] as const,
  );

/** Refuse these commands from now on, ahead of every answer — a registration the shell turns
 *  down. Replaces the list set before, so `[]` lifts the refusal. */
export const setRefusedCommands = (page: Page, cmds: string[]): Promise<void> =>
  page.evaluate((list) => {
    (window as unknown as { __urxRefuseCommands: string[] }).__urxRefuseCommands = list;
  }, cmds);

/** Refuse every read of these param ids from now on, ahead of `values` and of anything
 *  written — one refused parameter on a link that otherwise answers. Replaces the list set
 *  before, so `[]` lifts the refusal and a spec can run the same flow again as its own
 *  positive control. */
export const setRefusedReads = (page: Page, paramIds: number[]): Promise<void> =>
  page.evaluate((ids) => {
    (window as unknown as { __urxRefuseReads: number[] }).__urxRefuseReads = ids;
  }, paramIds);

/** Hold every read of these param ids from now on until a later call stops naming them: the
 *  read waits unanswered, and is answered when released — by a refusal set meanwhile, by
 *  what a write or `setDeviceValue` put there, or by `values`. Replaces the list set before,
 *  so `[]` releases every held read. `heldReadsOf` says how many are waiting, which is what
 *  a spec waits on to know a flow has reached the read. */
export const setHeldReads = (page: Page, paramIds: number[]): Promise<void> =>
  page.evaluate((ids) => {
    const w = window as unknown as {
      __urxHoldReads: number[];
      __urxHeld: Array<{ id: number; go: () => void }>;
    };
    w.__urxHoldReads = ids;
    const released = w.__urxHeld.filter((h) => !ids.includes(h.id));
    w.__urxHeld = w.__urxHeld.filter((h) => ids.includes(h.id));
    for (const h of released) h.go();
  }, paramIds);

/** How many reads `setHeldReads` is holding right now. */
export const heldReadsOf = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __urxHeld: unknown[] }).__urxHeld.length);

/** What the stubbed device holds at one ADDRESS — the read half of `setDeviceValue`: the
 *  value the last write or `setDeviceValue` put there, or undefined when neither has.
 *  `writesOf` records no x or y, so it cannot say which instance of a param a value went
 *  to — the L and R halves of a USB output's source are one param id at two y. */
export const deviceValueOf = (page: Page, paramId: number, y: number, x = 0): Promise<number | undefined> =>
  page.evaluate(
    ([id, xx, yy]) =>
      (window as unknown as { __urxInstance: Record<string, number> }).__urxInstance[`${id}:${xx}:${yy}`],
    [paramId, x, y],
  );

/** Announce a device-side parameter change through the session's notify stream — what
 *  the unit sends when one of its own controls is moved. Seed the address with
 *  `setDeviceValue` first: a change the app cannot read back is one the reconcile the
 *  notify schedules will undo.
 *
 *  Throws when no session registered the stream. Delivered to nothing, the call succeeds
 *  and a case waiting for the change times out reading as the feature being gone — and a
 *  case asserting that nothing happens passes for free. */
export const notifyParam = (page: Page, paramId: number, y: number, value: number, x = 0): Promise<void> =>
  notifyBurst(page, [{ paramId, y, value, x }]);

/** Announce several at once, as ONE batch. A case about what a burst's WIDTH does — the follow
 *  layer escalates to a whole-device read past a few distinct controls — cannot send them one
 *  call at a time: each round trip is its own delay, and a settle that fires part-way through
 *  takes the narrow path instead while every assertion about the outcome still holds. */
export const notifyBurst = (
  page: Page,
  updates: ReadonlyArray<{ paramId: number; y: number; value: number; x?: number }>,
): Promise<void> =>
  page.evaluate(
    (list) => {
      const w = window as unknown as { __urxNotify: { onmessage: (batch: unknown) => void } | null };
      if (!w.__urxNotify) throw new Error("notifyParam: nothing subscribed to the notify stream");
      w.__urxNotify.onmessage(list.map((u) => ({ param_id: u.paramId, x: u.x ?? 0, y: u.y, value: u.value })));
    },
    updates as Array<{ paramId: number; y: number; value: number; x?: number }>,
  );

/** Fail the page's notification fetch — the one outstanding, or the next one the page sends — as an
 *  IPC call that does not come back fails. The app then ends the session, since a change the unit
 *  announced may not have reached it (`NOTIFICATIONS_LOST`, `src/core/platform.ts`). */
export const failNotificationFetch = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const outbox = (window as unknown as { __urxNotifications: { failNext: boolean; answer: () => void } })
      .__urxNotifications;
    outbox.failNext = true;
    outbox.answer();
  });

/** End the session from the shell's side, as the link watch does when the link drops: `reason`
 *  is the shell's code (`device-lost: …`, `broker-unresponsive`, …). Throws when no session
 *  registered the watch, for the reason `notifyParam` does. */
export const dropLink = (page: Page, reason: string): Promise<void> =>
  page.evaluate((r) => {
    const w = window as unknown as { __urxLink: { onmessage: (event: unknown) => void } | null };
    if (!w.__urxLink) throw new Error("dropLink: no session registered the link watch");
    w.__urxLink.onmessage({ reason: r });
  }, reason);

/** The contents of every text file the stub was asked to write, in order — a saved plan is
 *  its JSON document. Recorded only; pass `write_text_file` (and `pick_save_path`) in
 *  `commands` for the save to be answered. */
export const savedFilesOf = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __urxSaved: string[] }).__urxSaved);

/** Every link-ledger line the stub was asked to append, in order (raw JSONL). */
export const linkLogOf = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __urxLinkLog: string[] }).__urxLinkLog);

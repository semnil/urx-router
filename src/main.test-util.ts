// The app entry, booted whole against the real index.html markup — and, optionally,
// against a stubbed Tauri shell. Not a test file itself (vitest collects only
// *.test.ts), so the boot suites import it rather than re-declaring the setup.
//
// `main.ts` exports nothing and runs entirely as top-level side effects, so it can
// only be driven by importing it: one boot per test, with `vi.resetModules()` between
// them. Everything installed here is a global, which is why `restore()` exists and why
// every suite calls it in an afterEach.
//
// The Tauri half matters because `isTauri()` is what gates the whole device layer.
// Left undefined, `main.ts` runs its browser path and roughly half the module is
// unreachable — which is not "untested code", it is code no unit test could reach at
// all. `tauriShell()` installs the same two pieces `e2e/tauri-stub.ts` installs for the
// E2E tier (an `invoke` over a command table, and a `Channel` class), so the two tiers
// drive the same seam rather than two different inventions. It installs one more that the
// app tier's stub does not: a `transformCallback` that KEEPS what it is handed. That comes
// from `e2e/race/fake-device.ts`, which states the reason — without it `listenEvent`
// returns early — and the shell delivers drag & drop and the macOS Edit menu as events
// rather than as anything the DOM produces, so those flows are otherwise unreachable from
// a unit case. (In the ordinary E2E tier they are not even registered.)

import { factoryRawAt, fxArrayRawAt, PROCESSING_FACTORY_TEXT } from "./core/control/processing-factory.test-util";
import { packageFailureOf } from "./core/control/device-io.test-util";
import { vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SUPPORTED_SYSTEM_FIRMWARE } from "./core/control/firmware";
import { recordListeners } from "./ui/listener-scope.test-util";

/** The app's real markup, so every getElementById in main.ts resolves the element it
 *  does in the browser rather than one a test invented. */
/** What a screen reader announces as a dialog's description: the text of each element its
 *  `aria-describedby` names, in that order. A named element is read even while hidden, so a
 *  hidden one has to be empty for the description to leave it out. */
export function describedText(dialog: Element): string {
  // Block children are read as separate phrases, so their texts are joined with a space.
  const textOf = (el: Element): string =>
    el.children.length > 0
      ? [...el.children]
          .map(textOf)
          .filter((t) => t !== "")
          .join(" ")
      : (el.textContent?.trim() ?? "");
  return (dialog.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .map((id) => {
      const el = document.getElementById(id);
      return el ? textOf(el) : "";
    })
    .filter((text) => text !== "")
    .join(" ");
}

export const APP_BODY = readFileSync(resolve(process.cwd(), "index.html"), "utf8")
  .replace(/^[\s\S]*?<body[^>]*>/, "")
  .replace(/<\/body>[\s\S]*$/, "");

export const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
export const statusText = (): string => $("statusbar").textContent ?? "";
/** What the status line leads with — an operation's outcome — without the sync or follow status the
 *  session prints behind it. A wait for an outcome reads this where a follow read can still land: the
 *  read's count goes behind the outcome, and the whole line is the outcome alone only until then. */
export const statusLead = (): string => $("statusbar").querySelector(".status-lead")?.textContent ?? "";

/**
 * The window a `vi.waitFor` over an app flow gets, in place of that helper's own 1000 ms
 * default. A gesture here runs the entry's real async chain — codec, storage, repaint —
 * and the wait measures the machine as much as the app: a cold cache, such as the first
 * run after a `pnpm install`, can starve a wait past the default and report it as the app
 * not having acted.
 *
 * Kept well under `testTimeout` on purpose: a wait that gives up first fails with the
 * assertion that did not come true, which names the flow, where the test timeout that
 * would otherwise fire names only the case.
 */
export const APP_SETTLE = { timeout: 10_000 } as const;

export interface TauriShell {
  /** Every command the app invoked, in order — the only thing a flow that ends in an
   *  absence has to wait on. A blind sleep is satisfied before the flow starts. */
  invokes: string[];
  /** The arguments of each invoke, in the same order. */
  args: Array<Record<string, unknown> | undefined>;
  /** Answer `cmd` with `value` from now on (or a function of the arguments). */
  answer: (cmd: string, value: unknown | ((args: Record<string, unknown>) => unknown)) => void;
  /** Reject `cmd` once, then go back to whatever it answered before. */
  failOnce: (cmd: string, err: unknown) => void;
  /** Every Channel the app constructed, newest last — a command that streams (meters,
   *  notifies) takes one, and this is how a test pushes into it. */
  channels: Array<{ onmessage: (data: unknown) => void }>;
  /** How many times `cmd` was invoked. */
  count: (cmd: string) => number;
  /** Resolves once the page has taken every notification delivered so far and handed it to its
   *  handlers: at the page's next fetch with nothing left to take, since the page fetches again
   *  only after handing on what the last fetch answered — or at the disconnect, after which
   *  nothing is taken. A case that asserts what a delivery did before anything later (a follow's
   *  idle reconcile) can move it awaits this, not a `waitFor`. */
  delivered: () => Promise<void>;
  /** Fail the page's notification fetch — the one outstanding, or the next — as an IPC call that
   *  does not come back fails: the page loses the connection's notifications. */
  loseNotifications: () => void;
  /** Deliver a shell event to every handler the app registered for it, and answer how
   *  many handlers actually took it. The desktop shell intercepts drag & drop and the
   *  macOS Edit menu before the webview sees them, so those arrive as events rather than
   *  as anything the DOM can be made to produce — without this they are registered and
   *  unreachable, and a case can only assert the halves of those flows that a menu button
   *  also reaches.
   *
   *  The count answers ONE question: was anything listening. It cannot say the handler
   *  did anything, and it does not look at `payload` — a payload shaped wrong for the
   *  event still delivers and still counts, and the handler will read it as empty. A case
   *  whose outcome is an ABSENCE has to pin something else as well, or it passes on a
   *  delivery the app ignored.
   *
   *  `from` is the window the shell raises the event for — the app's own, `"main"`, unless
   *  named. A handler registered for every emitter (`{ kind: "Any" }`) takes it from any
   *  window; one registered for a named window takes it only when that name is `from`, the
   *  way the shell's event plugin filters an event a window raises for itself. A handler
   *  registered with no target takes nothing here, as the shell would not have accepted
   *  that registration. */
  emit: (event: string, payload?: unknown, from?: string) => number;
}

/** The boot-time queries every launch answers, and the registrations a Live session
 *  makes. Kept as one table rather than two so a suite that turns Live on does not
 *  have to know which half a command belongs to. */
const BASE_COMMANDS: Record<string, unknown> = {
  self_test_requested: false,
  prepare_modified_requested: false,
  launch_model_requested: null,
  reset_storage_requested: false,
  "plugin:updater|check": null,
  app_build_kind: "dev",
  set_edit_menu_labels: null,
  set_edit_menu_state: null,
  "plugin:event|listen": 1,
  midi_ui_attach_main: null,
  midi_list_inputs: [],
  midi_list_outputs: [],
  midi_open_ports: [null, null],
  midi_window_open: false,
  keep_awake: null,
  // The MIDI trace's sink starts with the bridge, so a boot reaches it before any test
  // has done anything. Left untaught it would reject, and the sink's own give-up would
  // absorb the refusal this stub raises unknown commands to surface.
  append_midi_log: "",
  // The parameter watch (ui/param-watch.ts) writes its file from the moment a Live
  // session comes up, so a suite that turns Live on reaches it.
  append_watch_log: "",
};

/** The recent-plans list the shell keeps (src-tauri/src/fileaccess.rs), one per shell: front
 *  insertion, de-duplication and the cap as the shell applies them. It grants no path, since a
 *  unit case reaches the file commands through its own table. */
export function recentCommands(): Record<string, (a: Record<string, unknown>) => unknown> {
  let list: Array<{ path: string; name: string; modelId: string }> = [];
  const answer = () => list.map((e) => ({ ...e }));
  return {
    recent_plans: answer,
    remember_recent_plan: (a) => {
      const path = String(a.path);
      const entry = { path, name: path.split(/[\\/]/).pop() || path, modelId: String(a.modelId) };
      list = [entry, ...list.filter((e) => e.path !== path)].slice(0, Number(a.max));
      return answer();
    },
    forget_recent_plan: (a) => {
      list = list.filter((e) => e.path !== a.path);
      return answer();
    },
    trim_recent_plans: (a) => {
      list = list.slice(0, Number(a.max));
      return answer();
    },
    adopt_recent_plans: (a) => {
      if (list.length === 0) list = (a.entries as typeof list).slice();
      return answer();
    },
  };
}

/** One parameter instance's address, as the key of the store below. */
const addr = (a: Record<string, unknown>): string => `${a.paramId}/${a.x}/${a.y}`;

/** What an address nothing wrote or seeded answers where 0 is not a value the unit can hold
 *  there: STREAMING's source (705 / 706), whose list offers STEREO / MIX 1 / MIX 2, answers the
 *  factory STEREO as tagged port refs; and the channels' input sources answer the factory
 *  routing — each mono slot its own MIC/LINE jack (22), and the stereo channels AUX IN, USB MAIN
 *  A, B and C by position (209 / 210). All 0 there would be every mono slot and both sides of
 *  every stereo channel on jack 1, which the unit's own panel cannot produce (a mono pair takes
 *  one source together); the mono channels' HPF frequency (26) answers the factory 80 Hz —
 *  0 is below the 20 Hz the knob stops at, and reads as a frequency the control link cannot
 *  write; and the stereo channels' Rec Point (264) answers the factory PRE FADER, since a stereo
 *  channel has only PRE EQ and PRE FADER and the control package reads any other raw as an
 *  invalid response. Written as the raw values the unit answers rather than taken from the app's
 *  encoder. The channel processing addresses whose raw 0 the control package refuses answer their
 *  factory value (`PROCESSING_FACTORY_RAW`), at every instance. */
const UNWRITTEN: Record<string, number> = {
  "705/0/0": 0x80000100,
  "706/0/0": 0x80000101,
  "264/0/0": 4,
  "264/0/1": 4,
  "264/0/2": 4,
  "264/0/3": 4,
  "26/0/0": 800,
  "26/0/1": 800,
  "26/0/2": 800,
  "26/0/3": 800,
  "22/0/0": 0,
  "22/0/1": 1,
  "22/0/2": 2,
  "22/0/3": 3,
  "209/0/0": 256,
  "210/0/0": 257,
  "209/0/1": 512,
  "210/0/1": 513,
  "209/0/2": 514,
  "210/0/2": 515,
  "209/0/3": 516,
  "210/0/3": 517,
};

/** What the unit answers at an address nothing wrote or seeded. A reader a case supplies in
 *  place of the table's falls back to this rather than to a bare 0, so the unit it describes
 *  starts where a unit does. */
export const unwrittenRead = (a: Record<string, unknown>): number =>
  UNWRITTEN[addr(a)] ?? factoryRawAt(Number(a.paramId), Number(a.x ?? 0), Number(a.y ?? 0)) ?? 0;

/**
 * A connected unit, on top of the boot table. **A write is readable afterwards**: the
 * unit keeps what was set to it and answers the next read with it, unwritten
 * addresses reading 0 (and "" for the string params) — STREAMING's source reading the
 * factory STEREO instead (`UNWRITTEN`), and an FX array slot the value of the type the
 * table holds for that FX (`fxArrayRawAt`). Without that a converging write
 * can never converge — it re-reads what it just sent, is answered 0, and spends every
 * round on a residual that is the stub's doing — so a case asserting "the write
 * succeeded" would in fact be running the non-convergence path and asserting that an
 * attempt was made.
 *
 * What the store deliberately does NOT model is the device's own behaviour: a
 * side-effect reset, a clamp, a value the unit refuses. Those belong to
 * `e2e/race/fake-device.ts`, and a second, thinner imitation of it here would be a
 * fixture that agrees with nothing.
 *
 * `firmware` defaults to the version the app accepts, read from the gate itself so a
 * bump does not silently start every case on the mismatch dialog.
 */
export function deviceCommands(
  over: Record<string, unknown> = {},
  /** Addresses the unit already holds a value for, keyed the way the table keys them
   *  ("id/x/y"). The table answers an
   *  unwritten address 0, which is the right default for a plan-shaped read but wrong for
   *  anything the app only ever READS: 0 is a legal value there and a case cannot tell a
   *  seeded 0 from an unseeded one. Seeding puts the value in the same map a write would,
   *  so a read after a write still answers what was written. */
  seed: Record<string, number> = {},
  /** Addresses the unit ACCEPTS a write to and does not keep — a value that lands and is not
   *  held. A refusing stub is the other shape and the wrong one here: a refusal is reported
   *  per command, so one refusing everything builds a failure list the size of the plan
   *  instead of exercising the behaviour under test. */
  ignoreWrite?: (a: Record<string, unknown>) => boolean,
  /** What else a write moves on the unit, applied to the values it holds after the write
   *  lands — a side effect the unit acts on, such as the Track Count a rate lowers. */
  alsoMoves?: (a: Record<string, unknown>, held: Map<string, number>) => void,
): Record<string, unknown> {
  const values = new Map<string, number>(Object.entries(seed));
  const strings = new Map<string, string>();
  // The shell REFUSES device traffic while disconnected, which is the contract the Rust
  // side has (`vd.rs` answers "not-connected" when no worker is installed). Answering
  // anyway is not a harmless convenience: a read issued after the connection was released
  // then succeeds here and fails on every real unit, and no case in this file can tell.
  // Released BY EPOCH, the way the shell does it (`vd.rs`): a disconnect names the
  // generation it opened, so one that has been replaced closes nothing — which is what
  // lets an action open its own connection inside a live session and release it again
  // without ending the session.
  let connected = false;
  const live = <T>(answer: () => T): T => {
    if (!connected) throw new Error("not-connected");
    return answer();
  };
  const table: Record<string, unknown> = {
    vd_connect: { model: "URX44V", label: "URX44V", firmware: SUPPORTED_SYSTEM_FIRMWARE },
    vd_disconnect: (a: Record<string, unknown>) => {
      // Epoch-matched, and ONLY that: `vd_disconnect` takes a required epoch and
      // `vd::disconnect` closes nothing unless it matches, so a connection released by an
      // action nested inside a live session leaves the session's own one installed.
      // Treating a missing epoch as an unconditional teardown ended sessions the shell
      // keeps open.
      if (a?.epoch === epoch) connected = false;
      return null;
    },
    vd_get: (a: Record<string, unknown>) =>
      live(
        () =>
          values.get(addr(a)) ??
          fxArrayRawAt(Number(a.paramId), Number(a.x ?? 0), Number(a.y ?? 0), (p) => values.get(`${p}/0/0`)) ??
          unwrittenRead(a),
      ),
    vd_get_str: (a: Record<string, unknown>) =>
      live(() => strings.get(addr(a)) ?? PROCESSING_FACTORY_TEXT[Number(a.paramId)] ?? ""),
    vd_set: (a: Record<string, unknown>) =>
      live(() => {
        if (ignoreWrite?.(a)) return;
        values.set(addr(a), a.value as number);
        alsoMoves?.(a, values);
      }),
    vd_set_str: (a: Record<string, unknown>) => live(() => void strings.set(addr(a), a.value as string)),
    // Refused while disconnected like the reads and writes above: each of these goes
    // through the same `sender()` in the shell, so none of them is reachable without a
    // connection either.
    vd_params_subscribe: () => live(() => null),
    vd_params_unsubscribe: () => live(() => null),
    vd_meters_subscribe: () => live(() => null),
    vd_meters_unsubscribe: () => live(() => null),
    vd_watch_link: () => live(() => null),
    vd_probe_subscribe: () => live(() => null),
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
    // The control package's requests (package-transport.ts), answered from this table's own
    // vd_get / vd_set at the call, so a case that teaches those teaches the package's too.
    ...packageCommands(() => table),
    // Every confirm declines by default. A case that reaches one has usually already
    // failed to abort, so agreeing would mask the thing under test.
    "plugin:dialog|message": "Cancel",
    ...over,
  };
  // The same goes for the commands the shell refuses while disconnected: a case that
  // supplies its own reader or writer says what the unit HOLDS, and the connection rule
  // stays the table's. Kept on the table as well, so `TauriShell.answer` applies it to a
  // replacement made after the boot.
  const guard =
    (v: unknown): unknown =>
    (a: Record<string, unknown>) =>
      live(() => (typeof v === "function" ? (v as (x: Record<string, unknown>) => unknown)(a) : v));
  for (const cmd of DEVICE_TRAFFIC) if (cmd in over) table[cmd] = guard(over[cmd]);
  (table as Record<symbol, unknown>)[GUARD] = guard;
  // The bookkeeping is applied AFTER `over`, so a case that says what the unit reports at
  // connect (a model, a firmware, a throw) still gets a connection. Replacing the whole
  // command with a plain answer drops it, and every read after such a connect is then
  // refused by a table that is answering correctly. The epoch is the shell's to assign,
  // so it is stamped here rather than taken from the answer.
  const reports = table.vd_connect;
  table.vd_connect = (a: Record<string, unknown>) => {
    const answer = typeof reports === "function" ? (reports as (a: Record<string, unknown>) => unknown)(a) : reports;
    connected = true;
    return { ...(answer as Record<string, unknown>), epoch: ++epoch };
  };
  return table;
}

/** The shell's reply to a package request that failed with `error`: its K34 record, and for a write the unit's
 *  Console Lock held (`writes-held:`), the `held` mark the shell adds (vd/package.rs `Reply`), naming the fetch that
 *  carried the lock's announcement where the shell knows it (`lockFetch`). */
function packageReplyOf(
  error: unknown,
  lockFetch: () => number | null = () => null,
): { record: unknown; held?: { fetch: number | null } } {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("writes-held:")
    ? { record: packageFailureOf(error), held: { fetch: lockFetch() } }
    : { record: packageFailureOf(error) };
}

/** Marks a `vd_package_request` built here, which a shell rebinds to its own table (`tauriShell`). */
const PACKAGE_CALLS = Symbol("package calls");

/** The control package's commands, answered from the table `of` returns: a request is that table's
 *  `vd_set` or `vd_get` at the same address, as the shell's K34 record; every other call succeeds. */
function packageCommands(
  of: () => Record<string, unknown>,
  lockFetch: () => number | null = () => null,
): Record<string, unknown> {
  const call = (cmd: string, args: Record<string, unknown>): unknown => {
    const answer = of()[cmd];
    return typeof answer === "function" ? (answer as (a: Record<string, unknown>) => unknown)(args) : answer;
  };
  return {
    vd_package_request: Object.assign(
      async (a: Record<string, unknown>) => {
        const address = { paramId: a.paramId, x: Number(a.x), y: Number(a.y) };
        try {
          if (a.method === "setNumeric") {
            await call("vd_set", { ...address, value: Number(a.value) });
            return { record: { kind: "success", value: null, evidence: { state: "accepted" } } };
          }
          if (a.method === "getNumeric") {
            const value = await call("vd_get", address);
            return { record: { kind: "success", value: String(value), evidence: { state: "read" } } };
          }
          // A channel's name or a string setting: the string the unit holds, as text.
          if (a.method === "setText") {
            await call("vd_set_str", { ...address, value: String(a.value) });
            return { record: { kind: "success", value: null, evidence: { state: "accepted" } } };
          }
          // A string setting (the SSMCS preset): the string the unit holds.
          if (a.method === "getText") {
            const text = await call("vd_get_str", address);
            return { record: { kind: "success", value: String(text), evidence: { state: "read" } } };
          }
          if (a.method === "getName") {
            const text = await call("vd_get_str", address);
            return {
              record: { kind: "success", value: { kind: "text", value: String(text) }, evidence: { state: "read" } },
            };
          }
        } catch (error) {
          return packageReplyOf(error, lockFetch);
        }
        throw new Error(`this stub answers no package ${String(a.method)}`);
      },
      { [PACKAGE_CALLS]: true },
    ),
    vd_package_adopt: true,
    vd_package_fail_delivery: true,
    vd_package_terminate: true,
    vd_package_cancel: null,
    vd_package_finish: null,
    vd_package_floors: true,
  };
}

/** The commands the shell sends through `sender()` (`vd.rs`), which answers "not-connected"
 *  while no worker is installed. */
const DEVICE_TRAFFIC = [
  "vd_get",
  "vd_get_str",
  "vd_set",
  "vd_set_str",
  "vd_params_subscribe",
  "vd_params_unsubscribe",
  "vd_meters_subscribe",
  "vd_meters_unsubscribe",
  "vd_watch_link",
  "vd_probe_subscribe",
];

/** The subscriptions the shell routes notifications to, and the kind of run each one's arrive in. */
const ROUTED = new Map([
  ["vd_params_subscribe", "params"],
  ["vd_meters_subscribe", "meters"],
  ["vd_probe_subscribe", "probe"],
]);

/** Where a device table keeps its connection guard for the shell it is installed in. */
const GUARD = Symbol("device traffic guard");

/** The shell most recently installed on the page, for a teardown that has to drain the
 *  app still driving it. A case returns as soon as its own assertion holds, but the flow
 *  behind it can still be unwinding — a live session's release waits for a follow read
 *  that is hundreds of round trips long — and the next `bootApp` installs a fresh table
 *  those calls then land in, where they read as that case's own traffic. */
let installedShell: TauriShell | null = null;
export const currentShell = (): TauriShell | null => installedShell;

/** The connection generation, counted for the whole run rather than per table. The shell's
 *  own counter lives in the Rust process (`vd.rs`), which a page load does not restart, and
 *  a per-table one restarting at 1 gives an app a disconnect that MATCHES the generation of
 *  a table it never connected to — which is the one thing the epoch exists to prevent. */
let epoch = 0;

/**
 * Install a stubbed Tauri shell on `window`. Unknown commands REJECT rather than
 * resolving undefined: a command nobody taught the stub about is a flow reaching
 * further than the test knows, and resolving it silently is how a case ends up
 * asserting on a half-run flow.
 */
export function tauriShell(commands: Record<string, unknown> = {}): TauriShell {
  const table: Record<string, unknown> = { ...BASE_COMMANDS, ...recentCommands(), ...commands };
  // The control package's requests answer from this shell's own vd_get / vd_set, so an answer a
  // case sets while it runs (`answer`) reaches a package read or write as it reaches a direct one.
  const request = table.vd_package_request as Record<symbol, unknown> | undefined;
  if (typeof request === "function" && request[PACKAGE_CALLS])
    // A held write names the last fetch the page was answered with: the one that carried the lock, as the case
    // delivers it before the write's refusal.
    table.vd_package_request = packageCommands(
      () => table,
      () => (outbox.seq > 0 ? outbox.seq - 1 : null),
    ).vd_package_request;
  const guard = (commands as Record<symbol, unknown>)[GUARD] as ((v: unknown) => unknown) | undefined;
  const once = new Map<string, unknown>();
  const invokes: string[] = [];
  const args: Array<Record<string, unknown> | undefined> = [];
  const channels: TauriShell["channels"] = [];
  // The page fetches a connection's notifications (`vd_notifications`), and the shell answers
  // with every run routed since the last fetch, or waits for one (vd.rs `Outbox`). A case
  // delivers a batch through the `channel` a subscription's arguments record, as it would push
  // one into a channel: that routes the batch to the subscription's handler, and the page's
  // fetch takes it.
  const outbox = {
    epoch: null as number | null,
    /** The number the page's next fetch carries on this connection: one more for every answer. */
    seq: 0,
    runs: [] as Array<{ kind: string; handler: unknown; updates: unknown }>,
    waiter: null as {
      epoch: number;
      resolve: (runs: unknown[] | null) => void;
      reject: (error: Error) => void;
    } | null,
    /** The next fetch fails (`loseNotifications`). */
    failNext: false,
    /** Answers the outstanding fetch once there is something to answer: the runs of its own
     *  connection, or null once that connection is no longer the one followed. */
    answer(): void {
      const waiter = this.waiter;
      if (waiter !== null && this.failNext) {
        this.failNext = false;
        this.waiter = null;
        return waiter.reject(new Error("stub: the notification fetch failed"));
      }
      if (waiter === null || (waiter.epoch === this.epoch && this.runs.length === 0)) return;
      this.waiter = null;
      if (waiter.epoch !== this.epoch) return waiter.resolve(null);
      const runs = this.runs;
      this.runs = [];
      this.seq += 1;
      waiter.resolve(runs);
    },
  };
  const routing = (kind: string, handler: unknown) => ({
    onmessage: (updates: unknown) => {
      if (outbox.epoch === null) return;
      outbox.runs.push({ kind, handler, updates });
      outbox.answer();
    },
  });
  const takenWaiters: Array<() => void> = [];
  const fetchNotifications = (a: Record<string, unknown> | undefined): Promise<unknown[] | null> => {
    const epoch = outbox.epoch;
    if (epoch === null || a?.epoch !== epoch) return Promise.resolve(null);
    if (outbox.runs.length === 0) for (const taken of takenWaiters.splice(0)) taken();
    // One fetch outstanding at a time, numbered after the answer before it, as the page keeps them;
    // anything else would be the page's defect.
    if (outbox.waiter !== null) return Promise.reject(new Error("stub: a notification fetch is already outstanding"));
    if (a?.seq !== outbox.seq)
      return Promise.reject(new Error(`stub: fetch ${String(a?.seq)}, ${outbox.seq} expected`));
    return new Promise((resolve, reject) => {
      const waiter = { epoch, resolve, reject };
      outbox.waiter = waiter;
      outbox.answer();
      // As the shell does, an empty answer when nothing came within a second.
      setTimeout(() => {
        if (outbox.waiter !== waiter) return;
        outbox.waiter = null;
        outbox.seq += 1;
        resolve([]);
      }, 1_000);
    });
  };
  const follow = (cmd: string, a: Record<string, unknown> | undefined, answered: Promise<unknown>): void => {
    if (cmd === "vd_connect") {
      void answered.then(
        (connection) => {
          outbox.epoch = (connection as { epoch?: number } | null)?.epoch ?? null;
          outbox.seq = 0;
          outbox.runs = [];
          outbox.answer();
        },
        () => {},
      );
    } else if (cmd === "vd_disconnect" && a?.epoch === outbox.epoch) {
      outbox.epoch = null;
      outbox.runs = [];
      outbox.answer();
      // Nothing more is taken: a case waiting for its delivery to be handed on goes on.
      for (const taken of takenWaiters.splice(0)) taken();
    }
  };

  class Channel {
    onmessage: (data: unknown) => void = () => {};
    constructor() {
      channels.push(this);
    }
  }

  // The shell's event callbacks, kept rather than discarded. `listenEvent` hands the
  // function to `transformCallback` and then names the id it gets back when it registers,
  // so holding both halves is what makes an event deliverable at all.
  const callbacks = new Map<number, (message: unknown) => void>();
  const listeners = new Map<string, Array<{ handler: number; target: unknown }>>();
  let nextCallback = 1;
  const reaches = (target: unknown, from: string): boolean => {
    const t = target as { kind?: unknown; label?: unknown } | undefined;
    if (t?.kind === "Any") return true;
    const named =
      t?.kind === "WebviewWindow" || t?.kind === "Window" || t?.kind === "Webview" || t?.kind === "AnyLabel";
    return named && t?.label === from;
  };

  (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
    Channel,
    // The labels the shell writes into every page before it runs; the app entry is the
    // main window's page.
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: (fn: (payload: unknown) => void) => {
      const id = nextCallback++;
      callbacks.set(id, fn as (message: unknown) => void);
      return id;
    },
    invoke: (cmd: string, a?: Record<string, unknown>) => {
      // Not recorded: the page keeps one fetch outstanding for as long as a session lasts, and a
      // case that waits for the app to stop asking the shell anything reads the record.
      if (cmd === "vd_notifications") return fetchNotifications(a);
      const answered = invokeTable(cmd, a);
      follow(cmd, a, answered);
      return answered;
    },
  };

  function invokeTable(cmd: string, a?: Record<string, unknown>): Promise<unknown> {
    invokes.push(cmd);
    args.push(ROUTED.has(cmd) && a ? { ...a, channel: routing(ROUTED.get(cmd) as string, a.handler) } : a);
    if (once.has(cmd)) {
      const err = once.get(cmd);
      once.delete(cmd);
      return Promise.reject(err);
    }
    // A request the control package sends is the case's `vd_set` / `vd_set_str` / `vd_get` / `vd_get_str` as far as
    // `failOnce` goes: the next numeric or string write or read fails whichever way it goes, the package's answered
    // with the K34 record the shell builds for that failure (`packageFailureOf`).
    const asked =
      cmd === "vd_package_request"
        ? (
            {
              setNumeric: "vd_set",
              setText: "vd_set_str",
              getNumeric: "vd_get",
              getText: "vd_get_str",
              getName: "vd_get_str",
            } as Record<string, string>
          )[String(a?.method)]
        : undefined;
    if (asked !== undefined && once.has(asked)) {
      const err = once.get(asked);
      once.delete(asked);
      return Promise.resolve(packageReplyOf(err, () => (outbox.seq > 0 ? outbox.seq - 1 : null)));
    }
    if (!(cmd in table)) return Promise.reject(new Error(`stub: unhandled command ${cmd}`));
    // Below the two failure checks, not above them: a registration the shell refused
    // (`failOnce`, or a command nobody taught this stub about) leaves the app's own
    // `.catch` arm holding no handler, so recording it there and then delivering the
    // event would describe a state nothing produces. A table function that throws is
    // NOT covered by this — the recording is above the call — but nothing answers this
    // command with a function today.
    if (cmd === "plugin:event|listen" && typeof a?.event === "string" && typeof a.handler === "number") {
      listeners.set(a.event, [...(listeners.get(a.event) ?? []), { handler: a.handler, target: a.target }]);
    }
    const v = table[cmd];
    if (typeof v !== "function") return Promise.resolve(v);
    // A table function that throws synchronously has to REJECT, not throw out of
    // `invoke`: the real IPC always returns a promise, so a caller that only attaches
    // `.catch` would survive the device and blow up here.
    try {
      return Promise.resolve((v as (x: Record<string, unknown>) => unknown)(a ?? {}));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  installedShell = {
    invokes,
    args,
    channels,
    answer: (cmd, value) => void (table[cmd] = guard && DEVICE_TRAFFIC.includes(cmd) ? guard(value) : value),
    failOnce: (cmd, err) => void once.set(cmd, err),
    count: (cmd) => invokes.filter((c) => c === cmd).length,
    loseNotifications: () => {
      outbox.failNext = true;
      outbox.answer();
    },
    delivered: () =>
      outbox.epoch === null ? Promise.resolve() : new Promise<void>((resolve) => takenWaiters.push(resolve)),
    emit: (event, payload, from = "main") => {
      let delivered = 0;
      for (const { handler: id, target } of listeners.get(event) ?? []) {
        if (!reaches(target, from)) continue;
        const fn = callbacks.get(id);
        if (!fn) continue;
        // The shape `listenEvent` unwraps: it reads `.payload` off the message and hands
        // that to the app's handler.
        fn({ event, id, payload });
        delivered += 1;
      }
      // Deliveries, not registrations: the count exists so "nothing was listening" cannot
      // read as "the handler ran and did nothing", and a registration whose callback is
      // missing is the first of those wearing the shape of the second.
      return delivered;
    },
  };
  return installedShell;
}

export interface BootOptions {
  /** localStorage seeded before the module runs. */
  seed?: Record<string, string>;
  /** Start with experimental mode on: the Preferences row stored on, the one way into the mode, written over
   *  whatever `seed` puts in the same record. */
  experimental?: boolean;
  /** Install a stubbed Tauri shell (and return it from `bootApp`). */
  tauri?: Record<string, unknown> | false;
  /** The URL the app boots at, for the `?plan=` / `?reset` entries. */
  url?: string;
  /** Pre-accept the first-run consent gate (default). `false` boots UNACCEPTED, which
   *  is the only way to reach the gate: seeding cannot express it, because the
   *  pre-accept below writes the key after the seed. */
  consent?: boolean;
  /** Markup installed in place of the app's own (`APP_BODY`). */
  body?: string;
  /** The module's own startup is expected to THROW. The boot then resolves once the import
   *  has settled instead of waiting for a board that is never painted, and it rejects when
   *  the startup did not throw, so a case written for a failing startup cannot pass on one
   *  that succeeded. */
  initThrows?: boolean;
}

let releaseAppListeners: (() => void) | undefined;

/** Scope window and document listeners to the app boot that registered them. */
function trackAppListeners(): void {
  releaseAppListeners?.();
  const scopes = [window, document].map(recordListeners);
  releaseAppListeners = () => {
    for (const scope of scopes) {
      scope.stop();
      scope.release();
    }
    releaseAppListeners = undefined;
  };
}

/** Install the markup and the globals, then run the module top to bottom. */
export async function bootApp(opts: BootOptions = {}): Promise<TauriShell | null> {
  trackAppListeners();
  document.body.innerHTML = opts.body ?? APP_BODY; // innerHTML does not execute the <script type=module>
  localStorage.clear();
  localStorage.setItem("urx-lang", "en");
  localStorage.setItem("urx-model", "URX44V");
  // The consent gate is a desktop-only modal that blocks the device layer until it is
  // accepted. Pre-accepted here so a device case is not testing the gate by accident;
  // the gate's own cases pass `consent: false`.
  if (opts.consent !== false) localStorage.setItem("urx-disclaimer-accepted", "1");
  for (const [k, v] of Object.entries(opts.seed ?? {})) localStorage.setItem(k, v);
  if (opts.experimental) {
    const stored = JSON.parse(localStorage.getItem("urx-settings") ?? "{}") as Record<string, unknown>;
    localStorage.setItem("urx-settings", JSON.stringify({ ...stored, experimental: true }));
  }
  if (opts.url) history.replaceState(null, "", opts.url);

  const shell = opts.tauri === false ? null : tauriShell(opts.tauri ?? {});

  vi.resetModules();
  if (opts.initThrows) {
    const threw = await import("./main").then(
      () => false,
      () => true,
    );
    if (!threw) throw new Error("the app's startup was expected to throw and did not");
    return shell;
  }
  await import("./main");
  // The board rather than the status line: a boot that lands on an error (a malformed
  // `?plan=`, say) never writes the "Loaded …" line, and waiting for it would time out
  // on exactly the case that wants testing.
  await vi.waitFor(() => {
    if (!$("graph-host").querySelector("svg")) throw new Error("board not painted");
  });
  return shell;
}

/** The globals jsdom does not provide and main.ts calls unguarded. */
export function installAppGlobals(): void {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }));
  // platform.confirmDialog / errorDialog fall back to these off Tauri, and jsdom's own
  // versions only log "not implemented".
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
  vi.stubGlobal("alert", vi.fn());
  document.elementFromPoint = (() => null) as typeof document.elementFromPoint;
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
}

/** Undo everything `installAppGlobals` and `tauriShell` put on the page. */
export function restoreAppGlobals(): void {
  releaseAppListeners?.();
  installedShell = null;
  vi.unstubAllGlobals();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  document.body.replaceChildren();
  localStorage.clear();
  history.replaceState(null, "", "/");
}

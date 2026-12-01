// The unit's [Console Lock] (System firmware V1.5): its panel locked until the password is
// entered. The unit goes on taking writes over the link while it is locked, so it is the app that
// holds its own writes back, and the app reads the lock and never
// writes it (params.ts CONSOLE_LOCK).
//
// The app learns it two ways. A live session reads it with its starting read and follows its
// notify. Every write outside a session takes the control package's Console Lock guard
// (`ConsoleLockGuard`, `watchConsoleLock`): it registers for the lock's notify, reads the lock
// once, strictly, and refuses to start when the unit is locked; a lock that arrives while the write
// runs — or a value there the package reads as neither locked nor unlocked — latches the guard's
// stop, and the write stops at its next command. Both read the lock through the package, so a value
// that is neither fails the read.
//
// While the app knows the unit is locked, `holdDeviceWrites` makes every vdSet / vdSetStr reject
// before it reaches the link, so a writer the lock handling does not name still sends nothing.

import { ConsoleLockGuard, OperationContext } from "@urx/device-control/operations";
import type { Transport, TransportSubscription } from "@urx/device-control/operations";
import type { DeviceModel } from "../../models/types";
import { packageTransport } from "../package-transport";
import type { Plan } from "../plan";
import {
  holdDeviceWrites,
  notificationsLostAbort,
  onNotificationsLost,
  WRITES_HELD,
  type ParamUpdate,
} from "../platform";
import { deviceRead } from "./device-read";
import { deviceSetting } from "./device-settings";
import { refusalNoted, refusedReadOf, writeErrorOf } from "./device-write";
import { decodeSetting, type PackageSetting } from "./package-setting";
import { PARAMS } from "./params";
import { cmdAddr, planToCommands, planToNameWrites, type WriteScope } from "./translate";

/**
 * Whether two states of a plan put the same values on the unit: the same writes under `scope`,
 * names included. An edit that leaves this true — a node moved on the board, a note, a colour, a
 * value the scope leaves out — writes nothing, so Console Lock has no reason to refuse it.
 */
export function sameDeviceWrites(model: DeviceModel, a: Plan, b: Plan, scope: WriteScope): boolean {
  const writes = (p: Plan): string =>
    [
      ...planToCommands(model, p, scope).map((c) => `${cmdAddr(c)}=${c.vdValue}`),
      ...planToNameWrites(model, p).map((w) => `${w.param}:${w.y}=${JSON.stringify(w.value)}`),
    ].join(",");
  return writes(a) === writes(b);
}

/** Where the unit keeps its [Console Lock], as [paramId, x, y]. */
export const CONSOLE_LOCK_ADDR: [number, number, number] = [PARAMS.CONSOLE_LOCK.id, 0, 0];

/** [Console Lock] as the control package reads it, on a unit of `model`. */
const lockSetting = (model: string): PackageSetting => deviceSetting(model, "device.console-lock");

/** Whether a raw value of the unit's says it is locked, by the control package's reading: 1 locked, 0 unlocked,
 *  and undefined for any other value, which the package reads as an invalid response. */
export const consoleLockedOf = (model: string, raw: number): boolean | undefined =>
  decodeSetting(lockSetting(model), raw) as boolean | undefined;

/** Whether a notify is the unit's [Console Lock]. */
export const isConsoleLockAddr = (p: Pick<ParamUpdate, "paramId" | "x" | "y">): boolean =>
  p.paramId === CONSOLE_LOCK_ADDR[0] && p.x === CONSOLE_LOCK_ADDR[1] && p.y === CONSOLE_LOCK_ADDR[2];

/** Read whether the unit is locked, through the control package: a value that is neither locked nor unlocked
 *  rejects. The caller must have connected first. */
export async function readConsoleLock(model: string): Promise<boolean> {
  return (await deviceRead(lockSetting(model), ...CONSOLE_LOCK_ADDR)) === true;
}

/** The prefix of the reason a run is stopped with when the unit goes into Console Lock. */
export const CONSOLE_LOCKED = "console-locked";

/**
 * The reason to abort a run's controller with when the unit goes into Console Lock. Named
 * `AbortError`, so every path that stops on a cancel stops on it the same way and at the same
 * place — the next command — and `stoppedByConsoleLock` tells the two apart afterwards.
 */
export function consoleLockAbort(): Error {
  const err = new Error(`${CONSOLE_LOCKED}: the unit went into Console Lock`);
  err.name = "AbortError";
  return err;
}

/**
 * The reason a write outside a session is stopped with when the unit announces a value at [Console Lock] that the
 * control package reads as neither locked nor unlocked: its guard latches a stop on it as on a lock, and the app
 * cannot tell whether the unit is locked, so the write stops as it does for a lock.
 */
export function consoleLockUnreadAbort(): Error {
  const err = new Error(
    `${CONSOLE_LOCKED}: the unit announced a Console Lock value that is neither locked nor unlocked`,
  );
  err.name = "AbortError";
  return err;
}

/**
 * Whether a run stopped because of Console Lock: given an abort signal, whether it was aborted
 * with `consoleLockAbort`; given an error, whether it is that reason or a write `holdDeviceWrites`
 * refused.
 */
export function stoppedByConsoleLock(cause: unknown): boolean {
  if (cause instanceof AbortSignal) return cause.aborted && stoppedByConsoleLock(cause.reason);
  const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  return message.startsWith(`${CONSOLE_LOCKED}:`) || message.startsWith(`${WRITES_HELD}:`);
}

/** A write outside a live session, watched for Console Lock (`watchConsoleLock`). */
export interface LockWatch {
  /** The unit was locked when the watch started: the write must not start. */
  readonly lockedAtStart: boolean;
  /** Whether the unit went into Console Lock while the watch ran. */
  tripped(): boolean;
  /** Stop watching, and let writes through again. */
  stop(): void;
}

/** What `watchConsoleLock` reaches the unit through. */
export interface LockWatchIo {
  /** The control package's transport on the connection the write runs on (`packageTransport`), which the
   *  package's guard registers for the lock's notify and reads the lock over. */
  transport: () => Transport;
  /** Where the loss of the connection's notifications is heard (`onNotificationsLost`). */
  lost?: typeof onNotificationsLost;
}

const LINK_IO: LockWatchIo = { transport: () => packageTransport() };

/**
 * `transport`, calling `delivered` after each notification it hands the guard, and keeping the error a failed
 * registration rejected with in `failed`, which the guard reports only by its code.
 */
function watched(transport: Transport, delivered: () => void, failed: { error?: unknown }): Transport {
  return new Proxy(transport, {
    get(target, key) {
      if (key === "prepareSubscription")
        return (...[addresses, operation, deliver]: Parameters<Transport["prepareSubscription"]>) => {
          const subscription: TransportSubscription = target.prepareSubscription(addresses, operation, (n) => {
            deliver(n);
            delivered();
          });
          return {
            activate: () =>
              subscription.activate().catch((error: unknown) => {
                failed.error ??= error;
                throw error;
              }),
            release: () => subscription.release(),
          };
        };
      const member = Reflect.get(target, key, target) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

/**
 * Watch the unit's [Console Lock] for a write outside a live session, with the control package's guard
 * (`ConsoleLockGuard`): it registers for the lock's notify first and reads the lock second, once and strictly, so a
 * lock made between the two is not missed. Locked at the start, writes are held and `lockedAtStart` says so; a lock
 * announced later — or a value at the lock that is neither locked nor unlocked, on which the guard latches its stop
 * as well — holds writes and calls `onLock` once with the reason, where the caller stops its run. A loss of the
 * connection's notifications calls `onLost` once, since a lock the unit announced may then never be heard: the
 * caller stops its run on that too. `stop()` releases all of it. A failed registration or read rejects, with
 * nothing left registered or held — a lock value the package reads as neither among them: a write that cannot tell
 * whether the unit is locked does not start. Once the watch has told its caller of a stop while it starts, the
 * start rejects with that stop, whatever the registration and the read came back with, a read that says the unit is
 * locked included: only a start that heard no stop says `lockedAtStart`. The caller must have connected first.
 */
export async function watchConsoleLock(
  model: string,
  onLock: (reason: Error) => void,
  io: LockWatchIo = LINK_IO,
  onLost?: () => void,
): Promise<LockWatch> {
  let tripped = false;
  let stopped = false;
  // The first stop this watch told its caller of, which decides how the run ends: a start it was
  // told during rejects with it, whatever the calls in flight came back with.
  let told: Error | null = null;
  const trip = (reason: Error): void => {
    if (tripped || stopped) return;
    tripped = true;
    told ??= reason;
    holdDeviceWrites(true);
    onLock(reason);
  };
  let lostTold = false;
  const unlost = onLost
    ? (io.lost ?? onNotificationsLost)(() => {
        if (stopped || lostTold) return;
        lostTold = true;
        told ??= notificationsLostAbort();
        onLost();
      })
    : () => {};
  // The guard's stop, once it has latched one: a lock, or a value at the lock it reads as neither.
  let guard: ConsoleLockGuard | null = null;
  const heard = (): void => {
    const stop = guard?.stop;
    if (stop === "precondition_failed") trip(consoleLockAbort());
    else if (stop !== undefined) trip(consoleLockUnreadAbort());
  };
  const registration: { error?: unknown } = {};
  const noted = refusalNoted(watched(io.transport(), heard, registration));
  const transport = noted.transport;
  // The run's one write operation under the guard: its start is the guard's fresh read of the lock.
  const run = new OperationContext(transport, model);
  let detach: (() => void) | null = null;
  // The start is one step with one verdict: a stop this watch has told of is how it ends, whatever
  // the registration and the read came back with; with none, their failure; with neither, the
  // read's value.
  let lockedAtStart = false;
  let failure: { err: unknown } | null = null;
  try {
    const opening = new OperationContext(transport, model);
    try {
      guard = await ConsoleLockGuard.open(opening);
    } finally {
      opening.finish();
    }
    // A notify the guard latched on while it registered.
    heard();
    try {
      detach = await guard.begin(run);
    } catch (err) {
      // The read found the unit locked: the guard latched that itself, and no notify told of it.
      if (told === null && guard.stop === "precondition_failed") lockedAtStart = true;
      else throw err;
    }
  } catch (err) {
    // The registration's failure; else the unit refusing the lock's read, as that read's refusal with the unit's code.
    failure = {
      err: registration.error ?? refusedReadOf(err, noted.refused()) ?? writeErrorOf(err, CONSOLE_LOCK_ADDR.join(":")),
    };
  }
  const unregister = (): void => {
    detach?.();
    run.finish();
    void guard?.release().catch(() => {});
  };
  if (told || failure) {
    // A lock announced while the watch started held writes on its behalf; a watch that never
    // started holds nothing, and hears nothing after this.
    stopped = true;
    unlost();
    unregister();
    if (tripped) holdDeviceWrites(false);
    throw told ?? failure?.err;
  }
  const release = (): void => {
    if (stopped) return;
    stopped = true;
    unlost();
    unregister();
    holdDeviceWrites(false);
  };
  // Locked already: the caller refuses, and writes are held until it lets go.
  if (lockedAtStart) {
    tripped = true;
    holdDeviceWrites(true);
  }
  return { lockedAtStart, tripped: () => tripped, stop: release };
}

/** A run that holds its own connection, watched for Console Lock (`watchRun`). */
export interface RunWatch {
  /** The run's signal: aborted by the caller's, and by Console Lock with `consoleLockAbort` — or
   *  `consoleLockUnreadAbort`, for a lock value the guard reads as neither locked nor unlocked. */
  readonly signal: AbortSignal;
  /** The unit was locked when the watch started: the run must not write. */
  readonly lockedAtStart: boolean;
  /** Stop watching, let writes through again, and stop following the caller's signal. */
  stop(): void;
}

/**
 * Watch a run that connects on its own (the self-test, the audit-prep writer) for Console Lock:
 * the signal it hands back is the one the run passes to every phase, so a lock — or the loss of the
 * connection's notifications, under which a lock would go unheard — stops the run at its next
 * command the way the caller's cancel does. The caller must have connected first, to a unit of
 * `model`.
 */
export async function watchRun(model: string, outer?: AbortSignal, io?: LockWatchIo): Promise<RunWatch> {
  const ctl = new AbortController();
  const follow = (): void => ctl.abort(outer?.reason);
  if (outer?.aborted) follow();
  else outer?.addEventListener("abort", follow, { once: true });
  let watch: LockWatch;
  try {
    watch = await watchConsoleLock(
      model,
      (reason) => ctl.abort(reason),
      io,
      () => ctl.abort(notificationsLostAbort()),
    );
  } catch (err) {
    outer?.removeEventListener("abort", follow);
    // A stop already taken ends the run: it is handed back aborted, so the run ends through its
    // own stop handling, with its report, rather than on the failure of the watch's start.
    if (ctl.signal.aborted) return { signal: ctl.signal, lockedAtStart: false, stop: () => {} };
    throw err;
  }
  return {
    signal: ctl.signal,
    lockedAtStart: watch.lockedAtStart,
    stop: () => {
      outer?.removeEventListener("abort", follow);
      watch.stop();
    },
  };
}

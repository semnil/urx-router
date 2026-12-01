// The control package's `Transport` over this app's shell (K2, K34, K37): what urx-device's
// operations reach the unit through, on the connection the page follows. Each request goes to the
// shell (`vd_package_request`, src-tauri/src/vd/package.rs) and resolves with its K34 record as the
// shell built it; urx-device's operation context validates it before adopting anything. A result
// that reached the unit keeps the connection's wire slot until the context adopts it
// (`adoptResult`), and one it cannot adopt ends the connection (`failDelivery`, `terminate`).
//
// Writes pass the page's own holds first, as `vdSet` does (`deviceWritesRefused`): refused there,
// a write sends nothing and resolves with the refusal's record, which holds no slot. A write the
// shell held for the unit's Console Lock resolves once the page has handed on the fetch that
// carries the announcement, so whoever handles the refusal finds the lock already taken.

import type { I64Text } from "@urx/device-control/catalog";
import {
  OperationFailureError,
  type ParameterAddress,
  type RequestTicket,
  type Transport,
  type TransportNotification,
  type TransportOperation,
  type TransportRequest,
  type TransportSubscription,
} from "@urx/device-control/operations";
import {
  connectedEpoch,
  deviceWritesHeld,
  deviceWritesRefused,
  invoke,
  untilHandedOn,
  vdParamsSubscribe,
} from "./platform";

/** What the shell answers a request with (vd/package.rs `Reply`). */
interface ShellReply {
  readonly record: unknown;
  /** A write the unit's Console Lock held, and the fetch that carries the announcement, if known. */
  readonly held?: { readonly fetch: number | null };
}

type Method = "getNumeric" | "getText" | "getName" | "setNumeric" | "setText";

/** The record of a write the page refused before it reached the shell: nothing was sent. */
const refusedHere = (): unknown => ({
  kind: "failure",
  failure: { kind: "cause", code: "precondition_failed", phase: "admission" },
  evidence: { state: "not_sent" },
});

// Operation owners and request tickets are numbered for the page's lifetime, so no two on one
// connection share a number, whichever transport made them. The tickets the page may still name and
// the owners it has not finished are kept, so each request can tell the shell the oldest of each
// (`ticketFloor`, `operationFloor`): the shell keeps no record below either, and a ticket below the
// floor it still holds unsettled is one the page gave up, so the shell ends the connection with its
// slot rather than keep a slot nobody will release.
let nextOperation = 0;
let nextTicket = 0;
const liveTickets = new Set<number>();
const liveOperations = new Set<number>();

/** The oldest ticket the page may still name, or the next to be issued when none is live. */
const ticketFloor = (): number => (liveTickets.size ? Math.min(...liveTickets) : nextTicket + 1);

/** The oldest owner the page has not finished, or the next to be made when none is live. */
const operationFloor = (): number => (liveOperations.size ? Math.min(...liveOperations) : nextOperation + 1);

/** Both floors, as every call to the shell carries them: it keeps nothing below either. */
const floors = (): { ticketFloor: number; operationFloor: number } => ({
  ticketFloor: ticketFloor(),
  operationFloor: operationFloor(),
});

// An operation's calls go to the connection it was made on, which may be gone, and the last of them
// may be lost or never answered. So whenever the floors move, a check is due a while later: unless
// the connection the page follows has heard them by then — a call to it carried them and was
// answered — it is sent the floors alone (`vd_package_floors`), and the check comes round again,
// answered or not, until that connection says it has them. A false answer names a connection the
// shell no longer has, and ends the round unless the page follows another by then.
const FLOORS_CHECK_MS = 500;
let heard = { epoch: -1, ticketFloor: 0, operationFloor: 0 };
let floorsCheck: ReturnType<typeof setTimeout> | undefined;

/** The connection of generation `epoch` has heard `sent`, if it is the one the page follows. */
function heardAt(epoch: number, sent: { ticketFloor: number; operationFloor: number }): void {
  if (epoch !== connectedEpoch()) return;
  heard =
    heard.epoch === epoch
      ? {
          epoch,
          ticketFloor: Math.max(heard.ticketFloor, sent.ticketFloor),
          operationFloor: Math.max(heard.operationFloor, sent.operationFloor),
        }
      : { epoch, ...sent };
}

/** The floors moved: a check is due, unless one already is. */
function floorsMoved(): void {
  floorsCheck ??= setTimeout(checkFloors, FLOORS_CHECK_MS);
}

/** Sends the connection the page follows the floors it has not heard, and comes round again until it has. */
function checkFloors(): void {
  floorsCheck = undefined;
  const epoch = connectedEpoch();
  if (epoch === null) return;
  const sent = floors();
  if (heard.epoch === epoch && heard.ticketFloor >= sent.ticketFloor && heard.operationFloor >= sent.operationFloor) {
    return;
  }
  let gone = false;
  invoke<boolean>("vd_package_floors", { epoch, ...sent }).then(
    (noted) => {
      if (noted) heardAt(epoch, sent);
      else gone = true;
    },
    () => {},
  );
  floorsCheck = setTimeout(() => {
    floorsCheck = undefined;
    // A false answer ends the round for that connection only: one the page follows by now is checked.
    if (!gone || connectedEpoch() !== epoch) checkFloors();
  }, FLOORS_CHECK_MS);
}

/** Sends `cmd` to the connection of generation `epoch` with the page's floors; an answer means it heard them. */
function withFloors<T>(cmd: string, epoch: number, args: Record<string, unknown>): Promise<T> {
  const sent = floors();
  const call = invoke<T>(cmd, { epoch, ...args, ...sent });
  void call.then(
    () => heardAt(epoch, sent),
    () => {},
  );
  return call;
}

/** The number of a ticket this module issued (`request-<n>`). */
const ticketNumber = (ticket: RequestTicket): number => Number(ticket.slice("request-".length));

/** The page is done with `ticket`: no call names it again. */
const settleTicket = (ticket: RequestTicket): void => {
  liveTickets.delete(ticketNumber(ticket));
  floorsMoved();
};

/** One operation owner on the connection of generation `epoch`; the shell makes its own on first use. */
class ShellOperation implements TransportOperation {
  constructor(
    readonly epoch: number,
    readonly id: number,
  ) {}

  // Fire-and-forget, as the interface is: the shell's command answers at once, in the order the
  // page sent it, so a request issued after it meets the cancelled owner. A rejection is the shell
  // being gone, where nothing more can be sent anyway.
  cancel(): void {
    withFloors<void>("vd_package_cancel", this.epoch, { operation: this.id }).catch(() => {});
  }

  // The page is done with the owner whether or not the shell hears of it: the next request's
  // floor passes it.
  finish(): void {
    liveOperations.delete(this.id);
    floorsMoved();
    withFloors<void>("vd_package_finish", this.epoch, { operation: this.id }).catch(() => {});
  }
}

/**
 * The control package's transport on the connection the page follows now (`vdConnect`). With no
 * connection, every request is refused unsent by the shell.
 */
export function packageTransport(): PackageTransport {
  return new ShellTransport(connectedEpoch() ?? 0);
}

/** The package's transport over the shell, which also tells whether Console Lock stopped one of its writes: the
 *  page's own hold for the lock, or the shell holding it (`held`). Read when the request is stopped, not when its
 *  refusal is worded, so an unlock that arrives in between does not turn a lock's refusal into another failure. */
export interface PackageTransport extends Transport {
  readonly refusedForLock: boolean;
}

/** The connection the transports of `epoch` stand for (`Transport.connection`): one object per
 *  connection, the same for every transport the page makes on it, so the package orders the writes
 *  of one Recall Safe row across them. A new connection gets a new object. */
let connectionNow: { readonly epoch: number; readonly connection: object } | undefined;
function connectionOf(epoch: number): object {
  if (connectionNow?.epoch !== epoch) connectionNow = { epoch, connection: {} };
  return connectionNow.connection;
}

class ShellTransport implements PackageTransport {
  readonly #epoch: number;
  readonly connection: object;
  #refusedForLock = false;
  /** Tickets whose record the page made itself: they hold no slot in the shell. */
  readonly #local = new Set<RequestTicket>();
  /** The operations this transport made; no other is forwarded to the shell. */
  readonly #operations = new WeakSet<ShellOperation>();

  constructor(epoch: number) {
    this.#epoch = epoch;
    this.connection = connectionOf(epoch);
  }

  get refusedForLock(): boolean {
    return this.#refusedForLock;
  }

  createOperation(): TransportOperation {
    const operation = new ShellOperation(this.#epoch, ++nextOperation);
    liveOperations.add(operation.id);
    this.#operations.add(operation);
    return operation;
  }

  newRequestTicket(): RequestTicket {
    liveTickets.add(++nextTicket);
    return `request-${nextTicket}`;
  }

  getNumeric(address: ParameterAddress, request: TransportRequest): Promise<unknown> {
    return this.#request("getNumeric", address, undefined, request);
  }

  getText(address: ParameterAddress, request: TransportRequest): Promise<unknown> {
    return this.#request("getText", address, undefined, request);
  }

  getName(address: ParameterAddress, request: TransportRequest): Promise<unknown> {
    return this.#request("getName", address, undefined, request);
  }

  setNumeric(address: ParameterAddress, value: I64Text, request: TransportRequest): Promise<unknown> {
    return this.#request("setNumeric", address, value, request);
  }

  setText(address: ParameterAddress, value: string, request: TransportRequest): Promise<unknown> {
    return this.#request("setText", address, value, request);
  }

  /**
   * The page's parameter subscription (`vdParamsSubscribe`) to `addresses`, on the connection this
   * transport was made for: what the control package's Console Lock guard registers before it reads
   * the lock. The page holds one parameter subscription per connection and a registration replaces
   * the one before it, so only an operation outside a live session — which holds its own — registers
   * here. Each numeric notify is delivered as the package's notification, a name's as text; one on a
   * connection the page no longer follows is not delivered. A refused or failed registration rejects
   * with its own error, and nothing stays registered.
   */
  prepareSubscription(
    addresses: readonly ParameterAddress[],
    operation: TransportOperation,
    deliver: (notification: TransportNotification) => void,
  ): TransportSubscription {
    if (!(operation instanceof ShellOperation) || !this.#operations.has(operation)) {
      throw new OperationFailureError({ code: "internal_error", phase: "admission", progress: null });
    }
    const epoch = this.#epoch;
    const addrs = addresses.map((a): [number, number, number] => [a.paramId, Number(a.x), Number(a.y)]);
    let unsubscribe: (() => void) | null = null;
    let released: Promise<void> | null = null;
    // Let go once, whichever of the release and a registration still out gets there first.
    const letGo = (): void => {
      const own = unsubscribe;
      unsubscribe = null;
      own?.();
    };
    return {
      activate: async () => {
        const registered = await vdParamsSubscribe(addrs, (p) => {
          if (released || connectedEpoch() !== epoch) return;
          const address = { paramId: p.paramId, x: String(p.x), y: String(p.y) };
          deliver(
            p.valueStr !== undefined
              ? { kind: "text", address, value: p.valueStr }
              : { kind: "numeric", address, value: String(p.value) },
          );
        });
        unsubscribe = registered;
        // Released while it registered: let go of what the registration made.
        if (released) letGo();
      },
      // Let go at once, so a caller that ends the connection next has nothing registered behind it.
      release: () => {
        if (released === null) {
          released = Promise.resolve();
          letGo();
        }
        return released;
      },
    };
  }

  // A ticket is settled once a call on it has done what it asks: an adoption or a report that
  // succeeded, or a terminate, which is the last call the context makes. A failed adoption or report
  // leaves it live, since the context goes on to the next.

  async adoptResult(requestTicket: RequestTicket): Promise<void> {
    if (this.#local.delete(requestTicket)) return settleTicket(requestTicket);
    const adopted = await withFloors<boolean>("vd_package_adopt", this.#epoch, { ticket: requestTicket });
    if (!adopted) throw new Error("the result's slot could not be released");
    settleTicket(requestTicket);
  }

  async failDelivery(requestTicket: RequestTicket): Promise<void> {
    if (this.#local.delete(requestTicket)) return settleTicket(requestTicket);
    const reported = await withFloors<boolean>("vd_package_fail_delivery", this.#epoch, { ticket: requestTicket });
    if (!reported) throw new Error("the undelivered result could not be reported");
    settleTicket(requestTicket);
  }

  async terminate(requestTicket: RequestTicket): Promise<void> {
    try {
      if (this.#local.delete(requestTicket)) return;
      await withFloors<boolean>("vd_package_terminate", this.#epoch, { ticket: requestTicket });
    } finally {
      settleTicket(requestTicket);
    }
  }

  /**
   * One request: refused here when the operation is not one this transport made, or when the page
   * holds its writes; otherwise the shell's record, passed on once a write the shell held for
   * Console Lock has its announcement handed on.
   */
  async #request(
    method: Method,
    address: ParameterAddress,
    value: string | undefined,
    request: TransportRequest,
  ): Promise<unknown> {
    const { operation, requestTicket } = request;
    if (!(operation instanceof ShellOperation) || !this.#operations.has(operation)) {
      throw new Error("the operation was not created by this transport");
    }
    if (value !== undefined && deviceWritesRefused()) {
      if (deviceWritesHeld()) this.#refusedForLock = true;
      this.#local.add(requestTicket);
      return refusedHere();
    }
    const reply = await withFloors<ShellReply>("vd_package_request", this.#epoch, {
      operation: operation.id,
      ticket: requestTicket,
      method,
      paramId: address.paramId,
      x: address.x,
      y: address.y,
      value: value ?? null,
    });
    if (reply.held) {
      this.#refusedForLock = true;
      await untilHandedOn(reply.held.fetch ?? undefined, this.#epoch);
    }
    return reply.record;
  }
}

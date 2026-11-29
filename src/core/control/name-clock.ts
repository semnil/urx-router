// One ordering for the names the unit announces and the names a read asks it for: each takes the
// next tick, so Live sync's capture can tell, at one address, whether the unit announced a rename
// after the read asked for that name — and the announcement is the newer word — or before it, when
// the read's answer is.

let tick = 0;

/** The next tick of the name ordering. */
export const nameTick = (): number => ++tick;

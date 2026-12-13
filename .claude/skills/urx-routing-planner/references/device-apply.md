# Applying a plan to the hardware

URX Router does the protocol work; the plan is the only thing that crosses the
boundary. There are two surfaces: the **browser demo** (a viewer — visualize the
routing, no device write) and the **desktop app** (full file IO + device write /
Live sync). Present both to the user and let them choose.

## 1. Visualize the routing (browser demo, no hardware)

Encode the plan into a deep link and open it:

```sh
python scripts/plan_tool.py url plan.json
# -> https://urx-router.semnil.com/?plan=z<base64url of raw-deflated JSON>
```

Opening that URL loads the plan straight into the viewer and draws the node
graph. If the plan has routing problems the viewer shows a copyable report
instead of loading (see the self-correction loop in SKILL.md).

Note: the public demo serves the compressed `z` links this tool emits. What they
need is a current browser — `DecompressionStream("deflate-raw")`, i.e. Safari
16.4+ or any current Chrome / Edge / Firefox — and a desktop build from v1.2.0 on
(older ones report a `z` link as malformed). For a local checkout, `pnpm dev`
serves it at `http://localhost:5173/?plan=…`. Pass `--base` to point at a
different host.

## 2. Write to the device (desktop app)

The desktop app reflects a plan to a connected URX. Steps for the user:

1. **Prerequisites:** Yamaha's Device Center (broker) is running and the URX is
   connected over USB. On first launch the app shows a one-time consent gate
   (device writes overwrite the mixer; the protocol was reverse-engineered) —
   accept it to continue.
2. **Open the plan:** save the skill's plan JSON to a file, then in the desktop
   app use **File → Open** and pick it. The graph and CONSOLE views populate.
3. **Reflect to hardware**, via the **Device** menu:
   - **Write to device** — a one-shot push, and the only way to put an opened plan
     on the unit. It reports how many settings differ
     and overwrites the device's current settings with the plan. It asks first
     when the unit's firmware is not the version the app was tested with, and when
     the unit runs a different sample rate than the plan. With the unit's
     SETUP > Follow USB off, that is a yes/no before re-clocking it (which interrupts
     audio for a moment); to keep the unit's rate instead, set the plan's **Rate** to
     it before writing. With Follow USB on, a write of the plan's rate would go back to
     the rate the unit was running a moment later, so the app offers three answers:
     write at the unit's rate, turn Follow USB off and write the plan's, or cancel.
   - **Live sync** — a continuous toggle that STARTS by reading the unit into the
     plan: the unit's values replace the opened plan's rather than the plan's being
     written. It asks before discarding only when the plan has unsaved edits, so a
     plan just opened from a file is replaced without a prompt. From then on, further
     edits reflect to the device as you make them (and the board follows the device's
     own knob/LCD moves).

   To apply a plan and keep editing it live: **Write to device first, then turn on
   Live sync**.
4. **Fetch from device** goes the other way — it reads the device's current state
   back into a plan, useful as a starting point to edit. Where the unit holds an
   output's two halves apart — a swap, two sources, one half empty on MAIN / LINE,
   a USB output, MONITOR, STREAMING or a microSD Rec track pair — the fetched plan
   carries `lanes` on those wires and the board draws one line per half, lettered
   L / R. No write sends such an output — neither half — so the unit keeps the halves
   it holds there, and Write to device names it as not written. Drawing any source onto
   such an output in the app replaces its halves with that one source in order, which
   the next write sends. From the moment Live sync starts, deleting one of its two
   connections, or an undo that would hold its halves apart differently, is held back, so
   the plan and the unit stay together — draw one source onto it instead.
5. **Scope** (Preferences → *Device read / write* → *Scope*) governs Fetch, Write
   and Live sync alike. The default *All supported* covers the whole plan;
   *Scene only* leaves the URX's device-wide settings untouched — monitor, phones,
   the microSD recording sources, the oscillator and the sample rate. Output patches
   and the STREAMING source are inside a scene since System firmware V1.5, so *Scene
   only* writes them; a plan whose point is a monitor source or a microSD recording
   source does not reach the unit until the scope is *All supported*.

When a dynamics value or a GEQ gain needs rounding to a step, an exact midpoint goes to
the lower value. GEQ gain and Limit edits use the same rounding as the write; the rounded
values determine linked-side edits and the twelve-band limit. A GEQ gain read from the unit
is kept until an edit or write needs rounding.

A write leaves out an HPF frequency outside 40–120 Hz: the unit's own knob sets 20–600 Hz
since System firmware V1.5, but the device connection refuses a write outside that window. The
status line names the channels left out, and the unit keeps its own value there. During Live
sync the Inspector offers 40–118 Hz for the same reason.

An EQ 1-knob that is on at Intensity with an `eqOneKnobBase` (plan-schema.md) gets its base curve written
before its level, and its level written twice — a neighbouring value first, then the plan's — since
the unit computes the bands from the base only at a level that changes. Write to device and Live
sync do the same.

A unit under **Console Lock** (SETUP > [Console Lock], System firmware V1.5) gets no write from
the app. Write to device reads the lock first and writes nothing to a locked unit; a lock that
arrives while it writes stops it at the next command. Once the unit is unlocked, Write to device
compares the unit with the plan again and sends what differs then inside the Scope (step 5), which
includes a setting already sent before the lock and changed on the unit since. During Live sync an edit that would write to the unit is put back
unsent while it is locked; an edit that writes nothing (a node moved, a note) stands. The app never
locks or unlocks the unit, so have the user unlock it on the unit itself.

A write carries the input stage (+48V, gain, Clip Safe, HI-Z) of the jacks and sources
some channel of the plan reads; a jack or source no channel reads keeps what the unit
holds. On URX44 the jack and source addresses are the URX44V's and are not yet
verified on that unit, so have the user check the input gain on the unit's INPUT
screen after a write there.

Only parameters confirmed against the device are written. The raw-encoded advanced
effects (SSMCS / FX / insert FX, see plan-schema.md) are written in the device's
own internal units, and writing an effect **selector** resets that effect's
parameters on the unit — have the user check those on the device.

The browser demo never writes to hardware — device control is desktop-only.

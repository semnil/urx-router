# URX Router plan JSON — schema

A plan is the public, versioned document URX Router saves and loads. It carries
only the user's routing/parameter choices — no control-protocol detail. The app
translates a plan into device commands itself, so authoring a plan never requires
any private protocol knowledge.

## Top-level shape

```json
{
  "format": "urx-router-plan",
  "version": 7,
  "modelId": "URX44V",
  "sampleRate": 48000,
  "connections": [ ... ],
  "nodeParams": { "ch1": { ... } },
  "nodeNames": { "ch1": "Lead Vox" },
  "nodeColors": { "ch1": "#4a78c0" },
  "positions": { "ch1": { "x": 120, "y": 80 } },
  "hidden": [],
  "notes": {},
  "noteCollapsed": []
}
```

Only `format`, `version`, `modelId`, and `connections` are required. Everything
else defaults when omitted, so a minimal plan is just those four keys plus the
wires you want. Prefer minimal plans: omit `positions` (the app auto-arranges) and
any param you are not deliberately setting.

**What omission means on the wire.** The loader COMPLETES a document from the
model's factory values, so an omitted key is a key the panel shows and the write
sends — the same value in both places. It does not leave the unit's own setting
alone; the app's write confirm names every strip whose values the document did not
describe, and writing anyway replaces them with the factory ones. A plan that has
to keep what the unit currently holds must carry those values: fetch the plan from
the unit and edit that.

- `format` — always the string `"urx-router-plan"`. Anything else and the app
  refuses the document before it looks at the routing.
- `version` — always `7` for a plan written today. A document tagged newer than
  the app's version is refused; an older one is migrated forward on load, and an
  absent one reads as current. A version-1 document's FX parameters stored under
  their old shared names (`lpf`, `hpf`, … and a Ping Pong `delay`) move to the names
  the build reads; the validator names each one.
- `modelId` — `"URX22"`, `"URX44"`, or `"URX44V"`. Any other string is refused.
- `sampleRate` — Hz, one of `44100, 48000, 88200, 96000, 176400, 192000`
  (default `48000`; any other value, `96` written in kHz included, loads as `48000`,
  which the validator says). Some features (insert FX, FX2, stereo-channel EQ)
  warn/disable above 96 kHz — the app shows those notes; the plan still loads.
  Pitch Fix stops lower: it runs only up to 48 kHz, so it is unavailable at 88.2 /
  96 kHz too, while the other insert effects run up to 96 kHz. No load note and no
  validator warning says so; only the node's own controls in the app show it forced
  off. Flex12GEQ (`eqType` 2) runs only up to 48 kHz as well — see `eqType` below.
- `scope` — **never author it**; it appears only on a plan the user saved
  scene-scoped (Preferences → *Plan files* → *Save scope*, which also applies to
  the share URL and the JSON download). Such a document carries `"scope": "scene"`
  and deliberately omits `sampleRate` plus everything the URX keeps outside a
  scene: the microSD record assigns (`record` wires), the monitor source selects,
  the oscillator bus assigns, the monitor / oscillator node params, the streaming
  delay's frame rate and the microSD track count. From `"version": 6` its output
  patches (`patch` wires) and its STREAMING source and delay are in the document —
  a scene keeps them since System firmware V1.5. A scene plan of **version 5 or
  lower** was saved by URX Router 1.18.6 or earlier along the boundary before
  that: it also omits every `patch` wire, the streaming source select, the whole
  streaming delay and the STREAMING colour, so it is not missing its output
  patches — they are out of its scope. Opening either keeps the current plan's
  values for what its own boundary leaves out (the scene-recall semantic), and only
  when the model matches. Emit full plans yourself.

## connections

Each wire is one object:

```json
{ "from": "ch1:out", "to": "bus.mix1:in", "kind": "send", "params": { "level": -6, "pan": 0 } }
```

- `from` / `to` — `"nodeId:portId"` refs. Use the exact ids from the model
  reference (`references/model-<id>.md`). Outputs use port `out`, inputs `in`.
- `kind` — must equal the kind the model declares for that route. The model
  reference groups every legal route by kind; copy it from there. Kinds:
  - `source` — input → channel select (single-input).
  - `patch` — bus → physical/USB output select, and channel → output (a direct
    out). Single-input, except that an output also takes a MONO IN pair as two
    wires (below).
  - `record` — channel/bus → microSD record-track select (single-input).
  - `key` — channel/bus → ducker side-chain select (single-input).
  - `send` — channel/FX → bus summing send (many allowed; carries level/pan/tap).
  - `sendSwitch` — ON/OFF assign into a bus, no level/pan (e.g. MIX → STEREO
    "TO ST", oscillator assigns).
- `params` (optional) — per-wire values, see below. Leave the key out for a wire
  with none: `"params": null` is not an omission, and the app drops the whole wire
  (`plan_tool.py` warns about it).
- `lanes` (optional, version 7) — only on a wire into an output whose L and R
  halves hold something other than one source's L and R in order; see "An output's
  halves held apart" below. Leave it out on every other wire.

**Single-input rule:** a `source`/`patch`/`record`/`key` destination accepts at
most one incoming wire. Two wires into the same `:in` of that kind is the
`singleInput` validation error — except an output (`out.usbmain_*:in` /
`out.usbsub:in`, `out.main:in` / `out.line:in`), which takes one source OR the two
channels of one MONO IN pair (`ch1:out` + `ch2:out`, and on URX44 / URX44V `ch3:out`
+ `ch4:out`), in either order. At a USB output that pair is the unit's `CH 1/2` /
`CH 3/4` selection; at every output it is written L = the first channel's slot, R =
the second's. Any other set of wires into an output is the `monoPairOnly`
validation error.

**An output's halves held apart (`lanes`).** The unit stores the patch of
`out.main` / `out.line`, the source of every USB output, of `bus.mon1` / `bus.mon2`
and of `bus.stream`, and each microSD Rec track, as two halves, and holds any pair
of halves a write gives it — a swap, two different sources, one half empty — though
its own lists offer only one source in order (and a MONO IN pair on a USB output).
A plan holds such a shape as wires carrying `lanes`: the receiver's halves the
wire feeds (`"L"`, `"R"` or both), each with the part of its source it takes —
`"L"` or `"R"` for a bus or a stereo channel, or `"M"` for a mono channel
(`ch1`…`ch4`, URX22 `ch1` / `ch2`), which has one side, wherever it feeds. At a
record track pair a mono channel is held per channel too: the record list names a
MONO IN pair by its first channel (`ch1`, `ch3`), but CH 2 on a track is a lane from
`ch2:out` itself (`"M"`, kind `record`) — a route no rule lists, which only a lane
may take (the model references say "`ch2:out` … only as a lane"; a plain wire there
is `noRule`). The pair in order (CH 1 on L, CH 2 on R) is the one plain wire from
`ch1:out`, and CH 1 on both tracks is `{ "L": "M", "R": "M" }` from `ch1:out`.

```json
{ "from": "bus.stereo:out", "to": "out.main:in", "kind": "patch", "lanes": { "L": "R", "R": "L" } }
```

That is MAIN OUT with STEREO's sides swapped. CH 1 on USB MAIN A's L half with
MIX 1's R side on its R half is two wires, each naming its half:

```json
{ "from": "ch1:out", "to": "out.usbmain_a:in", "kind": "patch", "lanes": { "L": "M" } },
{ "from": "bus.mix1:out", "to": "out.usbmain_a:in", "kind": "patch", "lanes": { "R": "R" } }
```

and a half no wire names is empty. The models' route references mark the receivers
that take lanes ("L and R halves may be held apart"); `models.json` `laneSources`
lists, per receiver, the parts each source may take. The rules, each refused at load
as `laneShape` on every wire into that receiver:

- lanes only on those receivers — never on a channel's input source, a ducker key
  or a send;
- once one wire into a receiver carries lanes, every wire into it does, and no half
  is named twice;
- a part the source has: `"M"` on a mono channel, `"L"` / `"R"` on a bus or a
  stereo channel;
- never the ordinary shapes spelled as lanes — one source's `L`→`L` and `R`→`R`, a
  mono channel's `M` on both halves of a USB or an analog output, or a MONO IN pair
  primary on L and partner on R (at an output its two plain wires, at a record
  track pair the primary's one plain wire). Write those as ordinary wires.

A `lanes` that is not an object naming `"L"` and / or `"R"`, each `"L"`, `"R"` or
`"M"`, makes the app drop the whole wire (`plan_tool.py` warns). Do not author lanes
to express what the unit's own list offers; they exist so a plan fetched from a unit
in such a state keeps it. The app writes nothing to a receiver whose wires carry
lanes: the unit keeps the halves it holds there, and Write to device names it.

**STREAMING always has one source:** `bus.stream:in` takes exactly one of
`bus.stereo:out`, `bus.mix1:out`, `bus.mix2:out` (or, its halves held apart, lanes
from those three and no other) — the unit's own list offers no None. A plan that gives it no wire is completed on load with
`bus.stereo:out -> bus.stream:in` (the factory selection) and the app says so on its
status line, and its write confirm names STREAMING when the write would move the unit
onto that source; the validator reports it as a wire the app adds. To route MIX 1 or
MIX 2 to STREAMING, list that one wire and no other into `bus.stream:in`. In the app,
drawing another source onto STREAMING replaces the one it holds, and its last wire
cannot be deleted.

**Fixed sends:** the model reference marks some `send`/`sendSwitch` routes
`(fixed)` — the channel/FX main paths into STEREO, the CH→MIX/FX sends, and
MIX→STEREO. They are always present (the app seeds them into every plan) and
cannot be removed; you only set their `params` (e.g. raise a send `level`, or
turn a `sendSwitch` `on`). A fixed wire you leave out keeps the app's seed: unity
for a channel's main path into STEREO, `-96.5` (off / -∞) for every other fixed
send, and off for MIX→STEREO. **Listing one is not the same as leaving it out** —
a listed send into a MIX or FX bus with no `level` loads at 0 dB (unity) — the load
writes that level into the plan and the validator warns that it does — so list a fixed
send only with the params you mean. A listed main path into STEREO with no `level` is the
channel's fader at unity, as the seed is. Either way the level is the app's rather than the document's, and
the write confirm names the strip when writing it would move the unit.

### connection params (ConnParams)

- `level` — fader/send level in **dB**. Real range about `-96 … +10`, on a fixed
  grid (…, -6, -5, -4, -3.2, -2, -1.2, -0.4, 0, 0.4, 1.2, 2, …). The off / -∞ notch
  is `-96.5`. **Prefer a real grid value — a loaded plan is NOT snapped.** The app
  snaps what its own controls author, but a level arriving in a plan document only
  has to be a finite number, so an off-grid `-15.0` is kept as written. It is
  written to the unit exactly (`-15.0` dB) and the unit keeps it — measured. What
  diverges is the SCREEN: the fader has no detent there, so it shows the nearest
  one, and the first touch of that control snaps the value onto the grid. Emit a
  grid value and the plan, the display and the unit all say the same thing. A
  channel's own fader (its main path into STEREO) goes out in 0.01 dB steps, a tie
  between two steps rounding down (`0.005` goes out as `0`, `-0.005` as `-0.01`).
- `pan` — `-63` (hard left) … `0` (center) … `+63` (hard right). Sends default to
  center. A channel's own pan goes out in whole steps, a tie rounding down (`0.5`
  goes out as `0`, `-0.5` as `-1`).
- `tap` — `"pre"` or `"post"` (default post). Only MIX/FX sends carry a tap. Note:
  CH→FX taps are read-only on the device (the app shows the field but cannot write
  PRE there); CH→MIX and FX→MIX taps are writable.
- `on` — `true`/`false` for fixed sends and `sendSwitch` assigns (e.g. enable
  MIX→STEREO). Absent = on, except MIX→STEREO which ships off.
- `oscL` / `oscR` — oscillator assign: which of the destination's L/R channels are
  on. Stereo buses use both; mono FX buses use `oscL`.

## nodeParams

Per-node settings, keyed by node id. All fields optional; an absent field keeps
the device default. Every on/off field below — a switch such as `on`, `hpf`,
`stereoLink`, the compressor's `autoMakeup` or an EQ band's `on`, at the top level
or inside a group — is written `true` / `false`: a number there loads converted —
`0` to off, any other number to on, which is how the write sends it — and
`plan_tool.py` warns about each one it converts. The full set:

**Stable, human-readable (author these freely):**
- `on` — channel / STEREO master / FX channel / MONITOR on. `false` = muted.
- `hpf` (bool), `hpfFreq` (Hz, default 80): one of the sixty stops of the unit's knob since
  System firmware V1.5 — 20 / 21.2 / 22.4 / 23.6 / 25 / 26.5 / 28 / 30 / 31.5 / 33.5 / 35.5 /
  37.5 / 40 / 42.5 / 45 / 47.5 / 50 / 53 / 56 / 60 / 63 / 67 / 71 / 75 / 80 / 85 / 90 / 95 /
  100 / 106 / 112 / 118 / 125 / 132 / 140 / 150 / 160 / 170 / 180 / 190 / 200 / 212 / 224 /
  236 / 250 / 265 / 280 / 300 / 315 / 335 / 355 / 375 / 400 / 425 / 450 / 475 / 500 / 530 /
  560 / 600. A value between two stops opens at the nearer one, so the earlier firmware's
  120 opens as 118. **Author 40–118 for a plan meant to be written to the unit**: the device
  connection refuses a write outside 40–120 Hz, so a stop outside that window stays in the
  plan and is left out of the write (the app's status line names the channels).
- **The input stage is on the jack or the source, not on the channel.** A MIC/LINE
  input node (`in.micline_1_2`, `in.micline_3_4`) holds its two jacks' keys, `L`
  the first jack and `R` the second: `gainL` / `gainR` (A.Gain, -8 … +70 dB; -8 … +40
  while that jack's HI-Z is on), `phantomL` / `phantomR`, `clipSafeL` / `clipSafeR`
  (bool), and `hiZL` / `hiZR` (bool) on a jack carrying HI-Z — jacks 3 and 4 on
  URX44/44V, jack 2 on URX22. A digital source node (`in.aux`, `in.usbmain_a`, …)
  holds `dGain` (D.Gain, -24 … +24 dB). A channel applies the one it reads through its
  `source` wire: a mono channel the jack its position names (CH 1 → jack 1, the `L`
  side), a stereo channel on MIC/LINE the pair's `L` jack, a channel on a digital
  source that source's `dGain`; a channel on no source has no input stage. Channels
  reading one jack or source share its value. A gain past its range opens at the
  nearer end, and the app sends a gain in whole dB, a half-dB tie rounding down. `phantom*` and `hiZ*` are never on together: on a jack with its HI-Z
  on, the app opens the plan with that jack's +48V off and its gain bounded to +40,
  and `plan_tool.py` warns about both. A key on the wrong node — a jack key off a
  MIC/LINE node, HI-Z on a jack without it, `dGain` off a source — is dropped on load.
- `phase`, `phaseL`, `phaseR` (bool) — the channel's polarity invert.
- **A channel written with `gain` / `phantom` / `clipSafe` / `hiZ`** (the form a
  version-4 document used) loads with each moved onto the jack or source the
  channel's index addressed — CH n's to jack n, a stereo channel's `gain` to the
  D.Gain of its model's legacy source (URX44/44V: CH 5/6 AUX, CH 7/8–11/12 USB MAIN
  A–C; URX22: CH 3/4 AUX, CH 5/6–9/10 USB MAIN A–C) — whatever source the channel is
  wired to; a value the document also writes on the input node wins, and a key that
  addresses nothing is dropped. `plan_tool.py` reports each move and drop. Write new
  plans with the input-node keys.
- `level` — a node-level fader in dB (e.g. monitor level).
- `pan` — output-bus master balance (STEREO / MIX), `-63` … `0` … `+63`. Absent =
  center. Distinct from a send's `pan`, which is a connection param.
- `eqOn` (bool); `eqBands` — array of up to 4 `{ on, type, freq, q, gain }`
  (freq Hz 20–20000, q 0.50–16.00, gain ±18 dB; `type` is the filter-type enum —
  0 Peaking / 1 Shelving / 2 HPF or LPF — on the LOW/HIGH bands only: a `type`
  on one of the two mid bands is never sent, and the load removes it).
- `eqOneKnob` — `{ on, type, level }` (type 0 Intensity / 1 Vocal / 2 Loudness;
  level 0–100). When on, the device drives the 4 bands, so do not also set
  `eqBands`.
- `eqOneKnobBase` — the EQ 1-knob's base curve, the curve an Intensity level scales:
  `{ low, lowMid, highMid, high }` in dB (±18). Each band in effect is its base gain ×
  level / 50, rounded to 0.1 dB and held within ±18 dB. The write sends it only while
  `eqOneKnob.on` is true and `eqOneKnob.type` is 0, after the type and before the level,
  and writes a neighbouring level just ahead of the level so the unit computes the bands
  from it. Absent = the unit keeps the base it holds. Switching the 1-knob on, or writing
  Intensity as the type, makes the unit replace the base with the gains in effect, which
  is why a Fetch reads it only while `eqOneKnob.on` is true, and why the app's own switch
  of either lets it go.
- `eqType` — an output bus only (`bus.stereo`, `bus.mix1`, `bus.mix2`; System firmware
  V1.5): 0 = 4band PEQ, 2 = Flex12GEQ. Absent = 4band PEQ. **Flex12GEQ runs at 48 kHz and
  below**: keep 0 in a plan whose `sampleRate` is higher — the unit offers no Flex12GEQ there,
  the app holds the type read-only and writes no type, and a rate raised in the app puts the
  bus back to 0 with every `geq` band at 0. Switching the type on the unit, either way, also
  turns `eqOn` and every `geq.sides[].on` on and, on a MIX, `geq.link` to 0, and puts each
  `eqBands` entry's `on`, `q`, `freq` and `gain`, the LOW and HIGH bands' `type`, and
  `eqOneKnob.type` and `eqOneKnob.level` back to their factory values (true; 0.71; 125, 1000, 4000
  and 10000 Hz; 0; 1; 0; 0); a switch to 2 made with `eqOneKnob.on` true also turns it false. A
  switch written over the control link turns `eqOn` and every `geq.sides[].on` on and, on a MIX,
  `geq.link` to 0 as well, either way (measured on a URX44V, System 1.5.0.1, on all three
  buses); only a switch to 2 puts back the same `eqBands` and `eqOneKnob` values. (Measured
  with System 1.5.0.1 and `eqOneKnob.on` false: on a URX44V, the unit's switch on `bus.stereo` and `bus.mix1`
  both ways and on `bus.mix2` to 2, and the link's switch to 2 on `bus.stereo` and `bus.mix1`; on
  a URX22, the unit's switch to 2 on `bus.stereo` and `bus.mix1`. With it true — the URX44V's
  `bus.stereo` switched by the unit and over the link and its `bus.mix1` by the unit, each to 2 —
  every band's `on` and the HIGH band's `type` already held their factory values, so whether those
  are put back then is unmeasured.) A plan meant to match the unit after a switch on the unit
  writes those too. After a switch to 0 its `eqOn`, `eqOneKnob`
  and `eqBands` still reach the unit (`eqBands` only while `eqOneKnob.on` is false) and its `geq`
  does not, since `geq` is sent only for a Flex12GEQ bus (see `geq`). The app's own switch does
  what the unit's does, either way: it puts `eqBands` and `eqOneKnob` back to those factory
  values, lets `eqOneKnobBase` go, and turns `eqOn` and every `geq.sides[].on` on and, on a MIX, `geq.link` to 0.
  While a bus runs one type, the other type's values stay in the plan and do not reach the
  signal; `eqBands` / `eqOneKnob` are the 4band PEQ's.
- `geq` — that bus's Flex12GEQ: `{ link, sides: [L, R] }`, each side `{ on, limit, bands }`
  and `bands` 31 `{ gain }` from 20 Hz to 20 kHz on the 1/3-octave series (20, 25, 31.5, 40,
  50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1k, 1.25k, 1.6k, 2k, 2.5k,
  3.15k, 4k, 5k, 6.3k, 8k, 10k, 12.5k, 16k, 20k). `link` 0 off / 1 L → R / 2 R → L (factory
  0 on every bus): while it is on, the unit keeps the two sides' bands and limits
  equal, so write them equal. `on` is the side's [GEQ] (bool). `limit` 0 = ±15 dB / 1 =
  ±12 dB / 2 = ±6 dB / 3 = −24 … 0 dB. `gain` in dB on 0.5 dB steps inside the side's
  limit. **At most twelve bands of a side away from 0 dB**, as on the unit's own screen. The
  load bounds a gain to its side's limit and rounds to the nearest 0.5 dB step, with an exact
  midpoint going to the lower value. Past twelve it takes the bands nearest 0 dB to
  0 dB (the higher band first between two equally far); `plan_tool.py` warns about each. The
  values — `link` and each side's `on` and `limit` included — are sent only while `eqType` is
  2 and `sampleRate` is 48 kHz or below. **On `bus.stereo` only the 20 Hz band
  (`bands[0]`) reaches the unit**: the device connection takes no write to the other thirty,
  so they stay in the plan, the write leaves them out and the unit keeps its own.
- `gate` — `{ threshold, range (dB), attack, hold, decay (ms) }`; `gateOn` (bool).
  Every time value — the `gate`'s `attack`, `hold` and `decay`, the `comp`'s
  `attack` and `release`, the `ducker`'s `attack` and `decay` — is a stop of the
  unit's own table rather than a free range (`leafRules` in `models.json` lists
  each table): attack 0.092–80 ms, hold 0.02–1960 ms, gate decay and comp release
  9.3–999 ms, ducker decay 1.3–5000 ms. A value between two stops is moved on load
  to the nearer stop, which is what the write sends, so write one of them.
- `comp` — `{ threshold, ratio, knee (0/1/2), gain, attack, release,
  autoMakeup, oneKnob, oneKnobLevel }`; `compOn` (bool).
  `ratio` is a ladder of stops rather than a free range: 0.05 spacing from 1.00
  to 4.00, then 0.1 to 5.0, 0.2 to 7.0, 0.5 to 10, 1 to 20, 2 to 40, 5 to 70,
  10 to 100, then 150, 200, 300, 500 and the top stop. A value between two stops
  is moved on load to the nearer stop, which is what the write sends, so write one
  of them.
  The top stop is the unit's `INF:1` and is written as **655.35** (JSON has no
  infinity to carry).
  With `oneKnob` true the unit runs the compressor from `oneKnobLevel` alone:
  switching the knob on sets `attack` to **24.87**, `release` to **295.5** and
  `autoMakeup` to false, and nothing on the unit moves them while it stays on, so
  the load sets a plan's to those values wherever its `oneKnob` is true (an absent
  key counts as its factory value). `threshold`, `ratio`, `gain` and `knee` are the
  unit's to compute from the level and are not sent while the knob is on — write a
  1-knob COMP as the switch and the level.
- `ducker` — `{ threshold, range (dB), attack, decay (ms) }`; `duckerOn` (bool).
  Set these under the **ducker node's id** (`out.ducker1` …, kind `ducker` in
  the model reference), never under the channel it ducks — a channel id
  carrying `duckerOn` loads but has no effect. The `key` wire only picks the
  trigger; the ducked signal is always the ducker's own channel. `threshold` and
  `range` go out in whole dB, a half-dB tie rounding down (`-40.5` goes out as
  `-41`), so write whole dB.
- `compEqType` — 0 COMP→EQ, 1 SSMCS.
- `recPoint` — channel record/direct-out tap: 0 PRE GATE / 1 PRE COMP / 2 PRE EQ /
  3 PRE INS FX / 4 PRE FADER on a MONO IN (no PRE EQ while `compEqType` is SSMCS),
  2 PRE EQ / 4 PRE FADER on a stereo channel; absent = PRE FADER. A stage the
  channel does not offer opens at PRE FADER — a PRE EQ in SSMCS mode at PRE COMP.
- `stereoLink` — stereo-link a MONO IN pair (set on the odd/primary channel).
  A linked pair holds one set of values, the primary's: everything but `stereoLink`,
  `panBal`, `phase` (the input stage is on the jacks and sources, outside the pair) and the
  insert effect is the pair's, and so are its sends' `level`, `on` and `tap` (and
  `pan` in BAL). Writing the values on the primary alone is enough — the load copies
  them onto the secondary, which then holds the primary's rather than its own
  factory values — and a secondary written differently is overwritten the same way
  (the validator warns that the app copies it).
- `panBal` — 0 PAN / 1 BAL for a linked pair, on the primary. An unlinked pair
  holds PAN (the unit's control exists only while the pair is linked), so a
  document carrying BAL there opens at PAN.
- `busType` — MIX 1/2: 0 VARI / 1 FIXED. On a FIXED bus a send into it keeps only
  its `on`: the unit takes it after the source's fader at a fixed level, placed by
  the source's own PAN / BAL, so the send's `level`, `pan` and `tap` have no effect — no
  pre-fader send into a FIXED bus is possible. `panLink` (bool): while it is on, the
  unit holds each send's `pan` into that MIX at its source's own PAN / BAL and the app
  writes none, so the load sets each send `pan` into a linked MIX to its source's —
  the `pan` on that source's wire into `bus.stereo:in`, 0 where there is none, each
  member of a linked pair its own — and says so; `plan_tool.py` warns about every one
  it sets. Write them at that value, or leave them out. The app writes `panLink` under
  either `busType`; the unit's own screen offers it under VARI only and turns it off
  when the bus goes FIXED. Changing `busType` in the app's Inspector does what the
  unit does: every send `level` into that MIX goes to -∞, every send `on` to false
  under FIXED and true under VARI, and FIXED sets `panLink` false — so a plan that
  needs FIXED or VARI with its own sends carries `busType` in the document rather
  than having it changed in the panel after loading.
- `osc` — `{ on, level (-96…0 dB), mode (0 Sine/1 Pink/2 Burst), freq (Hz),
  width, interval (s) }`.
- `cueInterrupt`, `mono` (bool, monitor buses); `phonesLevel` (0.0–10.0).
- `delay` — STREAMING bus: `{ on, time (ms, 1–1000), frameRate (enum 0–7) }`.
- `insertFx` — insert-effect selector enum (-1 = none). **Writing a selector is
  destructive and cannot be undone:** the device refills that effect engine's
  whole parameter array with the new type's factory defaults, and selecting the
  previous type back only refills it with *that* type's defaults — whatever the
  user had set is gone. The engine is shared working area, so it can also discard
  settings belonging to another channel using it. Author `insertFx` only when the
  user asked to change the insert effect — and note that omitting it does not
  leave the unit's effect alone: the factory value is filled in and sent like any
  other key. `fxEffect.type` below carries the same rule.
  **One slot per effect family, device-wide** (user guide Effect list, "Number of
  simultaneous uses: 1 slot"): the four guitar amps share one slot across the MONO
  IN channels, Pitch Fix another, the two companders a third, and the Multi-Band
  Compressor and companders share one slot across all MIX / STEREO outputs. Two
  nodes selecting into the same slot is a plan the unit cannot run — the app warns
  on load and `plan_tool.py` warns too. Where the two effects lay the slot out
  differently (two different guitar amps, or a compander beside the Multi-Band
  Compressor), the app REFUSES the document instead and `plan_tool.py validate`
  exits non-zero (`[insertFxLayout] <node> <effect>, <node> <effect>`): the unit
  keeps both selections and runs the one written last, and the app writes none of
  that slot's values while both stand. A STEREO-linked pair counts as one node. Stereo input channels have no insert FX at
  all, so an `insertFx` on one is ignored.
  **A MONO IN pair whose `stereoLink` is `true` takes a compander and nothing
  else** (same Effect list: the guitar amps and Pitch Fix "cannot be used when
  Signal Type is stereo"), and the pair holds one effect between its two channels.
  The unit keeps ONE selector, one bypass and one engine for such a pair, so
  **`insertFx`, `insertFxOn` and `insertFxParams` must all three match across the two
  members** — author them on both or on neither. The engine values match as the unit takes
  them: a compander's are written on their step (the nearest step, a tie going to the lower
  one; the slot's `step` in `models.json`), so two values that reach the unit
  as one match. Omitting one side is not "on
  neither": the app compares the pair as the fill leaves it, which gives the absent
  member the factory value (No Effect), so the two members disagree. A pair that
  disagrees describes no state the unit can be in, so the app REFUSES the document —
  nothing is loaded or written — and `plan_tool.py validate` exits non-zero naming
  the keys (`[insertFxPair]`). WHICH effect is legal there it still cannot see: the bundled
  data carries each selector's engine slots, not the menu a node or a linked pair may
  choose from.
  Changing `stereoLink` in either direction clears the pair's insert effect on the unit.
- `insertFxOn` — insert-effect ON/OFF (bypass), `true`/`false`. The device
  re-engages it whenever an effect is (re)selected; it only applies (and is only
  written) while an effect is selected.
- `sdRecTrackCount` — even 2–16. **Never written to the device**: a write does
  reach the unit, but the broker refuses every value above two tracks, so the app
  reads it back and emits nothing. Set it on the unit's front panel. In a plan it
  only gates how many record-track slots show. The rate caps it — 16 up to 48 kHz,
  8 at 88.2 / 96 kHz, 2 above — and a count above the cap at the plan's rate loads
  lowered to it (the validator says so).

**Raw-encoded — author with caution (see warnings):**
- `ssmcs` — the SSMCS channel-strip values are RAW broker integers on a non-public
  curve.
- `fxEffect` — the FX bus effect. Its `type` (the EFFECT TYPE selector) is a plain
  value, but the `params` map holds raw per-effect values keyed by the device's array
  slot. Array slots 1 (`on`) and 2 (`level`) are not fields here: no control of the
  unit's own reaches either, so the app neither reads nor writes them, and a document
  naming one names nothing — the load removes the key.
- `insertFxParams` — insert-FX engine values are raw slot integers. Two switches in
  here decide whether OTHER slots are written at all, so a plan carrying one of them
  is asking for more than the switch. The Multi-Band Compressor's 1-Knob On (slot 6):
  while it is on, the app stops writing every slot of the effect but the knob's own two
  — Threshold, Ratio, Gain, Attack and Bypass in all three bands (8-12, 13-17, 18-22),
  the Release (25), both crossovers (23, 24) and the Out Gain (26) — because switching
  it on sets the Attacks, Bypasses, Release, crossovers and Out Gain to the type's own
  values (17 / 19 / 9, 0, 7, 37 / 94, 68) and a change to 1-Knob Level (slot 7)
  recomputes the band Thresholds, Ratios and Gains and pins all but the Out Gain back.
  The load sets those fixed slots to the type's own values wherever slot 6 is on.
  Pitch Fix's MIDI Control (slots 34 and 35, two bits for three
  modes): while it is anything but Off, the app stops writing the twelve note-mask
  slots (22–33), because from Setting on the unit owns that mask. The Scale (slot 16)
  is still written, after the two bits: the unit's own list offers every scale but
  Chromatic under Setting, and Custom and Single under Real Time. In both cases the
  skipped slots are dropped from the write silently and the app's tuning screen locks
  the same rows. "On" means the number the write
  sends to the switch is 1: a finite number of 0.5 or more (rounded, and bounded to
  0..1). A boolean or any other non-number is not written at all and counts as off.

  Either switch also makes the app READ the node back after writing it, because the
  unit recomputes the skipped slots when the switch moves. So a plan carrying one of
  them does not keep whatever it said about those slots: after it is applied, they
  hold what the unit derived. Authoring band values beside a 1-Knob On is doubly
  pointless — they are not written, and the plan's copy of them is replaced.

These three are the device's own internal units — what URX Router captures when it
reads a unit, not a scale you can author a value on. A hand-written number lands
wherever that raw value happens to sit on the device's curve, so have the user dial
the effect in on the device and fetch it back rather than authoring one.

**For `ssmcs` and `insertFxParams`, omitting a key keeps nothing.** The loader fills
it and the write sends it, the same as any other key — an `ssmcs` key from the model's
factory values, and an `insertFxParams` slot of the selected effect from that effect's
own defaults (the validator lists the slots it fills). The unit fills an engine with
those defaults only when the selector moves INTO a type, so a plan selecting an effect
the unit already runs still overwrites the unit's engine values with them.
What a plan cannot do is author one either — the numbers are the device's own internal
units and a hand-written value lands wherever it happens to sit on the unit's curve.
So where these matter, have the user dial the effect in on the unit and fetch the plan
back. `scripts/plan_tool.py` warns whenever a plan carries one of these maps.

**`fxEffect` carries a selector, and a selector write is not reversible.** The EFFECT
TYPE is emitted whether or not the section names a type — an absent one resolves to the
channel's factory type, which the fill supplies for a document that omits the section
entirely — and every parameter slot goes with it at that type's defaults. There is no
partial FX write, and no way for a plan to say "leave this channel alone". The app's
write confirm names the strips a document did not describe, so the choice reaches the
operator; what reaches them is decided by the plan handed over. `plan_tool.py` warns on
the section's presence for that reason, not only on a `type` written into it.

## nodeNames / nodeColors / notes

- `nodeNames` — display/CH-SETTING name override per node id (string). A nameable node
  the document leaves unnamed — no entry, or an empty one — loads with the model's
  factory name (`ch 1`, …), and the write sends it; the validator lists the nodes it
  names. A name is never written empty, so omitting one does not keep the unit's name.
- `nodeColors` — the CH SETTING color per node id: one of the unit's ten palette
  colors — Blue `#4a78c0`, Orange `#e8913a`, Yellow `#d9b441`, Purple `#8e6fc0`,
  Cyan `#3fa6a0`, Magenta `#c0628f`, Red `#d9534f`, Green `#5c9e64`, LtGreen
  `#8ec46a`, White `#d8dce0` (case does not matter) — or `"off"`, the unit's Off.
  Any other string is dropped on load and reported, and a colorable node left without
  a color loads with the model's factory color, which the write sends; the validator
  lists both. The list itself is in `scripts/models.json` (`colors`).
- `notes` — free-text annotation per node id; `noteCollapsed` lists ids shown
  minimized.
- `hidden` — node ids collapsed off the canvas.
- `positions` — `{ x, y }` per node id. Omit to let the app auto-arrange.

All six are validated element by element on load and a non-conforming entry is
DROPPED, not refused: the value of a `nodeNames` / `nodeColors` / `notes` entry
must be a string, every element of `hidden` / `noteCollapsed` must be a node id
string, and a `positions` entry needs both `x` and `y` as finite numbers. A
collection that is not the right container at all (an array where an object is
expected, say) falls back to empty and loses every entry. Nothing is reported to
the user when this happens, so `plan_tool.py validate` warns about each one.

**A value can be rewritten rather than dropped** — by the deserializer (a `nodeNames`
value, below) and by the loader after it, whose repairs are described here for
`fxEffect` and at each field for the others. Everything under a node's `fxEffect` that
the write path cannot send is repaired before the document opens, and the counts are
reported on the status line — one sentence for the values moved, another for the
values removed:

| What the document holds | What the load does |
| --- | --- |
| a finite number outside its parameter's own window | bounded to the nearest value the app can send |
| a leaf that is not a finite number (a boolean, an object) | DROPPED, so the selected type's own default applies |
| `type` the channel's menu does not offer | DROPPED — a menu has no nearest member, and the app resolves an absent type to the channel's default |
| `params` that is not an object | DROPPED whole; every parameter goes with it |
| `fxEffect` that is not an object | DROPPED whole; the load fills the channel's factory effect, and the write sends it — the EFFECT TYPE selector included |

The last two matter because the sanitiser keeps a boolean and a non-empty object
under any key, so an unreadable effect object survives the load and every reader
below treats it as absent.

Outside `fxEffect`, every node-param value the write bounds is bounded on load to the value the
write sends, and counted with the values moved: the `gate`, `comp` and `ducker` values to their
windows (a COMP `ratio` to the nearest stop of its ladder, a time value to the nearest stop of
its table), the `ssmcs` raws and the
`insertFxParams` engine values to whole numbers inside their windows (an engine key by the family
its own name gives, a bare slot by the one the selector names), the EQ 1-knob and COMP 1-knob
levels to 0–100, the `eqOneKnobBase` gains to ±18 dB, the oscillator's `interval` to 1–30 and its `level` to -96–0, a channel's
jack's `gainL` / `gainR` and a source's `dGain` to their own ranges, an `hpfFreq` to the nearest of its sixty stops, an EQ band's `q`,
`freq` and `gain` to their windows, and an enum
off its menu — a LOW / HIGH band's `type`, `compEqType`,
`recPoint`, `panBal`, `busType`, a COMP `knee`, an EQ 1-knob `type`, the oscillator's `mode`, the
STREAMING delay's `frameRate` — to the menu's default, which is what the write sends for it.
`plan_tool.py` warns about each one, from the rules `models.json` carries (`leafRules`). A
repair reaches the oscillator too, which the Scene-only device scope does not write.

The same step drops, on every node, a value whose KIND is not the factory value's at that
path, and the factory value is filled in: an on/off or a group where a number belongs
(`"gainL": true`, `"gainL": {"x": 30}`), a group or a list where an on/off belongs, and anything
but a group where a group belongs (`"eqOneKnob": true`) — counted with the values removed. A
number where an on/off belongs is converted instead (the nodeParams section above).

The same step also repairs two keys outside `fxEffect`: on a jack carrying HI-Z
with its `hiZL` / `hiZR` on, that jack's `phantom*` is turned off and a gain above +40 is bounded
to +40 (the input-stage entry above), counted with the values moved.

An **empty** `fxEffect` (`{}`) is removed by the sanitiser before any of that, and
warned about for the same reason the rows above are: the document does not survive
as written. What it lands on is the same place omitting the section lands — the
channel's factory effect, supplied by the fill — so the warning is about the document
saying something it does not mean rather than about a difference in the result.

**A `positions` entry is rewritten too, by the board rather than by the loader.** A MONO IN
pair whose Signal Type is STEREO is tied together on the canvas, so as the board adopts the
document it places the partner (the even channel) at its canonical offset from the pair's
primary, wherever the document parked it. The primary keeps the position the document gave
it, and a pair with either member listed under `hidden` is left alone. Nothing is reported —
this is layout, not a repair — and it is one more reason to omit `positions` entirely and
let the app arrange the board. `plan_tool.py validate` does not see it: it happens after the
checks above, in the view, and this tool mirrors the loader.

**`plan_tool.py validate` warns about every FX row the app repairs** — the non-numeric
leaf, the non-object `params`, the non-object `fxEffect`, and the two that need the
channel's own catalogue: a finite number outside what its control admits, and a `type` no
channel offers. `models.json` carries that catalogue (`fxChannels`: each channel's menu,
and per parameter key what its control admits — a slider's window, a select's options, a
toggle's two states), so a plan this tool calls clean is one the app loads without
repairing it.

**A group that sanitises to nothing is one of those repairs**, and it is not an FX rule: the
app removes an emptied group rather than keeping an empty husk, so `{"gate": {}}`,
`{"gate": {"on": {}}}` and an empty `fxEffect.params` or `insertFxParams` all load with the
key gone and the node back on the device default. An ARRAY is the exception on both sides —
an empty one, and one of empty objects, survive as written. Write the values, or leave the
key out; an empty container is neither.

The removal is reported **at the group**, not at the leaves inside it: those are paths the
repair no longer has anything to do with, and repairing one would leave the empty parent
behind for the next run to report. That holds at every depth — a parameter map whose only
key is a container is named at the MAP, and an effect section whose only key is that map is
named at the SECTION. Two more keys go the same way wherever they are written: a `__proto__`
key, which the app keeps at no level, not as a node id, and not in `nodeNames`,
`nodeColors`, `notes` or `positions` either; and any key the `fxEffect` section does not
define, since the app treats it as an ordinary node-param value and removes it unless it is
well formed.

**The engine map has three further stages of its own**, and they can empty it after the rules
above have passed: a slot value that is not a boolean or a finite number is deleted (stricter
than the document sanitiser, which keeps an array); a BARE slot number is re-keyed onto the
family this node's selector names, and is DROPPED when there is none — no selector, No Effect,
or a selector no effect answers for — while a key already carrying its family is kept whatever
the selector says; and the map itself is removed when nothing is left. So `{"6": 5}` with no
selector loads as no map at all, and `{"compander:6": 5}` loads as written.

Three details of that decide real documents. A selector has a family only when it is an
INTEGER the catalogue names, so `1793.5` has none and takes the map with it. A bare slot is
ASCII digits and nothing else — a full-width `６` is an ordinary key the app keeps. And a
bare slot is re-keyed by its NUMERIC value, so `06` and `6` name one destination: whichever
reaches it first wins and the other value is dropped, with a key that carries its own family
winning over both. Write the qualified form, and write each slot once.

`scripts/plan-tool.test.mjs` in the repository holds this by running the tool and the app's
own loader over the same documents and comparing their answers — whether each document
survives as written, and, where a value is bounded, the number each side bounds it to.

A `nodeNames` value longer than
**8 characters** is CUT to that length — the unit's own CH SETTING name screen
takes no more (`ch 1xxxx`), and a longer name also draws a node label across its
neighbours on the canvas. Counted in characters, not bytes, so a Japanese name
also gets 8. Nothing in the protocol enforces this (the broker stores a
20-character name and reads it back unchanged); the load says it did on the status
line, and `plan_tool.py validate` warns about each name it would shorten. Emit a
name within the bound rather than relying on the cut. Before the cut, a name and a
note both lose any control character other than tab, newline and carriage return
(and U+FFFE / U+FFFF): an image export cannot carry one, and the validator names
each text it would clean. Every name — a mixer channel's and a bus's alike — goes
to the unit without tab, newline, carriage return, DEL and the C1 controls as
well, and is cut after they are dropped; the plan keeps the name as written until
a read of the unit brings its name back.

The same rewrite drops **trailing** whitespace, after the cut rather than before
it (so a name cut onto a space does not keep one). A leading space is kept — the
unit's own stereo pair labels are right-aligned, so `" 5/ 6"` is the real name.
This one is worth emitting correctly rather than leaving to the load: the unit
stores a trailing space instead of padding it away, while every path that reads a
name back trims one off, so a plan that keeps one never matches the device and the
name is re-sent on every sync.

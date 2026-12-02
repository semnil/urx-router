---
name: urx-routing-planner
description: >-
  Use this skill ANY time the user mentions a YAMAHA URX22, URX44, or URX44V
  (also written urx22 / urx44 / urx44v) in the context of audio signal flow —
  routing, patching, mixes, sends, channels, buses, USB outputs, DAW tracks,
  headphones, monitor mix, streaming mix, FX/reverb sends, pre/post-fader, AUX,
  mic inputs, duckers, or microSD recording. This includes: feasibility questions
  ("can the URX… / is it possible to… / how do I…"), setup/design requests
  ("build me a routing plan", "I want to send X to Y"), troubleshooting a routing
  idea, and any vague "I just got a URX, how do I…" question. Works in any
  language (English, Japanese, etc.). The skill answers feasibility from a bundled
  per-model route table, and for settled requests emits a validated URX Router
  plan JSON plus a ?plan= deep link. Do NOT use for other Yamaha consoles (TF,
  QL), other interfaces (Focusrite, MOTU), Voicemeeter, DAW routing, modular
  synths, or generic audio-routing theory questions that don't mention a URX
  model.
---

# URX routing planner

Turn a plain-language routing request into a **valid URX Router plan** for the
URX22 / URX44 / URX44V. A plan is a small JSON document of node connections and
parameters. URX Router (the app) translates the plan into device commands itself,
so you never need any control-protocol detail — you only need to author legal
routing using public information, all of which is bundled here.

What you produce, in order of usefulness:
1. the **plan JSON**,
2. a **`?plan=` deep link** that opens the plan in the browser viewer to see the
   node graph, and
3. **steps to write it to the hardware** (desktop app).

## How to use it: feasibility first, then a plan

This skill serves two needs, often in the same conversation. Read the user's
intent and don't rush to a plan.

**Feasibility / capability questions.** When the user asks whether something is
possible ("can the URX44V do X?", "is there a way to route Y?", "would Z work?"),
you do **not** need to produce a plan. Answer from the model reference, which is
the authoritative list of what the hardware can route: if a matching legal route
exists it's possible — name it; if not, say it's not supported and offer the
nearest legal alternative. A grounded yes/no with the concrete route (or the
reason there isn't one) is the deliverable. Because the signal flow is
one-directional (input → channel → bus → output), the common "not possible" cases
are requests that fight it — channel → channel, output → channel, or two sources
into one single-input selector. The one two-wire exception is an output (a USB
output, MAIN or LINE OUT) fed a MONO IN pair (`ch1` + `ch2`, and on URX44 / URX44V
`ch3` + `ch4`): at a USB output that is the unit's own `CH 1/2` / `CH 3/4`
selection, so sending a mono pair to an output as a stereo pair IS possible.
Beyond what each of the unit's own lists offers, the route table also lists the
routes the unit takes and holds when the app writes them: a channel at MAIN / LINE
OUT and at a MONITOR, STREAMING and the other MONITOR at a MONITOR, a MONITOR at a
USB output, STREAMING and a MONITOR at a microSD Rec track pair. The unit's own
screen has no way to pick these, so they are set from the app. The unit also stores each output's L and R halves apart
(MAIN / LINE, the USB outputs, MONITOR, STREAMING, each microSD Rec track), and a
plan fetched from a unit holding a swap or two sources there carries `lanes` on
those wires (`references/plan-schema.md`, "An output's halves held apart"). That is
not a route the unit's own lists offer, and the app never writes it — the unit keeps
the halves it holds there: do not author it to answer a request, and keep any `lanes`
a plan the user hands you already carries.

**A caveat the route table can't show — direct outs are pre-fader/pre-Ducker.**
A channel wired straight to an output (`out.usbmain_*` / `out.usbsub`, `out.main` /
`out.line`), a MONITOR (`bus.mon1` / `bus.mon2`) or a microSD Rec track is tapped at
the channel's **Rec Point**, which sits before the
fader and the Ducker. So a legal channel → USB/SD route carries the *dry* channel:
the fader, pan, and Ducker are **not** included. When the user wants a ducked or
faded signal on a USB output (a common streaming ask — "why isn't my ducking on the
USB feed?"), route the channel to a **STEREO or MIX bus** and patch that bus to the
USB output instead (a bus is post-Ducker). Channel → USB/SD direct is right only
when the dry channel is wanted (e.g. a clean per-channel feed to a DAW, or a dry
recording). Flag this whenever a request pairs a Ducker (or a specific fader level)
with a channel → USB direct out.

**Another blind spot — a channel Ducker key ignores that channel's fader/mute.**
A `key` wire from a channel taps the channel's Rec Point, the same
pre-fader/pre-Ducker tap as a direct out, so fading or muting the trigger channel
never changes the ducking. When the trigger should follow a fader or mute, key
from a STEREO/MIX bus instead — a bus key is post-fader.

**An insert effect is a device-wide resource, one per family.** The user guide's
Effect list gives each effect a "Number of simultaneous uses" of 1 slot: the four
guitar amps share one slot across all the MONO IN channels, Pitch Fix another, and
the two companders a third — a compander "cannot be inserted into two mono
channels". On the output side the Multi-Band Compressor and the companders share a
single slot across every MIX / STEREO output. So "compress CH1 and CH2" or "a
multi-band on MIX 1 while STEREO runs a compander" is **not** possible: pick one
node, or fall back to the node's own GATE / COMP / EQ, which are per-node and not
shared. A plan that gives one slot to two nodes loads with a warning from the app,
and `scripts/plan_tool.py` warns about it too — unless the two effects lay the slot
out differently (two different guitar amps, or a compander beside the Multi-Band
Compressor): the app refuses that document, and `plan_tool.py validate` exits
non-zero (`insertFxLayout`, below).

**A STEREO MONO IN pair can only hold a compander.** The same Effect list says the
guitar amps and Pitch Fix "cannot be used when Signal Type is stereo", while a
compander inserted on such a pair runs in stereo across it. So a pair whose
`stereoLink` is `true` (CH1/2 or CH3/4) takes COMPANDER-H or COMPANDER-S and
nothing else, on either member — the app locks the rest of the menu there — and a
pair holds one effect between the two channels rather than one each. Give the two
members the SAME `insertFx`, `insertFxOn` and `insertFxParams`, or leave both out:
the unit has one of each for the pair, so a document that disagrees with itself is
refused by the app and by `plan_tool.py`. Changing
Signal Type in **either** direction clears the pair's insert effect on the unit, so
a plan that links a pair and gives it a guitar amp describes a state the unit's own
panel will not produce. Neither the bundled route table nor `plan_tool.py` can see this one:
check it by reading `stereoLink` beside `insertFx` yourself.

**High sample rates drop features.** Above 96 kHz (i.e. at 176.4 / 192 kHz) the
insert FX and the FX2 bus are unavailable and the stereo channels' EQ is forced
off. The plan still loads — the app warns and disables FX2 — but flag this when a
request combines `sampleRate` 176400/192000 with insert FX, FX2 sends, or
stereo-channel EQ. Pitch Fix stops lower: it runs only up to 48 kHz, so it is
unavailable at 88.2 / 96 kHz as well, where the guitar amps, the companders and the
Multi-Band Compressor still run. Flag Pitch Fix (`insertFx` 512) with `sampleRate`
88200 / 96000 too: neither the app's load notes nor `plan_tool.py` mention that one
— only the node's own controls in the app show Pitch Fix forced off. An output bus on Flex12GEQ (`eqType` 2) runs only up to
48 kHz as well: above it, write the bus on 4band PEQ (`eqType` 0).

**Building a plan.** Emit the plan JSON only once the requirements are settled.
Vague requests usually leave gaps that change the routing — which model, which
physical input, mono vs stereo, where the signal should end up, pre/post, levels.
Don't guess past a gap that changes the wiring: ask one short, specific
clarifying question, converge, then build and validate. It's fine to assume a
sensible default (e.g. "post-fader, unity") and proceed — but state the
assumption rather than burying it.

A typical arc: vague idea → feasibility check (possible? on which model?) →
clarify the few details that matter → emit the validated plan + deep link. Move
to the plan as soon as the routing is unambiguous; don't over-interrogate.

## The model: nodes and wires

A URX is modeled as **nodes** (inputs, channels, buses, outputs) connected by
**wires**. A wire is `{ from, to, kind }` where `from`/`to` are `"nodeId:portId"`
refs (outputs use port `out`, inputs use `in`). Only routes the device actually
supports are legal — these are enumerated per model in the references.

Signal flows: **input → channel → bus → output**. A typical chain:
`in.micline_1_2:out → ch1:in` (source), then `ch1:out → bus.stereo:in` (send),
then `bus.stereo:out → out.main:in` (patch).

**A Ducker is its own node, not a channel parameter.** Each stereo channel's
Ducker is a separate node permanently attached to that channel — the label in
the model reference names the pairing (e.g. URX44V `out.ducker1` = "Ducker CH
5/6"; on the URX22 `out.ducker1` is CH 3/4). Two consequences:

- Enable and tune it in `nodeParams` under the **ducker's own id**:
  `"out.ducker1": { "duckerOn": true, "ducker": { … } }`. Putting `duckerOn` on
  the channel id (`"ch_5_6": { "duckerOn": true }`) loads without complaint but
  does nothing — the validator warns about it.
- The `key` wire into `out.duckerN:in` selects only the **trigger** (what makes
  it duck). What gets ducked is always the channel the ducker is attached to;
  a ducker cannot be re-aimed at another channel.

## Workflow

This is the plan-building path. For a pure feasibility question, you may stop
after step 2 with a grounded answer (see "feasibility first" above) and skip the
rest unless the user wants the plan built.

**1. Identify the model and settle the request.** URX22, URX44, or URX44V — the
node sets differ (URX44V adds the HDMI input; URX22 is smaller). If the model or any
routing-changing detail is unclear, clarify before building (see "feasibility
first, then a plan"). Default to URX44V only if the user clearly has one.

**2. Read the model reference.** Open `references/model-<id>.md` (e.g.
`references/model-urx44v.md`). It lists every node id and every legal route
grouped by kind — this is also your feasibility oracle: a route that isn't listed
isn't possible on that model. **Author only routes that appear there**, copying
the exact `from`/`to` refs and the route's `kind`. Read `references/plan-schema.md`
for the JSON shape and parameter ranges — including what a plan the user hands you
carrying `"scope": "scene"` deliberately leaves out (what it omits is outside the
scene it was cut along, not missing; which wires that covers depends on its
`"version"`).

**3. Map the request to wires.** For each thing the user wants routed, find the
matching legal route and add a connection. Set parameters the user asked for
(`level` in dB, `pan`, send `tap`, channel `on`, HPF, the input stage on the jack or source the
channel reads — `gainL` on `in.micline_1_2` for CH 1's mic — etc.). Keep the
plan minimal — omit `positions` (the app auto-arranges) and any parameter you are
not deliberately setting. **Omitting a parameter does not leave the unit's value
alone**: the app completes a loaded document from the model's factory values, and
the write sends them like any other. What omission buys is a document a person can
read, and what it costs is the unit's own setting for that key. Where the user
wants the unit's current values kept, they have to be IN the document — fetch the
plan from the unit and edit that. Remember:
   - **Single-input** destinations (`source`/`patch`/`record`/`key`) take one
     wire only — except an output (`out.usbmain_*` / `out.usbsub`, `out.main` /
     `out.line`), which also takes the two channels of a MONO IN pair as two `patch`
     wires, one from each
     channel. The app writes that L = the pair's first (odd) channel, R = its
     second, whatever order the wires are listed in; no other pair of plain wires
     is legal there (not two channels of different pairs, not a channel beside a
     bus). A receiver whose wires carry `lanes` is held to its lanes instead — leave
     those as the document has them.
   - **STREAMING** (`bus.stream:in`) always has exactly one source — STEREO, MIX 1
     or MIX 2; the unit's own list has no None. A plan that lists none is given
     `bus.stereo:out -> bus.stream:in` on load (the validator warns that the app
     adds it), so list the source the user wants — one wire, never two.
   - **Fixed sends** (marked `(fixed)` in the reference: CH/FX → STEREO, CH →
     MIX/FX, MIX → STEREO) always exist. You don't list them to keep them; you
     list them with `params` to set level/pan or turn them `on` — and listing a send
     into a MIX or FX bus without a `level` loads it at unity rather than keeping its
     seeded -∞ (the validator warns that the app sets it), so always give the level you
     mean.
   - Use the right `kind` for the route — `send` into a bus, `source` into a
     channel, `patch` into an output, etc.

**4. Validate.** Write the plan to a file and run the bundled validator, which
mirrors the app's own check exactly:

```sh
python scripts/plan_tool.py validate plan.json
```

It prints `OK` or a problem report. `OK` alone means the app loads it without
comment; `OK (N warning(s))` means read them first — one of them, the insert-FX slot
conflict, is a plan the app opens only after asking (step 5 says what that looks
like coming back). It prints those `WARNING:` lines to stderr — always read them: for a wire or value the
app's loader would silently **drop** (an unknown `kind`, a mistyped `params` /
node param — the plan loads, just without that piece), for a wire the loader
**adds** (STREAMING's source, when the plan gives it none), for a value the loader
**bounds** (an FX value outside its control's range; on a jack carrying HI-Z with
its `hiZL` / `hiZR` on, that jack's `phantom` and a gain above +40 — `plan-schema.md` has both), for
**moves** (a channel's `gain` / `phantom` / `clipSafe` / `hiZ`, which the app moves onto the jack or source
the channel's index addressed), for wrong-`kind` wires, for
Ducker params placed on a non-ducker node (move them to the channel's `out.duckerN`
id), and for the parameters that need care on hardware (see step 6). Dynamics stops and
GEQ steps use exact decimal comparison: a midpoint goes to the lower value. GEQ load
corrections apply the twelve-band limit after that rounding, so read every affected band in the report.

**5. Self-correct from the report.** If validation fails, the report lists each
illegal wire (and each STEREO-linked pair whose insert effect disagrees with
itself) in the same format the app's viewer shows — so a report pasted back
by the user is directly actionable:

```
URX Router plan validation failed
model: URX44V
problems: 1

[noRule] ch1:out -> ch2:in
```

Reason codes:
   - `noRule` — that `from -> to` is not a legal route. Re-check the model
     reference; you likely used a wrong node id or an unsupported path.
   - `singleInput` — more than one wire into a single-input destination. Remove
     the extra(s); a channel/output/ducker/record slot takes one source.
   - `monoPairOnly` — an output holds a set of wires that is neither one
     source nor the two channels of one MONO IN pair. Keep one source, or exactly
     the pair's two channels.
   - `duplicate` — the same `from -> to` is listed twice. Drop the repeat.
   - `laneShape` — the wires into that receiver carry `lanes` it cannot hold:
     lanes on a receiver that takes none, a wire without lanes beside wires with
     them, one half named twice, a part the source does not have (`M` for a mono
     channel, `L` / `R` for a bus or a stereo channel), or lanes spelling an ordinary
     shape (one source in order, a MONO IN pair in order) — write those as plain
     wires. `references/plan-schema.md` has the rules.
   - `insertFxPair` — a STEREO-linked MONO IN pair whose two members disagree
     about its insert effect; the row names the pair and the keys
     (`[insertFxPair] ch1 / ch2: <keys>`). Give both members the same `insertFx`,
     `insertFxOn` and `insertFxParams`, or leave all three out on both — an effect
     on one member alone disagrees, since the other is filled with No Effect.
     Engine values are compared as the unit takes them: a compander's are written
     on their step, so two values that reach the unit as one agree.
   - `insertFxLayout` — two nodes select effects that lay one device-wide slot out
     differently: two different guitar amps on two MONO IN channels, or a compander
     beside the Multi-Band Compressor on the outputs; the row names each node and
     its effect (`[insertFxLayout] ch1 clean, ch2 crunch`). The unit keeps both
     selections and runs the one written last, and the app writes none of that
     effect's values while both stand. Keep the effect on one node, or give the
     nodes effects that share the layout (the same guitar amp, or the two companders).
   - `notPlanFile` / `planVersionUnsupported` / `unknownModel` — the document
     itself is refused, before the routing is even looked at: the text must be
     JSON (`NaN` and `Infinity` are not — an off / -∞ level is `-96.5`), `format`
     must be exactly `urx-router-plan`, `version` must not exceed what `plan_tool.py`'s
     `PLAN_VERSION` currently accepts (its `planVersionUnsupported` message states
     the exact bound), and `modelId` must be one of the three models.

Fix and re-validate until `OK`.

A pasted report whose first line reads **`URX Router plan validation warnings`**
is a different verdict: the app loaded that plan, or offered to. Only the
insert-FX slot conflict arrives this way (`[insertFxSlot] <slot>: <node>, <node>`),
and `plan_tool.py` reports it as a `WARNING:` line rather than in a report, so it
never produces that header itself. Treat it as a question about intent — two nodes
select into the one device-wide slot and the unit runs one at a time — not as a
document to repair before it can be opened. The same report also lists what the
load repairs without asking — `[paramRange]` rows for values it bounds or drops,
`[requiredSource] bus.stereo:out -> bus.stream:in` for the STREAMING source it adds,
`[sendLevel] <from> -> <to>` for a send into a MIX or FX bus listed without a level,
given 0 dB,
`[linkedPair] <primary> / <secondary>: <keys>` for a STEREO-linked pair whose
secondary takes the primary's values (a linked pair holds one set, the primary's,
so a plan may write them on the primary alone),
`[linkedSendPan] <from> -> <to>: <stored> -> <pan>` for a send pan into a MIX
whose Pan Link is on, set to its source's own, `[compOneKnob] <node>.comp: <key>
<stored> -> <value>, …` for a COMP whose 1-knob is on, its attack, release and
Auto Makeup set to the values the knob runs at, `[mbcOneKnob]
<node>.insertFxParams: mbc:<slot> <stored> -> <value>, …` for an M.B.Comp whose
1-knob is on, its fixed slots set to the type's own values, and `[booleanParam] <node>.<path>:
<number> -> <true|false>` for an on/off written as a number — and those need no
answer.

**6. Flag the parameters that need care.** Two classes the validator warns about;
`plan-schema.md` carries the detail, and both are worth surfacing to the user:
   - **Raw-encoded** — `ssmcs` and `insertFxParams` hold the device's own internal
     units, not an authorable scale. **Do not author one**: the values are not on a
     scale a plan can reason about. Omitting one does not hold the unit's value
     either — it is completed from the model's factory values like every other key
     — so where the user wants what is on the unit, have them dial it in there and
     fetch the plan back.
   - **`fxEffect` and `insertFx` are selectors, and a selector write is not
     reversible.** The device refills that effect's whole parameter array with the
     new type's defaults, and selecting the old type back does **not** bring them
     back. Omitting the section does not avoid this: the factory type is filled in
     and sent, so an FX channel the document never mentions is reset to factory.
     The app states this before it writes — the confirm names every strip whose
     values the document did not describe — but the plan you hand over decides what
     that dialog has to say. Where the user's FX settings matter, the plan has to
     carry them: fetch from the unit, then edit.

Routing and the human-readable params (levels, pan, gain, HPF, mute, EQ in dB/Hz)
are unaffected by either.

**7. Deliver.** Present the plan JSON, then the deep link:

```sh
python scripts/plan_tool.py url plan.json
```

and the apply options. See `references/device-apply.md` for the full hardware
write / Live sync procedure. Lead with the link (instant visual check, no
hardware) and note that device writes are desktop-only. The opened link's
Download JSON button saves the same plan as a file, which the desktop app
opens via File → Open — the no-copy-paste route onto hardware. Write to device
is what puts that plan on the unit: Live sync starts by reading the unit INTO the
plan, replacing what was opened, so it comes after the write and never instead of
it.

## Output format

**Feasibility answer** (when the user only asked whether something is possible):

1. A clear **Possible / Not possible / Partly possible** verdict for each thing
   asked.
2. The **evidence**: the concrete legal route(s) that make it possible (e.g.
   "`bus.mix1:out -> out.usbmain_a:in`, a patch"), or, when not possible, why
   (which rule is missing) and the **nearest legal alternative**.
3. An offer to build the plan if they want it.

**Plan delivery** (when the request is settled), in this order:

1. A short plain-language summary of the routing you built (what feeds what).
2. The **plan JSON** in a code block.
3. The **`?plan=` deep link**.
4. **Apply options**: open the link to visualize; or open the JSON in the desktop
   URX Router and use Device → Write to device, then Live sync to keep editing
   live — never Live sync alone, which starts by reading the unit into the plan
   and replaces it (point to `references/device-apply.md`). The JSON file can come
   straight from the opened link via its Download JSON button.
5. Any **warnings** from step 6 (raw-encoded values, an effect selector that
   resets the unit's effect parameters).

## Output language

Write your reply to the user in the **user's language** — if they ask in
Japanese, answer in Japanese (summaries, feasibility verdicts, apply steps, and
warnings). The bundled references are in English, but that is only your source
material; translate the explanation for the user.

Keep these **verbatim**, regardless of language, because they are identifiers the
app and tooling parse, not prose:

- node ids and `from`/`to` refs (`ch1`, `bus.mix1:out`, `out.usbmain_a:in`),
- the plan JSON — all keys and string values (`"kind": "send"`, `"modelId"`),
  except `nodeNames`, which is a user-facing label and may be in any language
  (e.g. `"ch1": "ボーカル"`) — held as UTF-8, and **cut to 8 characters** on load,
  which is what the unit's own CH SETTING name screen takes (`plan_tool.py validate`
  names each name it would shorten),
- the `?plan=` deep link,
- the validator's reason codes (`noRule`, `singleInput`, `monoPairOnly`,
  `duplicate`, `laneShape`, `insertFxPair`, `insertFxLayout`, and the document-level ones in step 5).

The desktop app's menu labels follow whatever UI language the user has selected,
so name a menu in the user's language and you may add the English label in
parentheses if it helps them find it.

## Worked examples

### Mic to the main mix with reverb

Request: "On my URX44V, take mic 1 into channel 1, name it Lead Vox, high-pass
it, send it to the main mix at -3 dB, and also feed FX1 for reverb."

```json
{
  "format": "urx-router-plan",
  "version": 7,
  "modelId": "URX44V",
  "connections": [
    { "from": "in.micline_1_2:out", "to": "ch1:in", "kind": "source" },
    { "from": "ch1:out", "to": "bus.stereo:in", "kind": "send", "params": { "level": -3 } },
    { "from": "ch1:out", "to": "bus.fx1:in", "kind": "send", "params": { "level": -6 } }
  ],
  "nodeParams": {
    "ch1": { "on": true, "hpf": true },
    "in.micline_1_2": { "gainL": 24 }
  },
  "nodeNames": { "ch1": "Lead Vox" }
}
```

`ch1 → bus.stereo` and `ch1 → bus.fx1` are fixed sends; listing them with
`params` sets their levels. The mic's gain is set on the jack CH 1 reads — MIC/LINE 1, the
`L` side of `in.micline_1_2` — not on the channel. Validate, then emit the link.

### Duck game audio under a mic (Ducker on)

Request: "URX44V: my mic is MIC/LINE 1 into channel 1, and my PC's game sound
comes back on USB MAIN A into channel 5/6. Duck the game sound while I talk,
and give my streaming app the ducked mix on USB MAIN A."

```json
{
  "format": "urx-router-plan",
  "version": 7,
  "modelId": "URX44V",
  "connections": [
    { "from": "in.micline_1_2:out", "to": "ch1:in", "kind": "source" },
    { "from": "in.usbmain_a:out", "to": "ch_5_6:in", "kind": "source" },
    { "from": "ch1:out", "to": "out.ducker1:in", "kind": "key" },
    { "from": "ch1:out", "to": "bus.mix1:in", "kind": "send", "params": { "level": 0 } },
    { "from": "ch_5_6:out", "to": "bus.mix1:in", "kind": "send", "params": { "level": 0 } },
    { "from": "bus.mix1:out", "to": "out.usbmain_a:in", "kind": "patch" }
  ],
  "nodeParams": {
    "out.ducker1": { "duckerOn": true, "ducker": { "threshold": -40, "range": -24 } }
  },
  "nodeNames": { "ch1": "Mic", "ch_5_6": "Game" }
}
```

Everything Ducker lives on `out.ducker1`, the Ducker node attached to CH 5/6:
the mic keys it via the `key` wire, and `duckerOn` / `ducker` sit under
`"out.ducker1"` in `nodeParams` (a `duckerOn` under `"ch_5_6"` would do
nothing). The ducked game audio reaches USB through `bus.mix1`, which is
post-Ducker; wiring `ch_5_6:out → out.usbmain_a:in` directly would tap
pre-fader/pre-Ducker and defeat the ducking (see the caveat above).

## Boundaries

- **Routing + parameters only.** This skill never touches the control protocol;
  the app owns that. Everything here is from the public device model.
- **Self-contained.** All model data is in `scripts/models.json` and
  `references/model-*.md`; the skill works without the URX Router repo.
- **Don't invent ids or routes.** If a request needs a path not in the model
  reference, tell the user it isn't supported on that model rather than inventing
  a wire (it would fail validation anyway).

## Reference files

- `references/plan-schema.md` — plan JSON shape, all params, value ranges.
- `references/model-urx22.md` / `model-urx44.md` / `model-urx44v.md` — node ids
  and every legal route for that model.
- `references/device-apply.md` — visualize via deep link; write to hardware.
- `scripts/plan_tool.py` — validate a plan / emit a `?plan=` URL.
- `scripts/models.json` — machine-readable model data used by the script.

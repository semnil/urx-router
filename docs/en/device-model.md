# Device routing model

> 日本語版: [../ja/device-model.md](../ja/device-model.md)

This defines the routing structure and connection constraints of the YAMAHA URX series that the tool
handles. It is the basis of the constraint engine that enforces "only routable paths can be wired"
in the GUI, and the data definitions in the code (`src/models/`) must be kept consistent with this
document.

## Sources

- Official block diagram: `USB AUDIO INTERFACE URX44V URX44 URX22 Block Diagram`
  (Yamaha Corporation, 2026, file ID `MWEM-D0`).
  URL: <https://download.yamaha.com/download/files/2927153/>
- Official user guide (HTML): <https://manual.yamaha.com/audio/music_audio_production/urx44_urx22/ug/en-US/>

> The PDFs themselves are not included in the repository because they are copyrighted. The structure
> is reconstructed here in our own words.

The block diagram is necessary but not sufficient. What the unit does when an input's source is selected,
and how the output side's fixed wires behave, do not show in it; the rules below that cover those rest on
the user guide and on the unit itself.

## Per-model parameters

| Item | URX22 | URX44 | URX44V |
| --- | --- | --- | --- |
| Mono input channels | CH1–2 | CH1–4 | CH1–4 |
| Stereo input channels | CH3/4, 5/6, 7/8, 9/10 | CH5/6, 7/8, 9/10, 11/12 | CH5/6, 7/8, 9/10, 11/12 |
| MIC/LINE combo inputs | 2 (2 is Hi-Z) | 4 (3/4 are Hi-Z) | 4 (3/4 are Hi-Z) |
| MIC IN (front mini) | yes (wired into the MIC/LINE 1 input) | same | same |
| AUX IN | yes | yes | yes |
| Analog outputs | MAIN OUT | MAIN OUT + LINE OUT | MAIN OUT + LINE OUT |
| USB ports | MAIN (32-bit) + SUB (16-bit) | MAIN + SUB | MAIN + SUB |
| USB DAW record ch | 10 | 12 | 12 |
| microSD recording | no | yes (up to 16 tracks) | yes |
| HDMI | no | no | IN / THRU (8→2 down-mix) |
| MIX buses | STEREO + MIX1 + MIX2 | same | same |
| FX buses | FX1 + FX2 | same | same |

## Signal-flow overview

```mermaid
flowchart LR
  subgraph IN[Input sources]
    ML[MIC/LINE 1/2, 3/4]
    AUX[AUX IN]
    SD[microSD Playback]
    UMA[USB MAIN A/B/C]
    UDAW[USB DAW 1/2 … 11/12]
    USUB[USB SUB]
    HDMI[HDMI down-mix]
  end

  subgraph CH[Mixer channels]
    MONO["Mono CH<br/>Ф→HPF→GATE→COMP→EQ→INS FX"]
    ST["Stereo CH<br/>EQ→DUCKER"]
  end

  subgraph BUS[Buses]
    STEREO[STEREO MAIN]
    MIX1[MIX 1]
    MIX2[MIX 2]
    FX1[FX 1]
    FX2[FX 2]
    STREAM[STREAMING]
    MON[MONITOR 1-2]
    OSC[OSCILLATOR]
  end

  subgraph OUT[Outputs]
    MAIN[MAIN OUT]
    LINE[LINE OUT]
    USBOUT[USB MAIN OUT A/B/C - SUB]
    SDREC[microSD Rec]
    DUCK[Ducker 1-4 Source]
  end

  IN --> CH
  MONO --> STEREO & MIX1 & MIX2 & FX1 & FX2
  ST --> STEREO & MIX1 & MIX2 & FX1 & FX2
  FX1 & FX2 --> STEREO & MIX1 & MIX2
  MIX1 & MIX2 -->|TO ST| STEREO
  OSC -->|ON/OFF| STEREO & MIX1 & MIX2 & FX1 & FX2
  STEREO & MIX1 & MIX2 --> STREAM & MON
  STEREO & MIX1 & MIX2 --> MAIN & LINE & USBOUT & SDREC
  STREAM --> MON
  STREAM & MON --> MAIN & LINE & USBOUT & SDREC
  MONO & ST -->|direct out| MAIN & LINE & USBOUT & SDREC & MON
  MONO & ST & STEREO & MIX1 & MIX2 -->|key| DUCK
```

## Decision points (basis of the constraint engine)

Routing is not free wiring; it consists of a **limited set of decision points** over the fixed
signal paths inside the device. Each decision point has a "set of sources" and a "receiver
multiplicity". The tool expresses this as `RoutingRule`.

Connection kinds (`kind`):

- `source` — the receiver accepts **only one wire** (a selector). Channel input-source selection and
  bus source selection.
- `patch` — the receiver accepts **only one wire** (output patch / Signal Assign), **except that an
  output** (MAIN / LINE and the USB outputs) also takes the two channels of a MONO IN pair as two wires
  (see §5, §6).
- `key` — the receiver accepts **only one wire** (ducker sidechain-trigger select). A selector like
  `source`, but it never carries the mono-pair source mirroring, so it is its own kind (see §10).
- `record` — the receiver accepts **only one wire** (a microSD Rec track pair's source select, see §8).
- `send` — the receiver accepts **many** (a bus is a summing mix), with level/pan/PRE-POST/ON. Sends from channels / FX to buses.
  The fixed main-fader paths (CH / FX channel → STEREO) are LEVEL/PAN + a **STEREO-assign ON** only and carry **no PRE/POST** (see §2).
- `sendSwitch` — the receiver accepts **many** but the send is **ON/OFF only** (no per-wire level/pan). Used for the MIX→STEREO "TO ST" send.

> A `source` / `patch` / `key` / `record` receiver rejects a second selector wire (only one source can
> feed it). The one exception is an output (MAIN / LINE or a USB output) holding one channel of a MONO IN
> pair: it takes that channel's partner as its second wire, and no other second wire and no third (§5, §6). STREAMING's
> source is held to exactly one wire rather than at most one — its list on the unit has no None (§4).
> The `key` wire shares the blue selector color with `source` on the canvas.

### 1. Channel input source (`source`, one receiver)

Each mixer channel selects one input source from the following. The device picks MIC/LINE and
USB DAW in fixed 2-channel pairs (1/2, 3/4 and 1/2…11/12), so each is a single source node here.
The front mini jack is wired into the MIC/LINE 1 input and is not a separate source choice.

| Option | URX22 | URX44 | URX44V |
| --- | --- | --- | --- |
| MIC/LINE 1/2 | ✓ | ✓ | ✓ |
| MIC/LINE 3/4 | — | ✓ | ✓ |
| AUX IN | ✓ | ✓ | ✓ |
| microSD Playback | — | ✓ | ✓ |
| USB MAIN A / B / C | ✓ | ✓ | ✓ |
| USB DAW 1/2 … N | ✓ (…9/10) | ✓ (…11/12) | ✓ (…11/12) |
| USB SUB | ✓ | ✓ | ✓ |
| HDMI (down-mix) | — | — | ✓ |

> On the URX44V, every channel (CH1–4, 5/6, 7/8, 9/10, 11/12) can select USB MAIN A/B/C,
> each USB DAW pair, and USB SUB as its input source (verified on hardware).
>
> **Mono-channel pairing**: CH1–4 form the pairs CH1/2 and CH3/4 (CH1/2 alone on the URX22, whose mono
> channels are CH1–2); fixing one channel's input source fixes its partner too (e.g. choosing
> MIC/LINE 1/2 on CH1 also sets CH2 to MIC/LINE 1/2). The tool
> wires the same source node to both channels (L/R is implied by channel position).
>
> **What a channel shows by its source**: the input stage — +48V, A.Gain, Clip Safe and HI-Z — is the unit's
> per MIC/LINE jack, and D.Gain per digital source; a channel applies the one it reads. A mono channel on
> MIC/LINE reads the jack its position names (CH1 → jack 1, CH2 → jack 2), a stereo channel on MIC/LINE both
> jacks of its pair, a channel on a digital source that source's D.Gain, and a channel on no source (None) shows
> no input stage at all. Two channels reading one jack or source show and set one value. How the app stores
> and writes it: architecture.md, "The input stage: on the jack and the source".
>
> **One side of a stereo channel at a time**: the unit's screens show a stereo channel one side at a time — its
> name area and `‹` `›` pick which — and its single [Ф] inverts the side shown, on a digital source as on
> MIC/LINE (the two sides' polarity are separate parameters). The side stays as it is across a source change
> and a scene recall. The LCD selection names the selected stereo channel's side, and a write of it moves both
> the selection and the side.
>
> **All Input / All USB DAW are not sources**: the INPUT screen's `[All Input]` and `[All USB DAW]`
> buttons are bulk-set actions that rewrite input sources from a fixed table (user guide, "Dedicated
> channel screen > INPUT screen"). All USB DAW sets every channel: CHn/n+1 = USB DAW n/n+1. All Input
> sets only the channels its table names and leaves the rest as they are — on the URX44V / URX44,
> CH1/2 = MIC/LINE 1/2, CH3/4 = MIC/LINE 3/4, CH5/6 = AUX IN, and CH7/8 onward are not updated; on the
> URX22, CH1/2 = MIC/LINE 1/2, CH3/4 = AUX IN, and CH5/6 onward are not updated. They are not
> selectable per-channel sources, so they are not source nodes.
>
> **New-plan factory sources**: a `new` plan seeds each channel's captured factory source — mono channels
> from MIC/LINE (CH1/2 ← MIC/LINE 1/2, CH3/4 ← MIC/LINE 3/4), stereo channels CH5/6 = AUX, CH7/8 = USB MAIN A,
> CH9/10 = USB MAIN B, CH11/12 = USB MAIN C (stereo sources read from the stereo channels' input source selection, confirmed on URX44V;
> URX44 identical; URX22 is the same set shifted down one stereo pair — CH3/4 = AUX, CH5/6 = USB MAIN A,
> CH7/8 = USB MAIN B, CH9/10 = USB MAIN C — confirmed on a factory-initialised URX22).

### 2. Channel → bus send (`send`, many receivers)

Each channel output is sent to the following buses. **All are fixed (`fixed`) — always wired,
non-removable**: the device has no "remove this routing", only a per-send ON switch (SEND_ON) and
level, so the model matches that (on/off is held in the connection param `params.on`, default ON). LEVEL is the shared **level_gain** scale **-∞ … +10.00 dB**
(UG p155; slider bottom = -∞ off, one step up is -96.0 dB) — every fader, send and the monitor use it.
The scale is a **discrete, non-uniform grid** (wide steps in the tail, finer toward 0 dB), not a continuous
dB value: these are the values the unit's own screens offer, so e.g. -15.0 dB cannot be dialled in (adjacent
detents jump -16 / -14). The sliders walk this grid **by index**, giving each detent equal travel so the
dense steps near 0 dB are not cramped (`core/levels.ts`). **Written over the control link, though, the unit
RETAINS an off-grid value rather than rounding it**: the written value reads back unchanged and is announced
by its own notify. So the grid is what the unit's own
UI offers, not what its storage accepts, and a readback is deliberately not snapped on the way in
(architecture.md): the plan says what the unit actually holds.
PAN/BAL uses the device scale **L63 – C – R63** (the UG shows C as the nominal centre; L63/R63 are the
hard-pan ends). PRE/POST states whether the send is tapped **before (PRE) or after (POST) the STEREO
main-fader level** (the CH → STEREO level). The STEREO send itself — being that reference — has no PRE/POST.

- STEREO — the channel's main fader path. In the block diagram it sits *outside* the dashed
  SEND blocks; LEVEL/PAN + a **STEREO-assign ON/OFF** stay editable. That ON is the **post-fader SEND TO
  STEREO switch** added in firmware V1.3 (`params.on`, default ON), **independent of the channel master
  (CH_ON)** — CH_ON mutes the whole channel, this ON only cuts the send into STEREO. It has **no PRE/POST**
  (this path is the PRE/POST reference point). Seeded at **unity (0 dB)**. In the console the head **MUTE chip**
  toggles this STEREO assign (just as it toggles the MIX TO ST send on a MIX strip); the channel master
  (CH_ON) is the **scribble power LED** (when off the strip dims, like the muted node in the graph).
- MIX 1 / MIX 2 — LEVEL/PAN/**PRE/POST** + **ON/OFF (SEND_ON)**. Seeded **ON at -∞ (off)**.
- FX 1 / FX 2 — LEVEL/**PRE/POST** + **ON/OFF (SEND_ON)** (FX-bus sends are mono and carry **no PAN**). Seeded **ON at -∞ (off)**.

Every send is always wired: 48 on URX44 / URX44V (8 CH × 5 (STEREO, MIX 1/2, FX 1/2) + 2 FX × 3
(STEREO, MIX 1/2) + 2 MIX→STEREO) and 38 on the URX22, which has 6 channels. The URX44V and URX22 counts are
confirmed on the unit; the URX44 count follows the official block diagram (not confirmed on hardware). So deletion
cannot thin the board. Instead **off (`params.on=false`) / -∞ sends are dimmed with a fine
dotted line** so the live routing stands out, and a toolbar **"Hide off sends"** toggle can drop them entirely
(shown by default). The MIX → STEREO TO ST switch (§3) is dimmed the same way when off.

> **BUS Type (MIX 1 / MIX 2, CH SETTING).** Each MIX bus is VARI (variable per-send level, the
> default and what the tool models) or FIXED. On a FIXED bus **a send keeps only its ON**: the unit
> takes it after the source's fader at a fixed level, placed by the source's own PAN / BAL, so the send's LEVEL,
> PRE/POST and PAN have no effect (the unit accepts and reads back writes to all three). **Pan Link**
> ties each send's PAN to its source's own PAN / BAL, so the per-send PAN is no longer
> independent: the unit holds every send pan into that MIX at its source's PAN / BAL and moves the
> source when one is written, so the app writes no send pan into a linked MIX; the plan's send pans take the
> sources' pans when Pan Link turns on and follow them while it is on, and turning it off leaves them (on the
> unit and in the plan) there. The unit turns Pan Link off when
> BUS Type goes to FIXED, and choosing FIXED in the app turns the MIX's Pan Link off in the plan too, which
> switching back to VARI leaves off. A document that carries both is written BUS Type first, then Pan Link. Both are stored on the MIX bus node; the connection panel hides the LEVEL, PRE/POST and PAN
> under FIXED and shows a short note for each that applies. Under Pan Link the PAN stays: turning a send
> pan moves its source's own PAN / BAL, as on the unit's SEND TO screen, and every linked send follows.
> The console applies the same rules in the SENDS rack (FIXED leaves a send into that MIX its ON alone: the
> PRE place stays empty, the mini-fader keeps its groove with no cap, and the SEND PAN column keeps the bus's
> name with no knob; under Pan Link the SEND PAN knob moves the strip), and so does MIDI
> (a mapped control on a locked value writes nothing). The board follows the same rule for a silent send: a send into a FIXED bus is
> drawn dimmed and dotted only when its ON is off, never for a stored -∞ level the unit does not apply.

> On the canvas a PRE MIX/FX send is drawn **dashed with an amber "PRE" tap marker just after the
> source**, so it is visible without selecting the connection. POST (the default) is solid and unmarked,
> and so is a send into a FIXED MIX bus whatever its tap holds, since the unit takes it after the fader.
> The marker is carried into image exports (PNG/PDF).

### 3. Bus-to-bus (`send` / `sendSwitch`)

- FX 1 / FX 2 channel → STEREO / MIX 1 / MIX 2 (`send`; **all fixed** — always wired, non-removable.
  The device has no "remove this routing", only a per-send ON switch (SEND_ON) and level, so the model
  matches that (same fixed + `params.on` model as the §2 input-channel → bus sends — every send unified).
  - The **channel → STEREO** leg is the FX main path: **no PRE/POST** but a **STEREO-assign ON/OFF** (LEVEL/BAL
    + the V1.3 post-fader ON `params.on` — the main path is the PRE/POST reference point).
  - The **MIX 1/2 sends** carry LEVEL/BAL/**PRE/POST** plus an **ON/OFF (SEND_ON)** held as a connection
    param (`params.on`, default ON) and toggled by the console's **MIX 1/2 rack enable chip**.
  - Each leg is seeded at **-∞ (off)** by default so nothing sums until raised. **All ship ON at the factory**
    (SEND_ON = 1 at -∞) and a `new` plan seeds them ON.
  - Each FX channel also has its own **channel ON/OFF** (mute), handled like the input-channel CH_ON.
    **Both FX 1 and FX 2 ship ON at the factory**. It is the console **scribble power LED** — the head MUTE
    drives the → STEREO assign ON/OFF (the per-send ON/OFF lives in the SENDS rack), so when the channel
    master is off the strip dims (unlit power LED), like the muted node on the canvas which is also tagged MUTE.
  - MIX 1 / MIX 2 buses also have their own **master ON/OFF** (a bus-master switch like the STEREO master;
    ships ON), independent of the MIX → STEREO TO ST switch. It is the console **power LED** (or the graph
    inspector) — when the master is off the MIX strip dims (the same indicator as a channel whose master is
    off). The STEREO / MIX inspector toggles sit at the
    top of the Parameters section under the same "Channel" label as an FX channel.
  - The STEREO master and each MIX bus also carry a **master BALANCE** — the bus output's L/R balance
    (±63, centre 0; a MIX bus's L/R instances are linked). It is edited in the
    graph inspector (below the fader) and on the CONSOLE master / MIX strip (a `BAL` knob). The device keeps
    the **BALANCE** label even with Pan Link on: Pan Link ties each *send's* pan to its source channel, which
    is independent of the bus output balance.
- OSCILLATOR → STEREO / MIX 1–2 / FX 1–2 (`sendSwitch`; an ON/OFF assign, not a
  summing send — the oscillator has one global level. Stereo destinations carry
  independent L/R in the wire (`oscL` / `oscR`); FX buses are mono)
- MIX 1 / MIX 2 → STEREO (`sendSwitch`; the "TO ST" send inside the MIX 1–2 OUT block — **fixed**, always
  wired and non-removable. ON/OFF only, no independent LEVEL/PAN; the on/off is the TO ST switch held in
  `params.on` (**off at the factory**), and off is dimmed on the canvas. Pushed to the device as the TO ST switch
  of the stereo MIX's L instance; confirmed by live param-notify)

> **Post Fader Send for FX (DAW Integration menu, V1.2+).** Each FX bus can additionally be fed by a
> MIX bus **post-fader** (FX 1 ← MIX n, FX 2 ← MIX n). This appears only when compatible DAW software
> is connected — a DAW-Integration-only setting, so the plan does **not**
> model it; the SIM view shows and writes it during Live sync while DAW Integration is on (architecture.md,
> "SETUP > Software Integration").

### 4. Streaming / monitor source (`source`, one receiver)

- STREAMING input source ← STEREO OUT / MIX 1 OUT / MIX 2 OUT (with DELAY)
- MONITOR 1–2 source ← STEREO OUT / MIX 1 OUT / MIX 2 OUT (MONO) on the unit's own list; also STREAMING,
  the other MONITOR and every channel, written over the control link (below)

**STREAMING always has exactly one source.** The unit's own source sheet for STREAMING offers STEREO,
MIX 1 and MIX 2 and no None, while MONITOR's offers None as well. The app keeps STREAMING the same
way (`DeviceModel.requiredSources`, STEREO being the factory selection): a new plan carries STEREO →
STREAMING; a document that names no STREAMING source is given that wire at load, and the status line
says so; drawing another source onto STREAMING replaces the wire it holds, as one undo step; and its
last wire cannot be deleted — the Inspector offers no delete for it and says how it is replaced. The
write never sends NONE to both halves of the STREAMING selector, nor to one of them (halves a plan holds
apart — below — are not written at all). A unit can still hold NONE there, since a
software write reaches it: a Fetch or a Live-sync start that finds it gives the plan STEREO in its place
and says so on the status line, and the next write brings the unit to STEREO (in a Live session, the flush
the operator's next edit starts). A read that finds a source the list does not offer (a channel's slot) does not take it —
STREAMING is left unread, and Live sync does not start. A plan can still hold no STREAMING wire after a
follow read or a `.urxf` import that finds NONE. An undo or redo that would remove the wire — undoing a
source drawn onto such a plan, or replaying an entry after a device read has moved STREAMING's source
under it — is held back instead, and the status line says so; so is one that would leave any input that
takes one source with two. A write of a plan with no STREAMING wire sends nothing to that selector, so
the unit keeps its state until a source is drawn onto STREAMING.

**Each of these sources is stored as two halves, L and R.** The unit holds whatever pair of halves a write
over the control link gives it — STEREO's R side on L and its L side on R, MIX 1's L side on both, one half
cleared — though its own source sheet offers only one source in order. A MONITOR also takes and holds, written
over the link, a source its own sheet does not offer: a channel, STREAMING, or the other MONITOR (never its own
output, which would route it back into itself), on either half; the app's rules take these as MONITOR sources. A
read takes both halves and holds any such shape as wires carrying lanes ([architecture.md](architecture.md), "An output's halves held apart"), and
no write sends either half of such a source: the unit keeps the halves it holds. At STREAMING a half naming a source the list does not offer
(a channel's slot) is not taken, as a whole source is not.

The STREAMING channel carries a **DELAY** (the DELAY screen, STREAMING channel only): an on/off, a
**Delay Time** (1.00 … 1000.00 ms, carried in 0.01 ms; the unit's own ms knob steps 1.00 ms, or 0.02 ms
pressed, keeping the hundredths a value holds, so a value on the 0.02 ms grid stays on it and one off it
stays off it, and the app's controls step the same way), and a **Frame rate** selector (24 / 25 / 29.97D /
29.97 / 30D / 30 / 60 / 120). The delay is a single time value; the frame rate only changes how that
time is shown in frames on the device — it does not alter the delay. Edited on the streaming bus node
(inspector DELAY section), not a wire.

### 5. Output patch (`patch`, one receiver)

Source selection for the analog outputs (MAIN / LINE).

| Output | Selectable sources | URX22 | URX44/44V |
| --- | --- | --- | --- |
| MAIN OUT | STEREO / MIX1 / MIX2 / STREAM / MONITOR1 / MONITOR2 (the unit's own list); CH 1–N OUT / a MONO IN pair (over the link) | ✓ | ✓ |
| LINE OUT | same as above | — | ✓ |

The unit's own list offers the buses alone, and the unit takes and holds every channel as well when it is written
over the control link, on either half. The app's rules take a channel at MAIN / LINE as they take it at a USB
output: one wire, or the two channels of a MONO IN pair as two wires, written L = the primary's slot, R = the
partner's (§6).

The patch is stored as two halves, L and R, and the unit holds whatever pair of halves a write over the
control link gives it: STEREO's R side on L and its L side on R, a channel on L and MIX 1's R side on R, one
half cleared. A read takes both halves and holds such a shape as wires carrying lanes, and no write sends either
half of such a patch: the unit keeps the halves it holds ([architecture.md](architecture.md), "An output's halves held apart").

> PHONES 1 / 2 / front are a **fixed 1:1 wire** to MONITOR 1 / MONITOR 2 / MONITOR 1 with no
> source select, so — like DAW Rec — they are **not modeled as editable nodes** (user guide:
> "The Monitor 1, 2 signals are output from PHONES 1, 2").

### 6. USB OUT Signal Assign (`patch`, one source or a MONO IN pair)

| Output | Selectable sources |
| --- | --- |
| USB MAIN OUT A / B / C | STEREO OUT / STREAM OUT / MIX1 OUT / MIX2 OUT / CH 1–N OUT / a MONO IN pair (the unit's own list); MONITOR 1 / MONITOR 2 (over the link) |
| USB SUB OUT | same as above |

The unit takes and holds a MONITOR as well when it is written over the control link, on either half; the app's
rules take it.

The unit's own list offers each MONO IN pair beside the single channels. The pairs are the model's mono
channel pairs: **CH 1/2 and CH 3/4 on the URX44 / URX44V, CH 1/2 alone on the URX22**, whose CH 3/4 is a
stereo channel and so is one source already. A plan holds a pair as **two ordinary `patch` wires** into
the output, one from each channel, with no field of its own. A USB output therefore takes one wire, or two
that are the two channels of one pair in either order; any other second wire, and any third, is not held
(`monoPairOnly`): a drop of one onto the canvas replaces what the output holds, and a document carrying
one (a file, a `?plan=` link) is refused at load.

- **What is written.** The source select has an L and an R half. A single source writes its own L / R
  ports — a single mono channel is its one input slot on both halves — and a pair writes **L = the
  primary (odd) channel's slot, R = the partner's**, whatever order the two wires sit in. A pair
  written that way over the control link shows on the unit's own screen as that pair (`CH3/4`), and a
  pair chosen on the unit's own screen (`CH 1/2`) is announced in the same layout, the primary's slot on
  L and the partner's on R. Wires carrying lanes write neither half: the unit keeps the halves it holds. Any other set of
  ordinary wires into a USB output is written as its first wire alone.
- **What is read back.** The primary's slot on L and the partner's on R reads as the pair's two wires;
  one mono slot on both halves reads as that one channel, dropping a partner wire the plan held. Halves
  in any other combination — the pair the wrong way round, two channels of different pairs, a channel
  on one half and a bus's side on the other, one half selected and the other clear — are read as wires
  carrying lanes, one per source, each naming the half it feeds ([architecture.md](architecture.md),
  "An output's halves held apart"). The unit's list offers none of these, yet each of them, written over
  the control link, is accepted and held. On a URX44V's own screen, for USB MAIN C on System 1.5.0.1,
  CH 4 on L with CH 3 on R and CH 2 on L with CH 3 on R left the source field **blank**, and CH 3 on L
  with R clear showed `CH 3/4`, the label CH 3 and CH 4 as a pair also show. A half naming a port no
  node owns stays **unread**: the node keeps the plan's own wires and carries the unread badge, and the
  read report names the port.
- **The pair's Signal Type does not reach the USB outputs.** Linking and unlinking the pair (Signal
  Type STEREO / MONO × 2, see "Fixed (non-wireable) elements") leaves a USB output's source where it
  is, and while the pair is linked the unit's list still offers each of its channels alone. So a link
  transition writes no USB output, and a linked pair's channel may feed one on its own.
  On the canvas, drawing a channel of a linked pair puts the pair on the output
  ([architecture.md](architecture.md)).

> The three items above were confirmed on a URX44V on System 1.3.1.0 and again on System 1.5.0.1. On 1.3.1.0
> the screen was read for the pair the wrong way round alone; the other two shapes' screen was read on 1.5.0.1.

### 7. DAW Rec Signal Assign (fixed, no node)

- CH n OUT → USB DAW OUT n is a **fixed 1:1 wire** (the block diagram shows no source-select box)
- Because it cannot be re-routed, it is **not modeled as an editable node** (there is no `USB DAW OUT` node)
- N = 10 (URX22) / 12 (URX44, URX44V)

### 8. SD Rec Signal Assign (`record`, one source per track pair; URX44 / URX44V only)

- microSD Rec records up to **16 tracks** as **8 stereo track pairs** (1/2, 3/4, … 15/16). Each pair
  selects **one** record source — a **channel pair** (CH 1/2 … CH 11/12), **STEREO**, or a **MIX**
  bus (block diagram: "SD Rec Signal Assign"; RECORDER menu = Track Count + per-pair Source select +
  a read-only level meter). Written over the control link, every track also takes and holds STREAMING and
  MONITOR 1 / 2, which the unit's own list does not offer; the app's rules take them.
- It is a **single source select** (`record`), not a summing send: there is **no per-source level /
  pan / PRE-POST**. The recorded tap is the channel's **Rec Point**.
- The SD Rec node (`out.sdrec`) is a header; the 8 track-pair slots (`out.sdrec.t1` … `t8`) hang
  stacked below it and are wired from their source. **Track Count** gates how many pairs are active
  (slots beyond it are hidden). microSD playback is 2-track (stereo), represented as the single input
  source `microSD Playback`.

> **Live control**: the per-track source assign is read and written over vd (one port ref per
> track). The unit stores a source per **track**, not per pair: it holds a pair whose two tracks are not
> one source's L and R in order (track 1 on STEREO L with track 2 on MIX 1 R), and a write to one track
> does not move the other. A read takes all 16 tracks one by one and holds such a pair as wires carrying
> lanes, one per source, each naming the track it feeds. A mono channel is held per channel there, as at a USB
> output: CH 2 on a track is a lane from CH 2 itself, though the record list names the pair by CH 1, and only CH 1
> on track L with CH 2 on track R is the pair's one wire from CH 1. No write sends either track of such a pair: the
> unit keeps the tracks it holds ([architecture.md](architecture.md), "An output's halves held apart").
> **Track Count is read back but never written** — over the control link it can only ever
> be set to "two tracks", so software could not raise it again (see
> [known-issues.md](known-issues.md)). The factory
> assignment is tracks 1-12 = CH 1-12, tracks 13/14
> = none, tracks 15/16 = STEREO, Track Count 16.

> **Source of the track count**: the URX44V records **up to 16 tracks** to microSD and plays back
> **2 tracks** (official Yamaha URX44V product spec). The URX44 also supports microSD recording.
> DAW recording exposes channels **1–12 individually** over USB (verified on hardware).

### 9. HDMI THRU (fixed passthrough, no node, URX44V only)

- HDMI input (Audio 2ch + Video) → HDMI THRU is a **fixed 1:1 wire** with no source select, so —
  like DAW Rec — it is **not modeled as an editable node**.
- The HDMI input itself remains a selectable channel source.

### 10. Ducker key source (`key`, one receiver)

- Ducker 1–4 Source ← CH 1–N OUT / STEREO OUT / MIX 1 OUT / MIX 2 OUT (sidechain trigger select)
- **A channel key is that channel's CH OUT — the same Rec Point tap as a direct out, ahead of its
  fader and Ducker** — so the source channel's fader / mute do not change the trigger. A bus key
  (STEREO / MIX) is the bus's own OUT, i.e. **after its output insert FX** — the block diagram labels
  `STEREO OUT` / `MIX 1 OUT` / `MIX 2 OUT` on the far side of the `INS FX` block, and those are the
  names the `DUCKER 1-4 SOURCE` block takes as its inputs. The planner notes this on a channel-sourced
  key wire in the inspector.
- **A stereo key is summed to mono before the detector — a sum, not an average and not a louder-side
  pick.** The block diagram puts a `MONO` block between the stereo sources (CH 5/6-11/12 OUT, STEREO
  OUT, MIX 1-2 OUT) and the Ducker Source select, and what it does with the two sides is add them.
  So for correlated material the level the ducker compares against its threshold sits **6 dB above
  either side alone** — a centred source triggers a ducker that the same source hard-panned would not.
  For uncorrelated sides there is **no fixed offset**: where the trigger lands relative to either
  side's level depends on the material, not on a constant (see
  [channel-tuning.md](channel-tuning.md), "Four lanes in three slots"). Only the MONO IN channels
  bypass the block.
- Each ducker lives on one stereo channel, so Ducker 1–4 map in order to the model's stereo pairs: URX22 = CH 3/4, 5/6, 7/8, 9/10; URX44 / URX44V = CH 5/6, 7/8, 9/10, 11/12. The on-canvas node is labeled simply `Ducker` with the host pair in its sublabel (`CH 5/6 · Source`); the 1–4 ordinal is the block-diagram enumeration only — the hung position already names the channel, so it is not repeated on the node.
- Because a ducker belongs to its host channel rather than being a standalone output, it is drawn as a dedicated `ducker`-kind node hung directly below the matching stereo channel (placement, movement and hide behavior in [architecture.md](architecture.md)).
- When a ducker's on/off (`duckerOn`, factory OFF) is off, the node dims and gets an `OFF` tag like a muted channel (it marks bypass, so the tag is `OFF` rather than `MUTE`).
- The Ducker sits **post-fader** on the channel's main path, so the STEREO main path and POST sends are ducked but a **PRE (pre-fader) send taps ahead of it and is not ducked**. When a ducked channel has a PRE send, the inspector flags that send next to its fixed-connection note (no canvas indicator, to avoid clutter).

## Fixed (non-wireable) elements

- The channel-strip processing order (Ф → HPF → GATE → COMP → EQ → INS FX) is fixed.
  The channel's **Rec Point** (recording / direct-out tap) selects a stage along this chain:
  MONO IN offers PRE GATE / PRE COMP / PRE EQ / PRE INS FX / PRE FADER; ST IN (EQ only) offers
  PRE EQ / PRE FADER. Default PRE FADER. Stored as a per-channel parameter, not a wire.
  In SSMCS mode the list drops PRE EQ (the morphing strip has no discrete EQ stage), and
  switching to SSMCS with PRE EQ selected moves the tap to PRE COMP (device behavior,
  mirrored by the planner). The write sends a channel only a stage its own list offers
  (`recPointOptionsFor` in `core/control/params.ts`, shared by the Inspector's menu and the
  self-test's sweep): a stage it does not offer goes out as PRE FADER, a PRE EQ in SSMCS mode
  as PRE COMP, and a loaded document holding one opens there, reported.
  - **A channel direct out to USB MAIN / SUB, MAIN / LINE, a MONITOR or microSD Rec is tapped at this
    Rec Point** (i.e. before the fader and Ducker). At a MONITOR, MAIN OUT and LINE OUT this was measured, on the URX44V and the URX22:
    with the channel's fader at −∞ and its ON off, the output still carries the channel, and the level
    follows the Rec Point's stage (ahead of a shut gate at PRE GATE, silent at PRE COMP). To send a
    fader/Ducker-processed signal to those outputs you must route via a STEREO / MIX bus (the bus is
    post-Ducker). The planner surfaces this (`directOutTarget` in `core/routing.ts`): a channel's
    direct-out wire is annotated as a Rec Point tap, and **a channel whose Ducker is on and is wired to a
    direct out other than microSD Rec raises a warning at the top of the inspector**
    (`duckerBypassWarnings`). microSD Rec is excluded from the
    warning — dry recording is a valid workflow — and gets a neutral note pointing at Rec Point.
    On the canvas these routes leave a dedicated **Rec Point tap jack on the channel's top edge**
    rather than its right-edge output, so the bypass is visible in the diagram itself; see the
    "Rec Point tap jack" section of `architecture.md`.
- MONO IN selects a **COMP/EQ Type** (CH SETTING) — COMP->EQ or **SSMCS** (Sweet Spot Morphing
  Channel Strip), mutually exclusive. SSMCS replaces the COMP / 4-band EQ with a dedicated morphing
  strip: pick one **Sweet Spot Data** preset (6 generic + 28 artist/use-case = 34), then shape it
  with **Comp Drive** / **Morphing** / **Out Gain**. Its compressor carries Attack / Release /
  Ratio / Knee plus a side-chain filter (Q / Freq / Gain), and its EQ is **3-band (Low shelf / Mid
  peaking / High shelf)** — not the 4-band PEQ. ST IN has no SSMCS (always EQ only). The inspector
  swaps the COMP/EQ sections for the SSMCS sections per the type, with the SSMCS Main section between
  GATE and COMP. SSMCS and COMP->EQ are separate banks on the device that are not preserved across a
  switch, so switching the type reloads the destination bank to factory (matching the device — the
  previous bank's edits are gone, and re-entering a bank always starts from factory): SSMCS turns
  COMP/EQ on and resets every value to the device initial; COMP->EQ resets to COMP off / EQ on and
  reloads the factory comp / 4-band EQ / EQ 1-knob values. GATE is type-independent and untouched. The
  SSMCS initial values are read from a real MONO IN SSMCS bank with the default "01 Basic" preset loaded.
- Every EQ (input channels and output STEREO / MIX buses) has a **1-knob** mode where one knob drives
  the whole 4-band PEQ: an **on/off**, a preset **type**, and a **level** (effect depth 0–100 %). The
  type is a shared preset of **three types — Intensity / Vocal / Loudness — on mono, stereo, MIX and
  STEREO EQs alike**. The unit's own MONO IN EQ screen (read on a URX44V) and STEREO EQ screen list the
  three, a write of each type is accepted on mono CH1, stereo CH5/6, MIX1 and the STEREO master, and
  writing a type forces the 1-knob level to that type's neutral point; with 1-knob on, writing Vocal or
  Loudness also sets each band's ON (Loudness all four on, Vocal LOW off and the other three on). When 1-knob is on
  the device recomputes the 4-band PEQ from the knob, so the tool does **not** author the band values
  (they are device-driven); the EQ tuning screen keeps the band rows reserved out of sight and the write skips the band
  commands.
  At Intensity the level scales a **base curve**, a gain per band that the unit keeps beside the bands in effect:
  each band's gain in effect is its base gain × level / 50, rounded to 0.1 dB and held within ±18 dB. The unit
  computes the bands from the base only at a level that changes — a level written at the value it already holds
  moves nothing — and it replaces the base with the gains in effect when the 1-knob goes on and when Intensity is
  written as the type. The base gains take writes over the control link on mono, stereo, MIX and STEREO EQs, and a
  write of one moves nothing else but, on a MIX, the same gain of its other side (confirmed on a URX44V and a URX22, System 1.5.0.1, the law above on the URX44V's
  mono CH3 and the URX22's mono CH1; not confirmed on a URX44). The tool writes them while the 1-knob is on at
  Intensity, after the type and before the level, and writes a neighbouring level just ahead of the level so that the
  level changes.
- Since System firmware V1.5 each output bus — STEREO, MIX 1 and MIX 2, the buses the official block diagram
  (revision D0) gives a GEQ block — selects an **EQ Type**: the 4band PEQ above or **Flex12GEQ**, a 31-band graphic
  EQ on the 1/3-octave series from 20 Hz to 20 kHz. Each side of the bus has its own [GEQ] switch, GEQ Limit
  (±15 dB, ±12 dB, ±6 dB or −24 to 0 dB) and bands, a GEQ Link copies one side onto the other (L → R or R → L), and
  the unit's own screen lets at most twelve bands of a side away from 0 dB. Switching a bus's EQ Type on the unit,
  either way, turns its EQ and both sides' [GEQ] on, flattens the base curve its EQ 1-knob works from and, on a MIX,
  turns the GEQ Link off (confirmed on a URX44V, System 1.5.0.1); a switch written over the control link does the same,
  either way (confirmed on a URX44V, System 1.5.0.1, on the STEREO, MIX 1 and MIX 2). The unit's switch also puts
  the bus's 4band PEQ —
  each band's ON, the LOW and HIGH filter types, Q, frequency and gain — and its EQ 1-knob type and level back to
  their factory values (every band on; Shelving; Q 0.71; 125 Hz, 1 kHz, 4 kHz and 10 kHz; 0 dB; Intensity, level 0),
  on both sides of a MIX, and a switch to Flex12GEQ made with the EQ 1-knob on turns the 1-knob off as well. A switch
  to Flex12GEQ written over the control link puts the same values back; a switch back to 4band PEQ written over it
  puts none of them back. (Confirmed with the EQ 1-knob off: on a URX44V, System 1.5.0.1, the unit's own switch both ways on the
  STEREO and on MIX 1 and to Flex12GEQ on MIX 2, and the control link's switch to Flex12GEQ on the STEREO and on
  MIX 1; on a URX22, System 1.5.0.1, the unit's own switch to Flex12GEQ on the STEREO and on MIX 1. With the EQ
  1-knob on — the URX44V's STEREO switched by the unit and over the control link and its MIX 1 switched by the
  unit, each to Flex12GEQ — every band's ON and the HIGH filter type already held their factory values, so whether
  the switch puts those back then is unconfirmed.) The tool's own switch does what the unit's own does, either
  way: it turns the EQ and both sides' [GEQ] on and, on a MIX, the GEQ Link off, and puts the 4band PEQ and EQ
  1-knob back to the same factory values, so the plan ends where the unit's own switch leaves the unit; the factory
  values a switch back to 4band PEQ leaves in the plan are sent like any other edit. The input channels have no GEQ. Flex12GEQ runs at 48 kHz and below
  ("Sample-rate-dependent constraints"), and what the control connection writes of it is in
  [known-issues.md](known-issues.md).
- The mono CH and stereo CH structure is fixed (only the count varies per model). A MONO IN pair
  (CH1/2, CH3/4) carries a **Signal Type** (CH SETTING): STEREO links the two adjacent channels,
  MONO × 2 keeps them independent (the default). The tool keeps both nodes and stores the flag on the
  pair's primary (odd) channel — it does not merge them into one node — and draws a heart tie between
  the pair when linked. STEREO adds a **PAN / BAL** mode, and **entering STEREO lands in BAL**, as it does
  on the unit. Switching the mode — or entering STEREO, or leaving it — re-initializes the pan of **every
  bus send** (STEREO / MIX 1–2 / FX 1–2) from both pair members, matching what the unit moves on the same
  transitions (a channel's CH PAN is the pan of its fixed send into STEREO, so it moves with them):
  PAN hard-pans the odd channel left (L63 = −63) and the even one right (R63 = +63); BAL and leaving STEREO
  centre both (C = 0), and the send pan then reads as a BALANCE (as a native stereo channel does — shown
  identically in both GRAPH and CONSOLE). **A linked pair holds one set of values whatever the mode**: an edit
  to either channel is auto-mirrored to the other (the node params except the polarity invert below, plus each
  send's LEVEL / PRE-POST / ON), because that is what the unit does: with the pair in PAN, a write to one
  member's gate threshold, gate ON, compressor threshold, HPF frequency, CH fader, CH ON, STEREO-assign ON,
  MIX send level, MIX send ON or MIX send PRE-POST moves the other member's with it. **What the mode decides
  is the pan.** In BAL it is the pair's single shared balance, so both channels read the same value (the
  re-init above seeds it centred) and it mirrors with everything else; in PAN each channel keeps its own CH
  PAN and send pans, and a write to one member's leaves the other where the transition put it. The Signal
  Type / PAN-BAL flags live on the primary alone. **The head amp is each member's own — A.Gain, Clip Safe,
  the polarity invert, +48V and Hi-Z**: with the pair linked, a write to one member's leaves the partner's
  where it is, in BAL as well as in PAN, and LINKING an unlinked pair leaves both members theirs rather than
  copying the secondary's from the primary. The polarity invert is the channel's and the app's mirror leaves it with the
  partner; the other four are the jack's each member reads (§1), outside the pair's node params, so the mirror
  never reaches them and the link transition writes none of them — a pair fed by two different jacks keeps two
  preamps. The metering answers to Signal
  Type as well: the unit's channel tuning screens meter such a pair as one channel in either mode, which
  [channel-tuning.md](channel-tuning.md) carries.
- **A STEREO pair may hold a compander as its insert FX, and nothing else.** COMPANDER-H / COMPANDER-S
  are the only channel effects the user guide's Effect list marks as running on such a pair (where they
  run in stereo across it); the four GUITAR AMP CLASSICS and PITCH FIX say "Cannot be used when Signal
  Type is stereo". The tool locks those five in the insert-FX menu of both members while the pair is
  linked, on either pair and on every model that has one — the Effect list states this per EFFECT and names
  no model, in a guide that covers all three, and a URX22 has MONO IN channels and a Signal Type like the
  others — and the Signal Type transition itself clears
  whatever the pair was holding — in **either** direction, so leaving STEREO with a compander held
  releases it. This is a per-effect rule and not a rate one; the ceilings below are asked first, so a
  linked pair above every ceiling reports the rate.
- **Every channel / FX-channel send is fixed** (the STEREO main path plus every MIX 1–2 / FX 1–2 send), as is
  **MIX 1/2 → STEREO (TO ST)**: always wired, shown pre-connected, and non-removable. Unlike the items above
  they *are* drawn as wires (between visible nodes) since their LEVEL/PAN/PRE-POST/ON (SEND_ON; TO ST is ON/OFF
  only) remain editable; only the routing is locked, and an off (ON=OFF) / -∞ send is dimmed on the canvas (§2).
- MONITOR 1 / 2 have an output **ON/OFF** (the MONITOR-screen [ON] button, factory ON), toggled on the
  MONITOR node and via the **scribble power LED** on the console MONITOR strip (which has no MUTE chip — it
  has no → STEREO send).
- PHONES 1/2/front are a fixed 1:1 wire to the MONITOR buses (no source select, no node). PHONES
  carries the same signal as its MONITOR bus but has its own **PHONES Level** (a unit-less 0.0 …
  10.0 scale, independent of the monitor fader), edited on the MONITOR 1 / 2 nodes — PHONES 1 ↔
  MONITOR 1, PHONES 2 ↔ MONITOR 2.
- The CUE bus (solo/monitor interrupt) is **not part of the plan**: its routing is cleared at power-off, so
  it cannot hold a persistent assignment that a saved plan would represent. Which strips are cued is state of a
  Live-sync session, held outside the plan (architecture.md, "CUE" under "What the app models, and what it leaves
  to the unit"), and the board draws no node for the bus.
- **When the model is edited, the sources each receiver can select are counted, one receiver at a time.**
  A receiver left with a single possible source is one of the fixed 1:1 wires above and gets no editable
  node.

## Sample-rate-dependent constraints

| Constraint | Condition |
| --- | --- |
| Every INS FX unavailable | sample rate above 96 kHz |
| Pitch Fix (INS FX) unavailable | sample rate above 48 kHz (88.2 / 96 kHz; the user guide's Effect list) |
| Stereo channel (CH 5/6–11/12) EQ unavailable | sample rate 176.4 / 192 kHz |
| FX2 unavailable | sample rate above 96 kHz |

> These are surfaced as **warnings** (an inspector notice plus a dimmed, dashed outline on the
> affected node); they do not forbid the wiring itself — matching the device, which keeps the
> routing when the rate changes. The sample rate is set per plan and persisted in the plan JSON.

Two settings go further than a warning, on the unit and in the tool alike. Above its rate limit an
INS FX is taken off — the unit puts that channel or bus on No Effect — and above 48 kHz an output
bus's Flex12GEQ (System firmware V1.5; the block diagram's note) goes back to 4band PEQ with every
GEQ band at 0 dB. Neither comes back when the rate comes down. The tool makes the same change to the
plan when its rate goes up, in the app or by writing at a unit's higher rate, and says what it took
off. A plan opened at a rate above 48 kHz keeps its Flex12GEQ values, held read-only until its rate
is 48 kHz or below.

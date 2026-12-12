# Known issues

> 日本語版: [../ja/known-issues.md](../ja/known-issues.md)

A list of current limitations. See [device-model.md](device-model.md) for the
routing rules in detail.

## CH → FX send Pre/Post cannot be pushed to the device

The Pre/Post of a channel's send to **FX 1 / FX 2** can be set freely in the
planner — the plan records the intended value — but it cannot be written to the
URX from software: the device only accepts this setting from its own front panel
(LCD). While live sync is connected the control is therefore read-only and shows
the device's own value. With or without a session, the Inspector says under the row
that the app never sends it and that it is switched on the unit. The CONSOLE's PRE
button says the same in its tooltip before a session; while live sync is connected,
its tooltip says that the device does not accept the change. Where the sample rate
takes FX 2 away, a send into FX 2 says that instead.

A Pre/Post changed **on the unit while live sync is connected** does reach the
app: the unit announces the change, and the app subscribes to these addresses
even though it never writes them. The control follows within about a second.

The subscription is what carries it, and the shape can recur elsewhere: a notify
registration made of exactly the addresses the app emits leaves an address the app
only ever reads in no registration, so the unit's announcement reaches nobody and
the value catches up only at the next full read. Nothing is wrong with the device
or the protocol in that case — the registration is the only thing missing.

The Pre/Post of **CH → MIX** and **FX-channel → MIX** sends can be written to the
device as usual.

> Background: only the device's front panel can set the CH → FX send Pre/Post — the
> broker rejects a software write.

## The CH SETTING Icon is not modeled

The device's CH SETTING offers an **Icon** alongside its name and color, but the
planner intentionally does not model it. Every node kind — mono channels included
— exposes the icon over the broker, and the value is a bare glyph id that carries
no hint of which picture it selects, so supporting it means calibrating the whole
glyph set against the unit's screen first. The name and the color are supported because their values are
self-describing.

## While the Multi-Band Compressor's 1-knob is on, its values are the unit's

The unit's multi-band compressor has a **1-knob** — an On switch and a Level — that sets
the whole effect from one number. Both are offered and both are written, like the 1-knobs
on the COMP and EQ screens.

Switching it on is not an edit but a preset: the unit refills every other value of the
effect with the type's own — the three bands' Bypasses among them, which it clears — and
switching it off leaves them there rather than putting back what was set. The ON transition
sets every one of them — the three bands' Threshold, Ratio, Gain, Attack and Bypass, the
shared Release, both crossovers and the output gain (confirmed on a URX44V).

Every Level change afterwards reasserts all but one of them: nine are recomputed from the
Level (**Threshold, Ratio and Gain in each band**) and nine are pinned straight back to fixed
values whatever was written over them (**the three Attacks, the three Bypasses, the shared
Release and both crossovers**). The planner stops writing those eighteen while the knob is
on, and the tuning screen locks the same rows.

**The output gain is set at the switch and then left alone** — a Level change does not move
it, but the unit's own screen does not let it be turned while the knob is on either. Written
away from the preset AFTER the knob is switched on, each of the seven values the Level does not
recompute takes the value and holds it, and the next Level change puts six of them back while
the output gain keeps what was written (confirmed on a URX44V). The planner
treats it as the unit does: it stops writing the output gain while the knob is on and locks
its row, and switching the knob on in the planner sets the Level to 0 and the fixed values —
each band's Attack and Bypass, the Release, both crossovers and the output gain — to the
type's own, so the rows read what the unit holds with Live sync off too. A loaded plan that
carries other values there beside a knob that is on is set to them.

## While Pitch Fix's MIDI Control is on, the notes are the unit's

Pitch Fix's **MIDI Control** picks where the correction takes its target notes from. From
**Setting** on they arrive on a USB-MIDI port of the unit's own, and a change of mode moves
the Scale and the twelve-note mask the way the unit's own screen does (confirmed on a URX44V).

The selector itself is offered and written, and so is the Scale, from the list the unit's
own screen offers in that mode: every scale but Chromatic under Setting, Custom and Single
under Real Time. The twelve notes are not written while the mode is anything but Off:
writing them would put the operator's pre-change mask straight back over the erase the unit
had just performed. The tuning screen locks the note row, and releases it as soon as the
mode goes back to Off.

## CUE is controlled during Live sync only, and never saved

The **CUE** of each channel, FX channel, MIX bus, STEREO and STREAMING is switched
from the CONSOLE, from the node's CUE row in the inspector (and from a MIDI control
assigned to it) and followed from the unit while Live sync is on. It is **not part of
the plan**: the unit clears it at power-off and keeps it in no scene and no settings
file, so a saved plan, an undo and an image export carry none of it (see
[device-model.md](device-model.md) and the CUE notes in [architecture.md](architecture.md)).

With Live sync off nothing is cued in the app: the cues are forgotten when a session
ends, and neither the CONSOLE's CUE chips, the inspector's CUE row nor a MIDI control
assigned to a CUE switch one. A chip can still be armed for MIDI learn, so a control
can be assigned to it.

While a MONITOR plays the CUE bus (anything is cued and its Cue Interrupt is on), its
CONSOLE strip meters the CUE bus.

> Confirmed on a URX44V and a URX22 (System 1.5.0.1): the CUE bus meter, and each monitor's
> output replaced by the CUE bus as its own Cue Interrupt says. Not confirmed on the URX44, which
> is assumed to behave as the URX44V.

The unit's **CUE Mode** (System firmware V1.5: *Mix CUE* or *Last CUE*, on its MONITOR
screen) is the session's in the same way. While Live sync is on, the status bar and each
MONITOR node's panel show the unit's mode and switch it, and under *Last CUE* a cue turned
on replaces the other cues of its group, as on the unit. Switching the mode turns every
cue off — the unit does, and the app with it. The mode is not part of the plan: with Live
sync off it is not shown on the status bar, and the MONITOR panel's row is read-only.

> Confirmed on a URX22 and a URX44V (System 1.5.0.1): the Last CUE rule on both, and on
> the URX44V a mode written over the control connection.

## An HPF frequency outside 40–120 Hz cannot be written to the device

Since System firmware V1.5 the unit's own **[HPF Freq.]** knob sets 20.0 to 600 Hz, in sixty
stops, the same sixty whether it is turned pushed in or not. The control connection is narrower than the knob: it refuses a write outside 40–120 Hz,
and the range it publishes for the parameter is still 40–120 Hz.

URX Router therefore holds any of the sixty stops in a plan and reads whatever the unit holds,
but writes only the twenty stops from 40 to 118 Hz:

- **Write to device** leaves an HPF frequency outside 40–120 Hz out of the write. The status
  line names the channels, and the unit keeps its own value there.
- With or without a session, the Inspector says under *HPF Freq* that a value outside 40–120 Hz
  is never sent.
- **During Live sync** the Inspector's *HPF Freq* offers 40 to 118 Hz. A frequency the unit's
  knob puts outside that range is shown and followed, and an undo that would put one back is
  held until the session ends.
- **120 Hz is not one of the stops** — the nearest are 118 and 125 Hz. A plan holding 120 Hz
  opens on 118 Hz, and a unit still holding 120 Hz from the earlier firmware reads as 118 Hz;
  a write then sets it to 118 Hz.
- The device self-test (experimental mode) does not start while a channel's HPF
  frequency is outside 40–120 Hz, since it could not put that value back.

> Confirmed on a URX44V (System 1.5.0.1, Device Center 2.3.0). Not confirmed on the URX22 or
> the URX44.

## An input gain between whole dB is written in whole dB

The unit keeps an A.Gain or a D.Gain written to it between whole dB over the control
connection, and URX Router reads it as the unit holds it. A write sends A.Gain and D.Gain
in whole dB, a half-dB tie rounding down:

- **Write to device** and **Live sync** send the gain rounded to a whole dB, and the unit
  holds the rounded value afterwards.
- The device self-test (experimental mode) does not start while the unit holds
  such a gain on a jack or source the run writes, since it could not put that value back.

> Confirmed on a URX44V (System 1.5.0.1): the unit keeps an A.Gain and a D.Gain written
> between whole dB. Not confirmed on the URX22 or the URX44.

## STEREO's Flex12GEQ bands above 20 Hz cannot be written to the device

Since System firmware V1.5 an output bus (STEREO, MIX 1, MIX 2) can run **Flex12GEQ**, a 31-band
graphic EQ, in place of its 4band PEQ. Every band of MIX 1 and MIX 2 can be written over the
control connection. On STEREO only the 20 Hz band can: the control connection refuses a write to
the other thirty bands, on either side.

URX Router therefore treats those thirty bands the way it treats the CH → FX send Pre/Post:

- STEREO's GEQ screen says so from the start: with or without a session, its note says that the bands
  above 20 Hz are never sent and are moved on the unit's GEQ screen. While the bus's EQ ON is off, the
  bus uses 4band PEQ or the side on screen has its [GEQ] off, the note says that instead
  ([channel-tuning.md](channel-tuning.md#geq)).
- The plan records any value for them, and the GEQ screen edits them while no session is up.
- **Write to device** leaves them out, and the unit keeps its own values there.
- **During Live sync** their faders on STEREO's GEQ screen are read-only and show the unit's
  value. A change made on the unit's own GEQ screen reaches the app, since the unit announces it
  and the app subscribes to those bands although it never writes them. A MIDI control mapped to
  one of them takes no value while the session is up, and Gain Flat on STEREO's screen is held,
  since the bands it would flatten are those the link does not take.

> Confirmed on a URX44V and a URX22 (System 1.5.0.1), and on the URX44V that a change made on
> the unit's own GEQ screen is announced. Not confirmed on the URX44.

## An output whose L and R come from different sources is not written

The unit stores the source of MAIN OUT, LINE OUT, each USB output, MONITOR 1 and 2 and STREAMING as two
halves, L and R, and the source of each microSD Rec track on its own. Its own screens set one source in
order, but a write over the control connection can set the two halves apart — swapped, two different
sources, one half cleared — and the unit keeps that ([device-model.md](device-model.md) §4, §5, §6, §8).

URX Router reads such an output and draws one line per half, but never writes one:

- **Write to device** leaves it out: neither half, nor either track of a microSD Rec track pair, is
  written, and the unit keeps what it holds there. The confirm names the output, and so does the status
  line when nothing else is written.
- **During Live sync** the app follows the unit's halves there and writes nothing to them, and an edit
  that would leave such an output's halves apart in another way is held back: deleting one of its two
  connections on the board is not done, from the moment the session starts, and an undo or redo that would hold its halves apart differently
  is held until the session ends. Drawing a source onto the output puts that one source on both halves,
  and that is written; so is a choice on the SIM view, None included. A settings file (`.urxf`) imported
  during the session is taken, and the status line names such outputs as not written.
- The device self-test (experimental mode) neither moves such an output nor restores it.

## Nothing is written while the unit is under Console Lock

System firmware V1.5 adds **[Console Lock]** to the unit's SETUP menu. The unit goes on taking
writes over the control connection while it is locked, so URX Router holds its own writes back
for as long as the lock stands, and never locks or unlocks the unit itself:

- **During Live sync** a strip above the board says the unit is locked. An edit that would
  change what the session writes is put back with nothing sent, and an operation outside the
  plan that would write — a cue, CUE Mode, a stereo channel's displayed side, Device setup,
  Follow USB — is refused; both say so on the status line. An edit that writes nothing (a node
  moved, a note, a colour) stands. What had not been sent when the lock arrived is read back
  from the unit, and nothing is sent once the unit is unlocked: edit again to send.
- **Outside a session**, Write to device, Device setup's Apply and the Follow USB badge refuse a
  locked unit. A lock that arrives while one of them is writing stops it at the next command;
  Write to device says how much it sent. Writing again once the unit is unlocked compares the unit
  with the plan again and sends what differs then, a setting the part already sent made the unit
  change included.
- The device self-test (experimental mode) does not start on a locked unit. One the lock —
  or a loss of the connection's notifications — stops after it has written leaves the unit changed,
  and **Restore after self-test** in the Device menu puts it back once the unit is unlocked.
  Quitting the app before that loses what the restore needs.

> Confirmed on a URX44V (System 1.5.0.1). Not confirmed on the URX22 or the URX44.

## Live control is hardware-verified on the URX44V and the URX22

Live device control was developed against a real **URX44V** and checked on a real
**URX22** as well. On the URX22 the control map was read back from the unit: the
value of every input port, the address of every D.Gain, the jack each input-stage
address reaches and the jack that carries HI-Z (jack 2), the stereo channel block,
the channel slots the USB OUT and ducker key selectors take, the [CUE] flag of each
strip, the link between a stereo channel's displayed side and the LCD selection, and
every always-wired send. The settings inside an insert effect or an FX effect were read
off the URX22's LCD as well, and match the values, encodings and ranges calibrated on
the URX44V. The factory-initial plan
matches the unit too: a new plan written to a factory-initialised URX22 leaves every
address it writes at the value the unit already holds, the sample rate aside, which follows the USB host while
Follow USB is on. The **URX44** reuses the URX44V control map verbatim (the only
hardware difference is the HDMI input, which is not routed by default), so it is
expected to match but has not been verified on hardware. On the URX44 the input
stage is written per MIC/LINE jack and per digital source at the addresses the
URX44V uses, each source's D.Gain at the one instance written there; which jack each
address reaches, which source each D.Gain address feeds, and that the unit carries
that write to the source's other instance are registered as unverified mappings
(`jack-axis`, `dgain-source`). A read or
write that fails at one of those addresses names the mapping, and the self-test says
it cannot settle them and what would. The link between a stereo channel's displayed
side and the unit's LCD selection, and the strip the SIM view's LCD selects with it, use the
URX44V numbering there, registered as `lcd-selection`, and so does the [CUE] flag of each strip, registered as `cue-flags`, and the row each
RECALL SAFE selection is written to, registered as `recall-safe-rows`.
Offline planning, the plan JSON and image export are unaffected; this concerns only
live sync on the URX44.

**Verified environment.** Live control was confirmed against the following
combination. Future firmware or Device Center updates may change the control
protocol, so newer versions are not guaranteed to behave identically.

| Component | Verified version |
| --- | --- |
| Device | URX44V, URX22 |
| Firmware | V1.5.0.1 |
| Device Center | 2.3.0 (2.3.0.1) |

## The unit lets +48V and HI-Z be on together; the app does not

The user guide ("INPUT screen", the [+48V] button) says phantom power and HI-Z
cannot be turned on at the same time. The URX44V and URX22 (System 1.3.1.0) panels,
and the URX44V's again on System 1.5.0.1, do let both be on for one jack: pressing
[HI-Z] with [+48V] on, or [+48V] with [HI-Z] on, leaves both on, and neither switches
the other off.

Both switches belong to a MIC/LINE jack, and a channel shows those of the jack it
reads, so the app names a jack by the channels reading it. The app never turns one
on while the other is on:

- **Inspector and CONSOLE.** While one of +48V / HI-Z is on for a jack, the
  other's ON cannot be pressed — the Inspector toggle and the CONSOLE chip are
  read-only and their tooltip says which one to turn off first. Turning the lit
  one off is always available.
- **MIDI.** A write that would turn the other one on is refused and the status
  line says why; nothing is edited. A write turning either one off goes through.
- **Undo / redo.** A step whose result would leave both on for a jack is held
  back rather than taken: the status line names the channels reading it and says the step is
  not lost, and the same press works once one of the two is off. A step that
  leaves a jack exactly as the unit reported it is not held back, and neither
  is one that moves anything else.
- **Opening a plan** (a file, a `?plan=` link or a drop). A document holding both
  on for one jack opens with +48V off and HI-Z kept, and the status line
  reports it with the other values the load normalized.
- **A device read** (Fetch, starting Live sync, the device follow, a `.urxf`
  import). A unit holding both on is taken as it is and the status line names the
  channels; the app writes nothing to the unit for it, and either one can then be
  turned off.
- **An ON pressed while a device read is in flight.** Until the read lands, the
  app does not know what the unit holds, so it takes the press. Where the read
  finds the other one on for that jack, the press is refused as it would have
  been had the app known: the switch goes back off, the status line says so and
  names the channels reading it, and nothing is sent for it. The unit's own switch is left as
  it is. A Hi-Z press that lowered A.Gain to +40 is refused whole — A.Gain goes
  back to what the unit holds, and the +40 is never sent — and no undo step is
  left that would put the press back. An edit made in the same window that has
  nothing to do with the two lands as usual, and turning either one off is never
  refused. A press the app had already sent before the unit announced turning the
  other one on is on the unit, which then holds both, and is taken as it is.
- **During Live sync, a switch turned on at the unit's panel.** From the moment
  the unit announces it, the app sends no ON of the other one for that jack —
  including one already pressed and waiting to be sent, and the +40 A.Gain a
  Hi-Z press lowered with it. The app asks the unit for the other switch just
  before it sends an ON, so this holds before the announcement has reached the
  app. No write it decides on after the announcement
  turns the unit's switch back off before a read has brought it in. The read the
  announcement starts refuses
  a press made meanwhile as above, whether it was made before that read began or
  while it ran.
- **Writing to the device.** A plan holding both on for a jack is not sent:
  the write stops before the link is opened and the status line names the
  channels reading it, so nothing reaches the unit. Turning either one off makes the write go
  through. A plan holds both on only where the unit it was read from held both
  on, and a read or a `.urxf` import is the only way that state reaches a plan;
  it stays on screen until you turn one off. Once a plan is on the unit,
  re-sending it (Live sync's own repair after a change that makes the unit reset
  other settings) does not turn one back on while the unit holds the other on
  either, nor turn off a switch turned on at the unit's panel that the app has
  not read yet.

**A.Gain follows HI-Z.** While HI-Z is on, the unit's A.Gain runs -8 … +40 dB, and
the unit does not apply a value written above +40. The Inspector slider, the
CONSOLE knob and a MIDI control's full throw take the same range while HI-Z is on.
Turning HI-Z on in the app with A.Gain above +40 lowers it to +40 in the same edit
(one undo step restores both), and a plan holding HI-Z on with A.Gain above +40
opens with A.Gain at +40, reported like the +48V repair — as a plan holding any gain
outside its jack's or source's own range opens with it at the nearer end (A.Gain -8 … +70,
D.Gain -24 … +24): the unit does not apply an A.Gain below -8 and refuses a value
past its descriptor. HI-Z is written ahead of
A.Gain, and whichever of +48V / HI-Z the plan holds off is written ahead of the
other, so a write never has both on in between.

## Only the selected stereo channel's side comes from the unit

The unit keeps the side each stereo channel shows (L or R), but it reports the side of
the channel its LCD has selected and of no other. So when Live sync starts, the app takes
that one channel's side from the unit, and every other stereo channel keeps the side the
app was showing, which can differ from what the unit shows for it. While live, selecting a
stereo channel on the unit, or switching its side there, shows that side in the app, and
switching a side in the app moves the unit's LCD selection to that channel and side.

## The AUTO (auto gain) trigger is not modeled

The device's input screens offer an **AUTO** button that runs a one-shot
automatic input-gain measurement. The planner does not model it: it is a live
action, not a stored setting, so there is nothing for a saved plan or a
snapshot diff to represent. Input gain itself — A.Gain per MIC/LINE jack, D.Gain per
digital source — is planned and synced as usual;
only the auto-measure trigger is out of scope.

## SD Rec Track Count cannot be set from software

The microSD recorder's per-track source assignment is a normal, writable setting
(each stereo track pair selects a source — a channel pair, STEREO or a MIX bus —
over the control link; see [device-model.md](device-model.md)).

The recorder's **Track Count** (2 … 16) is not written by the app, and the reason
is narrower than "the device refuses it". The device does accept the write and
act on it — what is missing is the range. The broker publishes **two tracks** as
the maximum and enforces it: four, eight and sixteen tracks are all rejected. That
leaves software two reachable values. One means two tracks. The other is outside
the device's own range and leaves the unit's Track Count screen with nothing
selected at all (verified on a real URX44V). A saved plan's Track Count is therefore not
written to the device — the only settings within reach are one that says "two
tracks" and one the device has no meaning for. With or without a session, the
Inspector says so under the Track Count row and names where it is set on the unit.

A Track Count changed **on the unit while live sync is connected** does reach the
app: the unit announces the change, and the app subscribes to Track Count even
though it never writes it. The plan's value and the record-track slots the graph
gates by it follow. Under Preferences → device scope *Scene only* it does not:
Track Count is one of the device-wide settings that scope leaves alone, in both
directions.

**Raising the sample rate can lower it, and lowering the rate again never raises
it back.** The unit's own ceiling is 16 tracks at 44.1 / 48 kHz, 8 at 88.2 / 96
kHz and **2 at 176.4 / 192 kHz** (user guide, RECORDER menu), and the recorder
drops to that ceiling when the count is above it:

- **to 88.2 / 96 kHz** — a count above 8 becomes 8
- **to 176.4 / 192 kHz** — a count above 2 becomes 2
- **back to a lower rate** — the count stays where the drop left it

A count already at or below the new rate's ceiling is left alone, so a unit
recording 8 tracks loses nothing going to 96 kHz and loses six going to 192 kHz.
**The app models the same one-way move** — the plan's count follows the rate down
and is not raised when the rate comes back up, the Inspector offers only what the
rate allows, the graph gates the track slots on it, and the paths that re-clock
the unit say what the change costs before it is made (architecture.md, "What the
app models"). What it cannot do is put the tracks back.
The app writes the sample rate, so all of this is reachable from the app — and by
the paragraph above, nothing the app can write will raise the count afterwards.
The way back is the unit's own microSD screen → RECORDER menu → [Track Count].
Raising the rate is worth a thought about the recorder first.

This applies to the URX44 / URX44V only (the URX22 has no microSD recording).

## The graph and the CONSOLE do not follow the unit's operation mode (Standard / Simple)

The URX runs in one of two operation modes, chosen during its initial setup or from
SETUP > [Operation Mode]: **Standard** or **Simple**. Simple Mode visibly reduces
what the unit offers — the channel and bus display is cut down and no longer scrolls.

The unit does publish the mode, and announces each change with a notify: the value moves
when Simple Mode is entered and its preset applied, and switching back to Standard moves it
back, with no other parameter changing. Confirmed on a URX22 and a URX44V (System 1.3.1.0),
and on the URX44V again on System 1.5.0.1, for Simple Mode entered through
SETUP > [Operation Mode] with one preset; the Setup Assistant and Scene routes into
Simple Mode and the other presets are not covered. In
experimental mode the app reads it while Live sync is up and follows its notify, to show
it on the SIM view's LCD (architecture.md, "SIM view (the unit's LCD)"). Nothing else reads it: the graph,
the CONSOLE and the Inspector present the same controls either way, including for things
Simple Mode has taken away on the unit itself.

The current scene — or **preset** — is readable too (a Recall and a Store move it), but it
is not the mode: it keeps the Simple preset's value after the unit is switched back to
Standard. What Simple Mode does to a write the app sends for a control it has removed is
not known.

## RECALL SAFE's [Safe], Incoming Sends and Others cannot be set from the app

System firmware V1.5 adds **[Recall Safe]** to the unit's SCENE menu: what a scene recall leaves
as it stands, row by row of its Input and Output tabs, and on its Others tab. On an experimental
launch the SIM view's LCD shows it, and during Live sync it shows the unit's own and follows a
change made on the unit's panel (architecture.md, "SIM view (the unit's LCD)"). The control
connection reaches only part of it:

- **A row's parameter selections** (Name, Source, CH ON and the rest) can be set: one made on the
  LCD during Live sync is written to the unit, and the unit's screen shows it.
- **A row's [Safe]** cannot: the control connection refuses the write. During Live sync it is
  read-only on the LCD, and is set on the unit.
- **Incoming Sends** and the **Others** tab: no address of the control connection has been found
  for them, so the app neither reads nor writes them. The LCD keeps values of its own for them, which reach
  nothing.
- With Live sync off the whole screen is the LCD's own, and reaches nothing. A session's start
  replaces its rows with the unit's.
- **A linked pair's other row where operations overlap.** The unit copies rows within a linked pair without
  announcing it, and the app follows each copy as the operation behind it arrives. Where two operations overlap, the
  app can show the pair's other row differently from the unit until the unit next announces that row, and a selection
  made on that row on the LCD writes the row as the app shows it:
  - a row pressed on the unit, or chosen on the LCD, between a scene recall and the app's read of the pairs' links that
    the recall starts is taken under the link from before the recall;
  - after two scene recalls made within about a third of a second of each other, the first recall's read can find the
    second recall's links, and a row pressed between them is taken under those;
  - a link made on the unit while a selection chosen on the LCD for the pair's first row is on its way to the unit puts
    that selection on the second row, also when the unit then refuses it.
- RECALL SAFE is not part of a plan. The unit keeps it for itself as a whole, outside every scene.

> Confirmed on a URX44V and a URX22 (System 1.5.0.1): which row each selection belongs to, a
> selection written from the LCD during Live sync, which the unit shows, and a [Safe] pressed on the
> unit, which the LCD follows. Confirmed on the URX44V alone: that a recall honours a selection
> written over the control connection on a row whose [Safe] is on (for the CH ON column; the other
> columns were not tried), the refused [Safe], and that none of the listed addresses of the control connection moves with
> Incoming Sends or the Others tab, and that the numbers outside the list answer no value at their
> first instance.
> Not confirmed on the URX44, which is assumed to behave as the URX44V.

## Linking a MONO IN pair copies part of CH1's Sweet Spot Data into CH2

Switching a MONO IN pair's Signal Type from MONO x2 to STEREO makes the unit copy part of CH1's SSMCS
Sweet Spot Data — the settings its **[Morphing]** knob moves between — into the same part of CH2's, a
different part for CH1/2 than for CH3/4. On a URX44V, linking CH3/4 therefore changes CH2, a channel outside the
pair, while CH2's **Sweet Spot Data** still names the preset it held. It happens whether the link is
made from the app or on the unit's CHANNEL SETTING screen; switching back to MONO x2 copies nothing.

The app does not model those stored settings, so neither the plan nor Compare with device shows the
change. Writing CH2's **Sweet Spot Data** again puts them back to the preset's. What the copied
setting does to CH2's sound when it runs SSMCS has not been measured. The device self-test links both
pairs and left CH2's settings as they were.

> Confirmed on a URX44V and a URX22 (System 1.5.0.1). On the URX22, whose only MONO IN pair is
> CH1/2, the copy stays inside the pair. Not confirmed on the URX44.

## The STREAMING pre-DELAY meter is not readable

The block diagram shows two meters on the STREAMING channel — one before the
DELAY and one after it. Only the **post-DELAY** meter is exposed by the device
broker; the **pre-DELAY** meter has no address at all (verified on a real
URX44V).
The CONSOLE STREAMING strip therefore shows the post-DELAY (output) meter only,
with no meter-point selector. The pre/post readings do differ in
timing once a delay is set, but the device offers no pre-DELAY reading to show —
the source bus's own meter (STEREO / MIX, whichever feeds STREAMING) is the
closest equivalent for the pre-DELAY level.

## The sample rate only sticks when the device's Follow USB is off

The planner's **Rate** setting is written to the device and re-clocks
it. That write only sticks while the device's own **Follow USB** setting is
**off**. Follow USB decides which side is the clock master, and both directions
are confirmed on a URX44V:

| Follow USB | Clock master | What a rate write does |
| --- | --- | --- |
| **off** | the device | the rate sticks. A URX22 brings the computer's rate along; a URX44V leaves the computer's rate where it was |
| **on** | the computer | the device accepts the rate, re-clocks, and is pulled back |

With Follow USB on, the device's front panel locks its rate buttons but a software
write is **not** refused: the device takes the new rate, re-clocks (the LCD shows
its switching dialog), and shortly afterwards the device goes back to the rate it
was running before the write. The audible result is a brief interruption for a change
that does not last.

Turning Follow USB on does not re-clock the device by itself. A URX44V whose computer
runs another rate keeps its own rate, and a rate written to it then goes back to that
rate, not to the computer's. A URX22's computer follows the device, so the two rates
do not differ there. Both confirmed on System 1.5.0.1; not confirmed on the URX44.

The LCD's switching dialog belongs to that pulled-back re-clock specifically. A
rate write with Follow USB **off** re-clocks the device without any dialog, though
it does interrupt audio just the same — the dialog and the interruption are
separate things.

Follow USB can be both read and written; its factory default is on. The device ignores a write of the rate it is
already running.

## The HDMI sample-rate ceiling depends on the audio mode

The HDMI input's sample-rate ceiling depends on the mode set on the device's
**HDMI menu** (SETUP > Peripheral > HDMI): **2ch mode** is capped at 48 kHz,
while **Multi Channels mode** goes up to 192 kHz with the multichannel audio
down-mixed 8→2 into the stereo pair.

This mode does not follow the incoming signal; it is a device setting configured
and held on the unit. It is deliberately **not** part of the routing plan, so the
plan models neither the mode nor the mode-dependent rate ceiling, and neither is
reflected in the sample-rate warnings. The 8→2 down-mix, and whether a high-rate signal actually
arrives in Multi Channels mode, still follow the incoming HDMI signal and are not
determined by a saved plan either. The HDMI input stays a selectable channel source and the
8→2 down-mix appears in the routing (see [device-model.md](device-model.md)).


## The unit's clock cannot be set from a computer

The URX44V and the URX44 have a real-time clock, and it is what date-stamps microSD
recordings. It can only be set on the unit itself (SETUP > Date/Time > the Date/Time popup).

The unit does **not** take the time from a computer connected over USB, and there
is no way to write it from the desktop app either — the clock is not exposed as a
settable value, and writing to the fields that report it changes nothing. So a URX
whose clock has drifted has to be corrected on its own screen, and a unit whose
internal battery has run down (the display warns "Low Battery" or "No Battery")
keeps stamping recordings incorrectly until the battery is replaced.

The date and time *formats* and the time zone are ordinary settings; the clock
itself is not one of them.

## The Time Zone list may name a city wrongly

The Time Zone setting of the URX44V and the URX44 is an index into a fixed list of city
names held in the unit. URX Router reproduces that list so the setting can be shown by name, but the
reproduction was checked against hardware only at a few points, and an entry
elsewhere in the list may name the wrong city.

The consequence is visible and recoverable: after applying, the unit's own
Date/Time screen shows the city it actually selected. If it differs from what was
picked, pick again — nothing else depends on the value.

## The URX does not save device-wide settings in a scene

This is a behavior of the URX itself, not of URX Router — noted here because it
shapes what a URX Router plan can carry that a device scene cannot.

A **scene** on the unit stores the **mixing** setup — input channel processing
(HA, HPF, EQ, gate, comp), sends, fader levels and pan, MIX / FX bus settings,
insert FX, mute / on and channel names — and a recall restores it exactly. Since System
firmware V1.5 a scene also stores the **Output Patch** (the analog outputs and the **USB
output** sources) and the **STREAMING** channel's source, delay switch and time, and colour.

In **Standard Mode**, the URX keeps the following as **device-wide settings, outside any
scene**, so storing and recalling a scene on the unit leaves them as they are:

- **MONITOR 1 / 2** source, level and mono
- **PHONES** level
- **microSD recording** source and Track Count
- The **STREAMING** delay's frame rate
- The **oscillator**
- **Sample rate**, and system settings (brightness, USER DEFINED KNOBS, date / time)

The **Monitor source** staying put after a recall is the most visible example.
Yamaha's user guide states the exclusions at a screen-category level: the SETUP settings other
than the Output Patch menu, and the MONITOR and microSD settings, are not saved to a scene. The
same passage adds that **in Simple Mode** the Monitor settings are saved to a scene as
necessary. URX Router's scene-scoped save and load use the Standard Mode boundary above.

A scene stored before the unit was updated to V1.5 holds neither the Output Patch nor the
STREAMING settings: it was stored when a scene did not keep them.

URX Router follows the V1.5 boundary whatever firmware the connected unit runs. On a unit
still on a firmware before V1.5, the *Scene only* device scope therefore writes and reads the
Output Patch and the STREAMING settings, although that firmware keeps them outside its scenes.
The app asks before it touches a unit whose System firmware is not the verified version above,
unless the *Untested firmware* warning is turned off in Preferences.

Live sync also reads the unit's CUE Mode when it starts. A unit before V1.5 has no such
setting, and a session whose starting read cannot be completed does not start.

A scene-scoped plan file saved by URX Router 1.18.6 or earlier was cut along the boundary of
the firmware before V1.5, and still opens along it: the output patches and the STREAMING
settings of the plan on screen are kept, as they were when the file was saved. A plan file
saved by a later version, scene-scoped or not, is one URX Router 1.18.6 and earlier refuse to
open.

> Confirmed in Standard Mode on a URX22 and a URX44V (System 1.5.0.1).

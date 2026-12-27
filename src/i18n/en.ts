// English is the base language and the source of truth for the message shape.
// Every other catalog (see ja.ts) must satisfy the derived Messages type, so
// adding a key here makes TypeScript require a translation everywhere.

// Every leaf below is marked with the kind of string it is, and `Messages` is derived
// from those marks. This is what makes the choice explicit at the moment a key is added:
// an unmarked string widens to `string` and trips the assertion at the foot of the file.
//
//   dev()   a control reproduced from one of the unit's own screens. The unit shows English
//           on those screens whichever of its three display languages is selected, so every
//           catalogue repeats the same characters — the literal type below is what forces that.
//   fixed() identical in every language for a reason that is not the device. Most are on the
//           CONSOLE strip: the group separators, which are set in vertical writing mode where
//           a full-width glyph widens the column and so moves the rack's geometry, and the two
//           readout captions beside them, which follow the separators so that the strip does not
//           carry one translated word among English ones. The guitar amp's Modulation is the
//           same reason away from the strip: it names a group rather than reproducing a screen,
//           and it sits in a row of controls the unit itself names in English. The MIDI take-in
//           modes and button types are the words a controller's own setup uses, and the audio send
//           is written Send; Pre-fader send, Bus, Ducker, Display and the GEQ link's Off sit among the
//           unit's English labels and stay in that language with them.
//   tr()    this app's own copy. Each language supplies its own wording.
//
// Which of the three a new key takes is a judgement the author has to make and a reviewer has
// to check: nothing here can tell that a device row was marked tr() by mistake.

declare const TRANSLATABLE: unique symbol;
export type Translatable = string & { readonly [TRANSLATABLE]: true };

const dev = <T extends string>(s: T): T => s;
const fixed = <T extends string>(s: T): T => s;
const tr = (s: string): Translatable => s as Translatable;

export const en = {
  // The macOS application menu (desktop only). Only the two items this app owns are
  // here; everything else in that bar is AppKit's and stays in its own wording.
  appMenu: {
    undo: tr("Undo"),
    redo: tr("Redo"),
  },
  toolbar: {
    model: tr("Model"),
    rate: tr("Rate"),
    new: tr("New"),
    file: tr("File"),
    open: tr("Open"),
    openSettings: tr("Import settings file (experimental)"),
    save: tr("Save"),
    exportPng: tr("Export PNG"),
    exportPdf: tr("Export PDF"),
    viewGraph: tr("Graph"),
    viewConsole: tr("Console"),
    viewGraphHint: tr("Node-graph routing view"),
    viewConsoleHint: tr("Mixer-style level overview"),
    // The tab's name is the simulator's, in every language.
    viewSim: fixed("SIM"),
    viewSimHint: tr("The unit's LCD screen, showing and editing the same plan"),
    simScale: (percent: number): string => `SIM Scale ${percent}%`,
    view: tr("View"),
    viewHint: tr("Layout and display options"),
    arrange: tr("Arrange"),
    hideUnused: tr("Hide unused"),
    showOffSends: tr("Show off sends"),
    hideOffSends: tr("Hide off sends"),
    hideOffSendsHint: tr("Hide the sends parked at -∞ or switched off, so only live routing shows"),
    labelsModel: tr("Default labels"),
    labelsDevice: tr("Device names"),
    labelsHint: tr("Canvas labels: the planner's channel names (CH 1) or the names set on the device (ch 1)"),
    device: tr("Device"),
    fetchDevice: tr("Fetch from device"),
    fetchCancel: tr("Cancel fetch"),
    writeDevice: tr("Write to device"),
    writeCancel: tr("Cancel write"),
    compare: tr("Compare with device (experimental)"),
    compareCancel: tr("Cancel compare"),
    selfTest: tr("Self-test (experimental)"),
    selfTestCancel: tr("Cancel self-test"),
    selfTestRestore: tr("Restore after self-test"),
    liveSync: tr("Live sync"),
    liveSyncHint: tr("Mirror every edit to the connected device in real time"),
    liveTag: tr("LIVE"),
    desktopApp: tr("Desktop app"),
    desktopAppHint: tr("Get the desktop app — save/load plans, export images, and control the device live"),
    // Demo-only sharing: the demo has no file IO, so the plan travels as a
    // ?plan= URL or as a JSON download the desktop app opens.
    shareUrl: tr("Share URL"),
    shareUrlHint: tr("Copy a shareable link to this plan (also placed in the address bar)"),
    downloadJson: tr("Download JSON"),
    downloadJsonHint: tr("Download this plan as JSON — the desktop app opens it"),
    followUsb: dev("FOLLOW USB"),
    followUsbOnHint: tr(
      "The device is taking its clock from the USB host, so the rate above cannot be changed on the device. Click to turn Follow USB off.",
    ),
    followUsbOffHint: tr(
      "The device is holding its own clock, so the rate above is the one it runs at. Click to hand the clock back to the USB host.",
    ),
    followUsbUnknownHint: tr(
      "Whether the device is taking its clock from the USB host has not been read yet, so the rate above may not be the one it runs at. Click to read it from the device.",
    ),
  },
  console: {
    mute: tr("MUTE"),
    // Accessible name suffix for the scribble power LED (the node master on/off):
    // "<strip> on/off". Announced with aria-pressed; not shown on screen.
    power: tr("on/off"),
    // Accessible name of a stereo channel's name area, which switches the side the strip
    // shows: "CH 5/6, showing CH 6 (R)".
    sideShowing: (pair: string, shown: string) => `${pair}, showing ${shown}`,
    // The gain knob's tooltip when another channel reads the same jack or source.
    gainShared: (others: string) => `Shared with ${others}`,
    // The A.Gain label while the jack's Clip Safe is holding the gain down.
    clipSafeLabel: fixed("SAFE"),
    eq: dev("EQ"),
    // The same chip on an output bus that runs Flex12GEQ.
    geq: dev("GEQ"),
    // The FX strip's processing chip. Named for what happens there rather than for the
    // strip — the scribble above it already reads FX 1 / FX 2 — and the unit's own
    // parameter is EFFECT TYPE.
    effect: dev("EFFECT"),
    // The tooltip on that chip, which is drawn lit and cannot be pressed: why nothing
    // switches there, and where the FX channel's own on/off is.
    effectHint: tr(
      "The unit has no on/off for this effect — it is always in. The FX channel itself switches with the strip's power button.",
    ),
    pre: dev("PRE"),
    // What a send into a MIX on BUS Type FIXED reads in place of a level: the unit's SEND TO
    // screen shows this word where the level would be, with nothing to turn.
    fixedLevel: dev("Fixed"),
    // Per-strip SENDS rack: header label, the SEND PAN popover header, and the
    // hover tooltip on the PRE button (mirrors cueFull's tooltip mechanism).
    sends: dev("SENDS"),
    sendPan: tr("SEND PAN"),
    preHint: fixed("Pre-fader send"),
    cue: tr("C.INT"),
    // Full name of the C.INT chip (kept distinct from the device's plain CUE).
    cueFull: dev("Cue Interrupt"),
    // A strip's own [CUE] chip, the unit's button of that name.
    cueChip: dev("CUE"),
    // The CUE chip's tooltip while Live sync is off, when a press on it does nothing.
    cueOffline: tr("CUE switches the unit's CUE while Live sync is on."),
    // The C.INT chip's tooltip while it is painted in the CUE colour.
    cueTaking: tr("Cue Interrupt — this monitor plays the CUE bus in place of its source while something is cued"),
    mono: dev("MONO"),
    // Strip group separators (this one and the group* keys below). They are set in
    // vertical writing mode, where a full-width glyph changes the column's width, so
    // a translated label moves the rack's layout; kept in English in every language.
    master: fixed("MASTER"),
    meterPoint: tr("METER POINT"),
    meterPointHint: tr("Only taps the device meters are listed."),
    // Readout captions: the set fader level vs the live signal meter. Both are `fixed` for
    // the surface's sake rather than the device's — every label on a strip is English here,
    // the separators above because a full-width glyph moves the rack's geometry, and the
    // rest so that one katakana word does not stand alone among them. The tuning screens'
    // heading is the same item and IS translated (「メーター」, after the user guide): it sits
    // in a modal that is Japanese throughout, where the reverse argument applies.
    readFader: fixed("FADER"),
    readMeter: fixed("METER"),
    groupInputs: fixed("INPUTS"),
    groupBus: fixed("BUS / FX"),
    groupMon: fixed("MONITOR"),
    // The INS FX chip's own popover: the type list, then the bypass switch and the
    // launcher under it. The heading and the switch are the device's words, taken from
    // the Inspector row that names the same two things.
    insFxType: dev("EFFECT TYPE"),
    // The name of the `▸` / `+` beside the INS FX chip, which opens that popover. It differs from
    // the chip's own `INS FX`, so the two buttons are told apart by name.
    insFxOpen: tr("Insert FX"),
    // Why an entry cannot be picked, said in the width of a list row. The sentences beside
    // them (`insFxRateLockedAt` / `insFxLinkLocked` / `insFxSlotLocked`) are the same three
    // facts at the width of a panel; these are what fits beside a name, and the row's title
    // carries the sentence for anyone who hovers it. Only the rate one is also said in the
    // Inspector, on the bypass switch it forces off — the other two have no Inspector
    // surface, since a locked option there is disabled without a reason beside it.
    insFxInUse: tr("in use"),
    insFxMax: (maxRate: string): string => `max ${maxRate}`,
    insFxMonoOnly: tr("mono only"),
    // What the popover's first entry does, beside a name that reads like a value.
    // Without it "No Effect" is one more type to pick rather than the way out.
    insFxRemove: tr("release"),
    // Why the switch and the launcher under the list are inert while the strip holds
    // nothing. Both are about an effect, and the list above them is where one comes
    // from — said once, on whichever of the two is hovered.
    insFxPickFirst: tr("Choose an effect above first."),
  },
  // SETUP > GENERAL on the unit. Section and control names stay in English in the
  // Japanese user guide too, so they are not translated in either language — only
  // the explanatory notes are. Keeping the unit's own wording is what lets an
  // operator map a row here onto the menu on the hardware.
  deviceSetup: {
    menuItem: tr("Device setup"),
    title: tr("Device setup"),
    close: tr("Close"),
    apply: tr("Apply to device"),
    pending: (n: number): string => `${n} unapplied change${n === 1 ? "" : "s"}`,
    standingNote: tr("Changes are not written until you apply them, and are not part of the plan file."),
    onlyOn: (models: string): string => `${models} only`,
    languageSection: dev("Language"),
    displayLanguage: tr("Display language"),
    languageNote: tr(
      "The value sticks, but the unit's own screen may not repaint in the new language until you switch Language on the unit once.",
    ),
    brightnessSection: dev("Brightness"),
    screen: dev("Screen"),
    powerSection: dev("Power Management"),
    autoPowerOff: dev("Auto Power Off"),
    enable: dev("Enable"),
    time: dev("Time"),
    minutes: (n: number): string => `${n} min`,
    dateTimeSection: dev("Date/Time"),
    timeZone: dev("Time Zone"),
    displayFormat: dev("Display Format"),
    date: dev("Date"),
    clockNote: tr(
      "The unit's clock stamps microSD recordings. It can only be set on the unit itself — it does not follow the clock of a computer connected over USB.",
    ),
    timeZoneNote: tr(
      "The city list is reproduced from partial observation of the unit, so an entry may name the wrong city. Check the unit after applying.",
    ),
    noDateTime: tr("The URX22 has no Date/Time menu — it has no microSD recorder for the clock to stamp."),
    peripheralSection: dev("Peripheral"),
    usbMain: dev("USB Main"),
    usbSuppression: dev("Generic Driver Audio Channel Suppression"),
    usbNote: tr(
      "Limits the channels offered to a host on a generic driver, such as an iPad or iPhone. 2 Channels restricts it to 2 in / 2 out.",
    ),
    hdmi: dev("HDMI"),
    hdcp: dev("HDCP"),
    hdmiChannels: dev("Input Audio Channels"),
    hdmiNote: tr(
      "2 Channels is always two channels (48 kHz max). Multi Channels supports up to 192 kHz / 8 channels, down-mixed to stereo inside the mixer.",
    ),
    hdmiOnly: tr("HDMI is fitted to the URX44V only."),
    knobsSection: dev("User Defined Knobs"),
    bank: (n: number): string => `BANK ${n}`,
    function: dev("Function"),
    param1: dev("Parameter 1"),
    param2: dev("Parameter 2"),
    knobsNote: tr("Banks match the unit's own bank switching."),
    unset: tr("—"),
    unknownValue: (v: number | string): string => `unknown (${v})`,
  },
  midi: {
    menuItem: tr("MIDI control"),
    title: tr("MIDI CONTROL"),
    // Section headings in the MIDI window, which has room for them.
    ports: tr("Ports"),
    input: tr("Input"),
    output: tr("Output"),
    portNone: tr("None"),
    learn: tr("Learn"),
    // The assignment table's column heads.
    colControl: tr("Control"),
    colAddr: tr("Address"),
    colOption: tr("Behavior"),
    hintIdle: tr(
      "Turn on Learn, click a control on the console or a tuning screen, then move a control on your MIDI device.",
    ),
    hintLearn: tr("Click a control on the console or a tuning screen to arm it for binding."),
    hintArmed: (control: string): string => `Move a MIDI control to bind ${control}…`,
    // Said on the main window's status line when learn is turned off from the MIDI window.
    learnOff: tr("Learn is off: the console and the tuning screens edit again."),
    mappings: tr("Assignments"),
    noMappings: tr("No assignments yet."),
    remove: tr("Remove assignment"),
    // Shown on a row that shares its MIDI control with an earlier assignment
    // (a gang): they move together, and feedback follows the first-assigned.
    linked: tr("Linked"),
    // In the behaviour column of an assignment whose control is gone because its channel reads
    // no source: the input stage it drove belongs to no jack or source until one is chosen.
    inactiveNoSource: (channel: string): string => `Inactive — ${channel} has no source`,
    // …or whose channel's jack or source carries no such switch (a source has no +48V or Hi-Z,
    // and only some jacks have Hi-Z).
    inactiveNoSwitch: (channel: string, control: string): string => `Inactive — ${channel}'s input has no ${control}`,
    linkedHint: tr(
      "Shares one MIDI control with the first assignment for this address; they move together, and MIDI feedback follows that first assignment.",
    ),
    mode: { absolute: fixed("Absolute"), pickup: fixed("Pickup") },
    // Named after the SENDER's button type (the controller-side setting the
    // user reads, e.g. Stream Deck): a momentary button (value on press, 0 on
    // release) wants edge handling, a toggle button (alternating 127/0) wants
    // value-follows-state. Stored values stay "edge" / "state" for persistence
    // compatibility.
    buttonMode: { edge: fixed("Momentary"), state: fixed("Toggle") },
    // Names the setting a select controls: its tooltip, half of its aria-label,
    // and the heading over that vocabulary in the legend under the table.
    modeTitle: tr("Take-in mode"),
    buttonModeTitle: tr("Button behavior"),
    // One-line behavior notes, printed in that legend for every vocabulary the
    // list uses (a native dropdown cannot annotate its own options).
    modeDesc: {
      absolute: tr(
        "Applies the received value as-is. Jumps when the physical control and the on-screen value disagree.",
      ),
      pickup: tr(
        "Ignored until the physical control reaches or crosses the on-screen value — no jumps, but inert until it catches up.",
      ),
    },
    buttonModeDesc: {
      edge: tr(
        "For push / momentary buttons: flips once on each press; the release (0) is ignored — and it still flips every press even if the button sends only an on-value and never a release.",
      ),
      state: tr(
        "For toggle buttons that alternate 127/0 per press (e.g. Stream Deck toggles): the value is the state — 64 and above = on, below = off. A momentary button gives hold-to-enable.",
      ),
    },
    bound: (control: string, addr: string): string => `Assigned ${addr} to ${control}`,
    // A learn refused because a gang holds one kind of control: a switch and a continuous
    // control behind one physical control leave the continuous one's Pickup unable to engage.
    learnKindMismatch: (control: string, addr: string): string =>
      `Not assigned: ${addr} already drives a different kind of control than ${control} — a switch and a continuous control cannot share one MIDI control`,
    // …and one refused because the armed control has stopped being in the current plan — on
    // any address, one nothing drives included — or because something the address already
    // drives is not in it, so the two kinds cannot be compared.
    learnUnresolved: (control: string, addr: string): string =>
      `Not assigned: ${control}, or something ${addr} already drives, is not in the current plan`,
    // Saved gangs that mixed the two kinds, put back to Absolute when they were read.
    mixedGangAbsolute: (addrs: string): string =>
      `Take-in mode set to Absolute on ${addrs}: switches and continuous controls share it, and Pickup does not engage behind a switch`,
    windowError: (message: string): string => `Could not open the MIDI control window: ${message}`,
    inputError: (message: string): string => `MIDI input error: ${message}`,
    outputError: (message: string): string => `MIDI output error: ${message}`,
    // Feedback gave up on a port that kept refusing messages (ui/midi.ts,
    // FEEDBACK_FAIL_PASSES). Said once — nothing repeats after it.
    outputStalled: tr(
      "MIDI feedback stopped — the output port kept refusing messages. Reconnect the controller and choose the port again.",
    ),
    // Control labels reuse the console strip wording (chips / knob captions).
    param: {
      level: dev("Level"),
      mute: dev("MUTE"),
      chOn: dev("ON"),
      pan: dev("PAN/BAL"),
      tap: dev("PRE"),
      gain: dev("GAIN"),
      phonesLevel: dev("PHONES"),
      oscOn: dev("ON"),
      delayOn: dev("DELAY"),
      delayTime: dev("Delay Time"),
      cueInterrupt: dev("C.INT"),
      cue: dev("CUE"),
      mono: dev("MONO"),
      gateOn: dev("GATE"),
      compOn: dev("COMP"),
      eqOn: dev("EQ"),
      phantom: dev("+48V"),
      phase: dev("Ф"),
      phaseL: dev("ФL"),
      phaseR: dev("ФR"),
      hpf: dev("HPF"),
      hiZ: dev("Hi-Z"),
      duckerOn: dev("DUCKER"),
      panLink: dev("Pan Link"),
      insertFxOn: dev("INS FX"),
      // The channel tuning screens' parameters. The scope beside them says which
      // processor they belong to, so these are the knob names alone.
      threshold: dev("Threshold"),
      range: dev("Range"),
      attack: dev("Attack"),
      hold: dev("Hold"),
      decay: dev("Decay"),
      ratio: dev("Ratio"),
      release: dev("Release"),
      autoMakeup: dev("Auto Makeup"),
      oneKnob: dev("1-knob"),
      oneKnobLevel: dev("1-knob Level"),
      freq: dev("Freq"),
      q: dev("Q"),
      bandOn: dev("Band ON"),
      ssmcsOn: dev("SSMCS"),
      compDrive: dev("Comp Drive"),
      morphing: dev("Morphing"),
      outGain: dev("Out Gain"),
      sideChain: dev("Side Chain"),
      geqOn: dev("GEQ"),
    },
    // A param whose console caption does not fit a processor scope. `gain` is the
    // only one: the console shouts GAIN because that is what its knob caption says,
    // while a tuning screen prints "Gain" beside "Threshold" and "Ratio". The
    // console's own wording is deliberate and stays as it is; this is the same
    // parameter read on a different surface.
    scopedParam: { gain: tr("Gain") } as Record<string, Translatable>,
    // The word a param's caption stands for, where the caption is a symbol a screen reader
    // would spell out by its character name. Read wherever the caption names a control.
    paramSpoken: {
      phase: tr("Phase"),
      phaseL: tr("Phase L"),
      phaseR: tr("Phase R"),
    } as Record<string, Translatable>,
    // The id's third component, printed between the node and the param. A send
    // target reads as a signal path ("→ MIX 1"); a processor or band is a stage of
    // this node, so it reads as one more step of its name.
    scope: {
      gate: tr("GATE"),
      comp: tr("COMP"),
      eq: tr("EQ 1-knob"),
      "eq.low": tr("EQ LOW"),
      "eq.lowMid": tr("EQ LOW-MID"),
      "eq.highMid": tr("EQ HIGH-MID"),
      "eq.high": tr("EQ HIGH"),
      ducker: tr("DUCKER"),
      ssmcs: tr("SSMCS"),
      "ssmcs.comp": tr("SSMCS COMP"),
      "ssmcs.sc": tr("SSMCS Side Chain"),
      "ssmcs.eq.low": tr("SSMCS EQ LOW"),
      "ssmcs.eq.mid": tr("SSMCS EQ MID"),
      "ssmcs.eq.high": tr("SSMCS EQ HIGH"),
      "geq.l": tr("GEQ L"),
      "geq.r": tr("GEQ R"),
    } as Record<string, Translatable>,
  },
  inspector: {
    title: tr("Inspector"),
    close: tr("Close"),
    hint: tr(
      "Drag nodes to place them, then drag from an output port (right) to an " +
        "input port (left) to connect. Connectable ports are highlighted in green " +
        "while connecting. A channel's direct outs and recordings start at the Rec " +
        "Point tap on its top edge instead. Click the pen on a node to add a note, " +
        "then click the note to edit it. From the keyboard, Tab reaches the board, the " +
        "arrow keys move between nodes and Enter selects one; its Routing section " +
        "then connects its ports and selects its wires.",
    ),
    type: tr("Type"),
    name: dev("Name"),
    color: dev("Color"),
    // The unit's [Color] picker prints these in English in every Language, in its palette
    // order (COLOR_PALETTE's index), and its Off.
    colorName: {
      blue: dev("Blue"),
      orange: dev("Orange"),
      yellow: dev("Yellow"),
      purple: dev("Purple"),
      cyan: dev("Cyan"),
      magenta: dev("Magenta"),
      red: dev("Red"),
      green: dev("Green"),
      ltGreen: dev("LtGreen"),
      white: dev("White"),
      off: dev("Off"),
    },
    recPoint: dev("Rec Point"),
    inputsFrom: (n: number): string => `Inputs (${n})`,
    outputsTo: (n: number): string => `Outputs (${n})`,
    routing: tr("Routing"),
    connectSource: tr("Connect a source"),
    connectOutput: tr("Connect the output to"),
    connectRecPoint: tr("Connect the Rec Point to"),
    connectChoose: tr("Choose…"),
    connection: tr("Connection"),
    from: tr("From"),
    to: tr("To"),
    parameters: tr("Parameters"),
    inputSection: tr("Input"),
    level: dev("Level"),
    pan: dev("Pan"),
    balance: dev("Balance"),
    prePost: tr("Pre/Post"),
    prePostLcdOnly: tr("Cannot be changed (the device does not accept it)"),
    // Under a send into FX, with or without a session: the write never sends its Pre/Post, since
    // the unit refuses it, so the row says so before anyone switches it.
    prePostUnsent: tr(
      "The unit takes no write to the Pre/Post of a send into FX, so the app never sends it: switch it on the unit.",
    ),
    eqRateLocked: tr("Stereo channel EQ is disabled at 176.4 / 192 kHz — forced off."),
    eqType: dev("EQ Type"),
    geqRateLocked: tr("Flex12GEQ runs at 48 kHz and below"),
    insFxRateLocked: tr("Insert FX is unavailable above 96 kHz — forced off."),
    // The effect the node HOLDS, named with its own ceiling: the ceilings differ per
    // effect (Pitch Fix stops at 48 kHz where the amps and companders reach 96), so the
    // sentence above can only be said of a value this app's own table does not carry.
    insFxRateLockedAt: (effect: string, maxRate: string): string =>
      `${effect} is unavailable above ${maxRate} — forced off.`,
    // What a STEREO-linked MONO IN pair may hold: the companders, which run in stereo
    // across the pair. The guitar amps and Pitch Fix are mono-channel effects and the
    // unit offers neither while the pair is linked.
    insFxLinkLocked: tr("Only the companders are available while Signal Type is STEREO."),
    insFxSlotLocked: tr("Every insert effect is in use — each occupies one device-wide slot."),
    // The FX2 bus itself, which the rate removes rather than merely disabling something on
    // it: its own strip and every send aimed at it. The graph dims the node; this is what
    // the CONSOLE says in its place.
    fx2RateLocked: tr("The FX2 bus is unavailable above 96 kHz."),
    // Why +48V / HI-Z cannot be turned on: the other one is on for the same channel.
    phantomLockedByHiZ: tr("Turn Hi-Z off first — +48V and Hi-Z are never on together"),
    hiZLockedByPhantom: tr("Turn +48V off first — +48V and Hi-Z are never on together"),
    channelOn: tr("Channel"),
    sendOn: fixed("Send"),
    toSt: dev("TO ST"),
    hpf: dev("HPF"),
    hpfFreq: dev("HPF Freq"),
    // With or without a session: the write leaves a value outside the window out, and a session
    // offers only the stops inside it.
    hpfFreqUnsent: tr(
      "The unit takes no write outside 40 to 120 Hz, so the app never sends a value there; during Live sync this offers 40 to 118 Hz. The unit's own knob sets 20 to 600 Hz.",
    ),
    phantom: dev("+48V"),
    phase: dev("Ф"),
    // What the Ф row is announced as.
    phaseName: tr("Phase"),
    clipSafe: dev("Clip Safe"),
    clipSafeEngaged: tr("Clip Safe is holding the gain down"),
    hiZ: dev("Hi-Z"),
    insertFx: dev("INS FX"),
    // The selector's own row, inside a section already headed "INS FX". Naming the row
    // the same thing as the section over it says nothing twice; what the row picks is the
    // TYPE. The device's word, so it is not translated.
    insertFxType: dev("EFFECT TYPE"),
    insertFxOn: dev("Insert FX ON"),
    compEqType: dev("COMP/EQ Type"),
    eqOn: dev("EQ"),
    compOn: dev("COMP"),
    gateOn: dev("GATE"),
    eqOneKnobType: dev("1-knob Type"),
    bandOn: dev("Band"),
    filterType: dev("Type"),
    frequency: dev("Freq"),
    q: dev("Q"),
    eqGain: dev("Gain"),
    fineTag: tr("FINE"),
    fineHint: tr("Fine adjustment — hold Shift"),
    fineHintLatch: tr("Fine adjustment — press Shift to toggle"),
    eqBand: { low: dev("LOW"), lowMid: dev("LOW MID"), highMid: dev("HIGH MID"), high: dev("HIGH") },
    dyn: {
      threshold: dev("Threshold"),
      range: dev("Range"),
      attack: dev("Attack"),
      hold: dev("Hold"),
      decay: dev("Decay"),
      ratio: dev("Ratio"),
      gain: dev("Gain"),
      release: dev("Release"),
      knee: dev("Knee"),
    },
    autoMakeup: dev("Auto Makeup"),
    oneKnob: dev("1-knob"),
    oneKnobLevel: dev("1-knob Level"),
    ssmcs: {
      title: dev("SSMCS"),
      sweetSpotData: dev("Sweet Spot Data"),
      compDrive: dev("Comp Drive"),
      morphing: dev("Morphing"),
      outGain: dev("Out Gain"),
      sideChain: dev("Side Chain"),
      bands: { low: dev("LOW"), mid: dev("MID"), high: dev("HIGH") },
    },
    fxEffect: {
      title: dev("FX Effect"),
      effectType: dev("EFFECT TYPE"),
      effectOn: dev("Effect"),
      level: dev("Mix"),
      params: {
        reverbTime: dev("Rev.Time"),
        initialDelay: dev("Ini.Delay"),
        decay: dev("Decay"),
        roomSize: dev("Room Size"),
        diffusion: dev("Diffusion"),
        density: dev("Density"),
        hpf: dev("HPF"),
        lpf: dev("LPF"),
        hiRatio: dev("Hi.Ratio"),
        lowRatio: dev("Lo.Ratio"),
        lowFreq: dev("Lo.Freq."),
        feedback: dev("FB.Gain"),
        erRevDelay: dev("E/R Delay"),
        erRevBalance: dev("E/R Bal."),
        delayTime: dev("Delay"),
        sync: dev("Sync"),
        bpm: dev("BPM"),
        note: dev("Note"),
      },
    },
    insertFxEffect: {
      title: dev("Insert Effect"),
      bandLow: dev("Low"),
      bandMid: dev("Mid"),
      bandHigh: dev("High"),
      scale: dev("Scale"),
      // The twelve semitone buttons. Absolute, named from C — the unit stores them that
      // way whatever the Key is.
      scaleNotes: tr("Notes"),
      scaleChromatic: dev("Chromatic"),
      scaleMajor: dev("Major"),
      scaleCustom: dev("Custom"),
      scaleSingle: dev("Single"),
      scaleNaturalMinor: dev("Natural Minor"),
      scaleHarmonicMinor: dev("Harmonic Minor"),
      scaleMelodicMinor: dev("Melodic Minor"),
      scalePentatonic: dev("Pentatonic"),
      midiControlDeviceOnly: tr(
        "From Setting on, the notes the correction aims at arrive on the unit's own USB-MIDI port, and the note mask is the unit's until it is switched back off. Setting offers every scale but Chromatic; Real Time offers Custom and Single and keeps the mask empty.",
      ),
      params: {
        bypass: dev("Bypass"),
        threshold: dev("Threshold"),
        ratio: dev("Ratio"),
        attack: dev("Attack"),
        release: dev("Release"),
        outGain: dev("Out Gain"),
        width: dev("Width"),
        gain: dev("Gain"),
        volume: dev("Volume"),
        bass: dev("Bass"),
        middle: dev("Middle"),
        treble: dev("Treble"),
        presence: dev("Presence"),
        output: dev("Output"),
        spType: dev("SP Type"),
        micPosition: dev("Mic Position"),
        gate: dev("Gate"),
        gateLevel: dev("Gate Level"),
        blend: dev("Blend"),
        distortion: dev("Distortion"),
        mod: fixed("Modulation"),
        modSpeed: dev("Speed"),
        modDepth: dev("Depth"),
        type: dev("Type"),
        ampType: dev("Amp Type"),
        master: dev("Master"),
        coarse: dev("Coarse"),
        fine: dev("Fine"),
        formant: dev("Formant"),
        correction: dev("Correction"),
        mix: dev("Mix"),
        key: dev("Key"),
        speed: dev("Speed"),
        tolerance: dev("Tolerance"),
        limitLow: dev("Limit Low"),
        limitHigh: dev("Limit High"),
        midiControl: dev("MIDI Control"),
        oneKnobOn: dev("1-knob"),
        oneKnobLevel: dev("1-knob Level"),
        xoverLowMid: dev("L-M Xover"),
        xoverMidHigh: dev("M-H Xover"),
      },
    },
    duckerOn: dev("Ducker"),
    gainAnalog: dev("A.Gain"),
    gainDigital: dev("D.Gain"),
    oscOn: dev("Oscillator"),
    oscLevel: dev("Level"),
    oscMode: dev("Mode"),
    oscWidth: dev("Width"),
    oscInterval: dev("Interval"),
    oscAssignL: dev("Assign L"),
    oscAssignR: dev("Assign R"),
    delayTitle: dev("DELAY"),
    delayOn: dev("DELAY"),
    delayFrameRate: dev("Frame rate"),
    delayTime: dev("Delay Time"),
    monitorOn: dev("Monitor"),
    cueInterrupt: dev("CUE Interrupt"),
    // A node's own [CUE], the unit's button of that name.
    cue: dev("CUE"),
    // The CUE row's tooltip while Live sync is off, when its buttons do nothing.
    cueOffline: tr("CUE switches the unit's CUE while Live sync is on."),
    // The MONITOR screen's [CUE Mode] and its two choices, the unit's own words.
    cueMode: dev("CUE Mode"),
    cueModeMix: dev("Mix CUE"),
    cueModeLast: dev("Last CUE"),
    // The CUE Mode row's tooltip while Live sync is off, when its buttons do nothing.
    cueModeOffline: tr("CUE Mode shows and switches the unit's CUE Mode while Live sync is on."),
    mono: dev("MONO"),
    phonesLevel: dev("PHONES"),
    on: dev("ON"),
    off: dev("OFF"),
    notReadFromDevice: tr("Not read from the device — showing the plan default."),
    // The switch at the top of a stereo channel's INPUT section: which side's input stage
    // and polarity the panel shows and edits.
    sideGroup: tr("Displayed side"),
    sideL: (ch: string) => `${ch} (L)`,
    sideR: (ch: string) => `${ch} (R)`,
    // Under a channel's panel, when another channel reads the same jack or source: those
    // channels, and the jack or source they share.
    shareJack: (others: string, jack: string) => `Shared with ${others}: every channel on ${jack} uses these values.`,
    shareSource: (others: string, source: string) =>
      `Shared with ${others}: every channel on ${source} uses this value.`,
    selectionOnly: tr("Selection only — no send parameters."),
    directOutTap: tr(
      "Direct out — tapped at the channel Rec Point, before the fader and Ducker. Route via a STEREO or MIX bus to include them.",
    ),
    sdRecTap: tr(
      "Records this channel at its Rec Point (pre-fader by default). Change the channel's Rec Point to pick the recorded stage.",
    ),
    duckerKeyTap: tr(
      "Ducker key — tapped at the source channel's Rec Point, before its fader and Ducker, so that channel's fader / mute do not change the trigger. Key from a STEREO or MIX bus to trigger post-fader.",
    ),
    patchNoMono: tr("Only MONITOR 1 / 2 carry MONO. Patch this output from a MONITOR bus to switch it to mono."),
    patchViaMonitor: tr(
      "This output follows the MONITOR bus's MONO switch — set it on the MONITOR node. CUE Interrupt is on the same path, so while it is on, engaging CUE replaces what this output carries.",
    ),
    monoPhonesShared: tr(
      "MONO is on. This MONITOR's PHONES is tapped after it, so those headphones carry the same mono sum — use the other MONITOR to keep one path stereo.",
    ),
    monoUnavailable: tr("Unavailable — via MONITOR"),
    monoVia: (state: string, monitor: string): string => `${state}, from ${monitor}`,
    fixedConnection: tr("Fixed connection — always enabled, cannot be removed."),
    duckerPreSend: tr(
      "This channel's Ducker is on, but this PRE (pre-fader) send taps ahead of it, so the send is not ducked. Switch to POST to include the duck.",
    ),
    busType: dev("BUS Type"),
    panLink: dev("Pan Link"),
    // The MIX strip's Pan Link switch under BUS Type FIXED, which the unit offers under VARI only.
    panLinkVariOnly: tr("Pan Link is offered under BUS Type VARI only, as on the unit."),
    busFixedSend: tr(
      "Only the send ON applies (BUS Type: FIXED): the send is taken after the source's fader at a fixed level and follows the source's own PAN / BAL.",
    ),
    panLinked: tr("Pan is the source's own PAN / BAL (Pan Link): turning it here moves the source."),
    sdRecTrackCount: dev("Track Count"),
    // With or without a session: the write never sends Track Count, so the row says so from the start.
    sdRecTrackCountUnsent: tr(
      "Track Count cannot be set over the unit's control connection, so the app never sends it: set it on the unit's microSD screen, RECORDER menu, [Track Count].",
    ),
    sdRecTrackCountRate: (ceiling: number): string =>
      `This sample rate allows ${ceiling} tracks. Lowering the rate again does not raise the recorder back — the way back is the unit's own microSD screen, RECORDER menu, [Track Count].`,
    signalType: dev("Signal Type"),
    panBal: dev("PAN / BAL"),
    deleteConnection: tr("Delete this connection"),
    hideNode: tr("Hide this node"),
    notesPlaceholder: tr("Add a note inside this node… (shown on the canvas and in exports)"),
    recentPlans: tr("Recent plans"),
    none: tr("-"),
    connKind: {
      source: tr("Input source select (single)"),
      patch: tr("Output patch (single)"),
      key: tr("Ducker key source (single)"),
      send: tr("Bus send (summing)"),
      sendSwitch: tr("Bus send (ON/OFF switch)"),
      record: tr("SD Rec source select (single)"),
    },
    // An output's patch, which takes one source or the two channels of a MONO IN pair.
    connKindMonoPair: tr("Output patch (one source or a MONO IN pair)"),
    nodeKind: {
      input: tr("Input source"),
      channel: tr("Mixer channel"),
      bus: fixed("Bus"),
      output: tr("Output"),
      ducker: fixed("Ducker"),
    },
    legend: {
      signals: tr("Connection types"),
      nodes: tr("Nodes"),
      source: tr("Source select"),
      send: tr("Bus send (TO ST, OSC: on/off only)"),
      patch: tr("Output / Rec select"),
      pre: fixed("Pre-fader send"),
      recPoint: tr("Rec Point tap (channels only)"),
    },
  },
  // The channel tuning screens. A lane's CAPTION names the end of the processor it reads
  // (Input / Output) and stays English in every language, like the CONSOLE meter-point
  // badges naming the same points; the heading over the tiles does not — see `readouts`.
  //
  // A LEVEL tap's name is not here: the readout tile takes it from the tap the lane already
  // resolved (`core/meters.ts`), which is where a meter address and its device name are
  // written together and what the CONSOLE's own meter-point badge prints. The names below
  // are the ones no tap carries — the four reductions, which are their own addresses rather
  // than points on the strip, and the ducker's key caption, whose source moves with a wire.
  dynTuning: {
    close: tr("Close"),
    display: fixed("Display"),
    parameters: tr("Parameters"),
    // The lane captions. Every rack is one pair — what goes into the processor and what comes
    // out — so the caption names the POSITION and the tile below names the tap, instead of
    // both naming the tap and neither saying which end it is. The unit's own dynamics screens
    // meter the same pair: the user guide calls the item "Input/output meter" / 「入出力メーター」,
    // and "Input meter" / 「インプットメーター」 and "Output meter" / 「アウトプットメーター」 where
    // it names the halves (D0). Latin in every language, like the tap names they replaced.
    laneIn: fixed("Input"),
    laneOut: fixed("Output"),
    // The tiles under this heading are the taps' meters as numbers, and the word is the user
    // guide's: it names the item in both languages — "Channel meter" / "チャンネルメーター",
    // "stereo meter" / "ステレオメーター", "LEVEL meter" / "LEVELメーター" (D0, Channel view
    // and Dedicated channel screen). Translated rather than fixed, because the guide's own
    // Japanese is katakana; the unit has no screen printing METER, so there is nothing to
    // match letter for letter. The guide qualifies it per screen (LEVEL メーター, チャンネル
    // メーター) and this heading does not: one word covers every tap the tiles carry, and a
    // qualifier would have to be picked per surface and would cost width on all of them.
    readouts: tr("METER"),
    peakPrefix: tr("pk"),
    noReading: tr("—"),
    driven: tr("Device-driven"),
    // Every screen's OFF line, one string rather than one per processor. What it has to
    // say is the same wherever it appears — the values are the operator's and the unit
    // keeps them, and none of them is in the signal — and the block it is said about is
    // already named by the title above it.
    bypassed: tr("Bypassed — the values are kept and edited here, but nothing they are set to reaches the signal."),
    gate: {
      title: dev("Gate"),
      open: tr("Gate screen"),
      tapGr: dev("GATE GR"),
      curveHint: tr("Drag the curve's knee to set the threshold."),
    },
    comp: {
      title: dev("Comp"),
      open: tr("Comp screen"),
      tapGr: dev("COMP GR"),
      // The second sentence is the whole of what two rejected visual aids were built to
      // say. On the unit, a short burst over the corner is reduced far more at a fast Attack
      // than at a slow one, while the SETTLED reduction for the same level moves far less
      // across that range — so the curve is right and the signal is what does not reach it.
      // Release is named beside Attack because it widens the same gap.
      curveHint: tr(
        "The curve is what the sliders do to the signal, the dot the live level. Attack and Release decide how close it gets.",
      ),
    },
    eq: {
      title: dev("EQ"),
      open: tr("EQ screen"),
      unusedByType: tr("Unused by this type"),
      fixedBand: tr("Fixed on this band"),
      oneKnobDrives: tr(
        "The device computes all four bands from the 1-knob level. The curve follows it only while Live sync is up.",
      ),
      plotHint: tr("The curve is the EQ's response; each marker shows a band's frequency."),
    },
    // Flex12GEQ (V1.5): the unit's own words for the screen and its items, and this app's for
    // why a fader is shut.
    geq: {
      title: dev("GEQ"),
      open: tr("GEQ screen"),
      section: dev("Flex12GEQ"),
      button: dev("GEQ"),
      link: dev("GEQ Link"),
      limit: dev("GEQ Limit"),
      available: dev("Available Bands"),
      gainFlat: dev("Gain Flat"),
      // The link's off state: the unit's own wording for it was not read off its screen.
      linkOff: fixed("Off"),
      side: tr("Side"),
      hint: tr("As on the unit, at most 12 of the 31 bands can be moved from 0 dB. A band at 0 dB does not count."),
      // STEREO's in place of `hint`, with or without a session: the write never sends the bands
      // above 20 Hz, since the unit refuses them, so the screen says so before anyone moves one.
      stereoHint: tr(
        "The unit takes no write to the bands above 20 Hz, so the app never sends them: move them on the unit's GEQ screen.",
      ),
      full: tr("Twelve bands are in use — return one to 0 dB to move this one"),
      // The words of the CH → FX Pre/Post's lock, which the unit refuses the same way.
      unwritable: tr("Cannot be changed (the device does not accept it)"),
      flatUnwritable: tr("The unit takes no write to the bands above 20 Hz — use Gain Flat on the unit"),
      notSelected: tr("EQ Type is 4band PEQ: these values are kept but do not reach the signal."),
      sideOff: tr("This side's GEQ is off: its bands do not reach the signal."),
    },
    // The morphing strip's three faces share one title and one launcher label; the
    // segment beside the title names the face. Its COMP face reuses the COMP screen's
    // tap names, hint and Knee row, and its EQ face the 4-band screen's plot hint and
    // band-bar heading — the same device points, said once.
    ssmcs: {
      open: tr("SSMCS screen"),
      faceMain: fixed("Main"),
      faceComp: fixed("Comp"),
      faceEq: fixed("EQ"),
      mainHint: tr(
        "Comp Drive moves the compressor's curve. Sweet Spot Data and Morphing move both, only while Live sync is up.",
      ),
      scHint: tr(
        "The side-chain filter changes what the compressor reacts to, not the audio. The curve is the reduction it buys, so it dips where the compressor will clamp down hardest.",
      ),
    },
    ducker: {
      title: dev("Ducker"),
      open: tr("Ducker screen"),
      tapKey: (label: string): string => `KEY · ${label}`,
      noKey: tr("KEY · NONE"),
      tapGr: dev("DUCKER GR"),
      hint: tr("The diagonals are times, not the shape of the change. Key is one bar even in stereo: L and R, summed."),
    },
    // One screen for three parameter families: the title names the effect the channel holds,
    // since the selector that picked it is on another surface. Two taps, and they are the
    // effect's own input and output rather than a channel's.
    fx: {
      // The screen's own name. The unit has no FX-effect screen to copy a heading from —
      // an FX channel's effect parameters are reached through its INS FX screen — so this
      // is the app's name for the screen, built from the word the unit's own parameter
      // uses (EFFECT TYPE). Latin in both languages, like every screen title.
      title: fixed("FX EFFECT"),
      open: tr("FX Effect screen"),
    },
    // One screen for four effect families: the title names the effect the node holds,
    // since the selector that picked it is on another surface. Two output taps, because
    // an insert effect sits before the fader on a channel and after it on a bus.
    insfx: {
      title: dev("INS FX"),
      open: tr("Insert FX screen"),
      tapGr: dev("INS FX GR"),
      // The multi-band compressor's first face: what the three bands share, against the
      // three that are one band each. `fixed()` because it is this app's own word for that
      // face rather than a row read off the unit, and one translated segment among four
      // would read as a different control.
      faceMain: fixed("Main"),
      // Speed and Depth on the Clean amp: the selector beside them decides whether they
      // reach anything.
      vibOnly: tr("Vib only"),
      // The companders' plot, and theirs alone: the amps and Pitch Fix carry no curve.
      // Named for what the shape IS, because this block does three things at once and a
      // reader who only sees the compressor half misreads the fall at the bottom as a
      // fault. The reduction is not mentioned: it is drawn the same way, in the same
      // place, as on every other screen that has one.
      curveHint: tr(
        "Below the window the level is pushed further down, above the threshold it is held back, and past 0 dB it stops. The dot is the live level.",
      ),
      // The multi-band compressor's two figures. MAIN's is a STEP and not a filter — the
      // unit's slopes are derivable from nothing the app holds — which is the one thing a
      // reader cannot tell from looking at it, so it is what the line says.
      mbcMainHint: tr(
        "Where the crossovers split the spectrum and what each band is mixed back at. The step is the two settings, not the unit's filter slopes.",
      ),
      mbcBandHint: tr(
        "This band alone: held back above its own threshold, then its make-up added. The reduction is the unit's reading for this band.",
      ),
      // Shown in place of the line above while this band's own Bypass is on. The figure is
      // a straight line there, so what this adds is why: the values below it are kept and
      // still edited, and neither of them is in the signal.
      mbcBandBypassed: tr(
        "This band is bypassed: it passes through at unity, with neither its compression nor its make-up. The values below are kept and still edited here.",
      ),
      // Shown in place of the line above while the unit is driving the panel. It says who
      // owns the values rather than what they do, because that is what changed.
      mbcOneKnob: tr(
        "1-knob is on: the unit sets the bands, Release and the crossovers from its level and Out Gain when it is switched on, so edits to them are not sent. The 1-knob is still sent.",
      ),
      // The pill on a row the unit has taken over — Pitch Fix's Scale and its twelve notes
      // while MIDI Control is not Off, which is when the notes the correction aims at come
      // from a port of the unit's own. It says WHO owns the row, on the panel, rather than
      // only in the tooltip beside it, which is a hover away.
      deviceOnlyTag: tr("Set on the device"),
    },
  },
  // Why a control on the SIM view's LCD is held shut — its tooltip. The rate's three reasons are the
  // toolbar rate picker's tooltip too.
  sim: {
    lockUnitOnly: tr("Change it on the device"),
    lockUnitOp: tr("Operate it on the device"),
    lockRateLinked: tr("Cannot be changed while connected to the device"),
    lockRateScope: tr(
      "Scene only leaves the sample rate out of Live sync. To change it during Live sync, set Scope in Preferences to All supported",
    ),
    lockRateFollowUsb: tr("Turn Follow USB off to change it during Live sync"),
    lockIntegrationOff: tr("Usable during Live sync while Cubase, Nuendo or MixKey is connected to the device"),
    lockSetupOffline: tr("Usable during Live sync"),
  },
  shelf: {
    title: tr("Hidden"),
    showAll: tr("Show all"),
    restore: (label: string): string => `Show ${label}`,
  },
  selbar: {
    title: tr(" selected"),
    hide: (n: number): string => `Hide ${n}`,
    clear: tr("Clear"),
  },
  tooltip: {
    addNote: tr("Add a note"),
    collapseNote: tr("Minimize note"),
    expandNote: tr("Expand note"),
    recPointTap: tr(
      "Rec Point tap — before the fader and Ducker. Drag from here to an output, a MONITOR or microSD Rec.",
    ),
  },
  warning: {
    title: tr("Sample-rate notes"),
    insFx: tr("Insert FX (MONO IN channels, MIX, STEREO) unavailable above 96 kHz."),
    stereoEq: tr("Stereo channel (CH 5/6–11/12) EQ unavailable at 176.4 / 192 kHz."),
    fx2: tr("FX2 bus unavailable above 96 kHz."),
    duckerTitle: tr("Ducker not on a direct out"),
    duckerBypass: (label: string): string =>
      `${label} — Ducker is on, but its direct out taps before it. Route via a STEREO or MIX bus to include it.`,
  },
  status: {
    loaded: (model: string): string => `Loaded ${model} — drag to place and connect`,
    switchedModel: (model: string): string => `Switched to ${model}`,
    sampleRate: (rate: string): string => `Sample rate: ${rate}`,
    // The inserts a rate change took off, behind the line above: each effect stops at its own rate.
    insertsOffAtRate: (rate: string, list: string): string =>
      `Sample rate: ${rate} — ${list} came off, as the unit takes an insert off above its own rate limit. Lowering the rate does not put it back.`,
    // The buses a rate above 48 kHz took from Flex12GEQ back to 4band PEQ: alone, and behind the
    // inserts line when the same change took both.
    geqOffAtRate: (rate: string, list: string): string =>
      `Sample rate: ${rate} — ${list} went back to 4band PEQ with every GEQ band at 0 dB, as the unit does above 48 kHz. Lowering the rate does not bring Flex12GEQ back.`,
    geqOffAtRateToo: (list: string): string =>
      `${list} went back to 4band PEQ with every GEQ band at 0 dB, as the unit does above 48 kHz.`,
    followUsbOn: tr("Follow USB on — the device now clocks from the USB host"),
    followUsbOff: tr("Follow USB off — the device now holds its own clock"),
    newPlan: tr("Created a new plan"),
    planLoaded: tr("Plan loaded"),
    paramsBounded: (count: number): string =>
      `${count} stored ${count === 1 ? "value was" : "values were"} outside what this app can write, and now read as the nearest value it can send`,
    paramsDropped: (count: number): string =>
      `${count} stored ${count === 1 ? "value was" : "values were"} not a value this app can write, and now read as the default`,
    streamingSourceSupplied: tr("The plan named no STREAMING source, so STREAMING takes STEREO"),
    textsRewritten: (count: number): string =>
      `${count} ${count === 1 ? "name or note was" : "names or notes were"} rewritten to what the unit's name screen and an image export can take`,
    colorsDropped: (count: number): string =>
      `${count} ${count === 1 ? "node color was" : "node colors were"} not one the unit has, and now ${count === 1 ? "reads" : "read"} as the default`,
    linkedPairsAligned: (count: number): string =>
      `${count} STEREO-linked ${count === 1 ? "pair now holds" : "pairs now hold"} the odd channel's shared settings on both channels, as the unit does`,
    sendLevelsSupplied: (count: number): string =>
      `${count} ${count === 1 ? "send was" : "sends were"} listed without a level, and now ${count === 1 ? "reads" : "read"} 0 dB, the level a write sends`,
    booleanParamsConverted: (count: number): string =>
      `${count} on/off ${count === 1 ? "value written as a number was" : "values written as numbers were"} converted to on/off`,
    linkedSendPansAligned: (count: number): string =>
      `${count} ${count === 1 ? "send pan into a MIX bus with Pan Link on now follows its source's" : "send pans into MIX buses with Pan Link on now follow their sources'"} own PAN / BAL`,
    // One sentence and no count: a plan holds the M.B.Comp on one output at most, the device-wide
    // output dynamics slot being one.
    mbcOneKnobAligned: tr(
      "The M.B.Comp's 1-knob is on, so its Attacks, Bypasses, Release, crossovers and Out Gain now read as the unit holds them there",
    ),
    compOneKnobsAligned: (count: number): string =>
      `${count} ${count === 1 ? "channel's COMP 1-knob is" : "channels' COMP 1-knobs are"} on, so attack, release and Auto Makeup now read as the unit holds them there`,
    streamingSourceUnlisted: tr(
      "The unit's STREAMING was on a state its source list does not offer, so the plan takes STEREO",
    ),
    // A device read found both on for these channels and took them as they are.
    phantomHiZBothOn: (channels: string): string => `+48V and Hi-Z are both on for ${channels}`,
    // A device read found the other switch on for these channels, so the ON pressed while it
    // was in flight was taken back to the unit's OFF.
    phantomRefusedByRead: (channels: string): string =>
      `+48V was not turned on for ${channels} — the unit holds Hi-Z on there, and +48V and Hi-Z are never on together`,
    hiZRefusedByRead: (channels: string): string =>
      `Hi-Z was not turned on for ${channels} — the unit holds +48V on there, and +48V and Hi-Z are never on together`,
    recentRemoved: (name: string): string => `Removed ${name} from the recent plans`,
    planSaved: tr("Plan saved"),
    savedTo: (name: string): string => `Saved to ${name}`,
    openedFrom: (name: string): string => `Opened ${name}`,
    shareUrlCopied: tr("Share URL copied to the clipboard"),
    shareUrlInBar: tr("Couldn't copy to the clipboard — copy the share URL from the address bar"),
    shareUrlError: (message: string): string => `Share URL could not be generated: ${message}`,
    planDownloaded: tr("Plan JSON downloaded"),
    canceled: tr("Canceled"),
    pngExported: tr("PNG exported"),
    pdfExported: tr("PDF exported"),
    arranged: tr("Arranged to the default layout"),
    busyDeviceRead: tr("Reading from the device — try that again when it finishes"),
    busyFileFlow: tr("A file is being opened or saved — try that again when it finishes"),
    simUnitAction: tr("This operation is the unit's own and the plan does not hold it, so SIM does not carry it out"),
    busySwitchRead: tr(
      "This plan is being replaced by one for the device's model — try that again when the read finishes",
    ),
    deviceLinkBusy: tr("Another device operation is holding the connection — try that again when it finishes"),
    fetchConnecting: tr("Connecting to the device…"),
    fetchedDevice: (model: string, n: number): string => `Fetched ${n} setting${n === 1 ? "" : "s"} from ${model}`,
    fetchedUnread: (model: string, n: number, unread: number): string =>
      `Fetched ${n} from ${model}; ${unread} node${unread === 1 ? "" : "s"} not read`,
    fetchPartial: (n: number, failed: number, unread: number): string =>
      `Fetched ${n}, ${failed} failed` + (unread ? `, ${unread} node${unread === 1 ? "" : "s"} not read` : ""),
    fetchSwitchIncomplete: (failed: number, device: string, ui: string): string =>
      `The read was incomplete (${failed} failed), so nothing was switched to ${device} and the plan stays on ${ui}.`,
    settingsImported: (name: string, n: number): string => `Imported ${n} setting${n === 1 ? "" : "s"} from ${name}`,
    settingsPartial: (n: number, failed: number, unread: number): string =>
      `Imported ${n}, ${failed} failed` + (unread ? `, ${unread} node${unread === 1 ? "" : "s"} not read` : ""),
    settingsError: (message: string): string => `Settings file could not be imported: ${message}`,
    // Appended to an import's status while Live sync is up under the Scene only device scope,
    // which leaves the file's sampling frequency out of the session.
    settingsRateKept: (rate: string): string =>
      ` — the sampling frequency stays at ${rate}, outside the Scene only device scope`,
    // Appended to an import's status while Live sync is up and the unit's Follow USB is on, which
    // keeps the file's sampling frequency from being written.
    settingsRateFollowUsb: tr(
      " — the file's sampling frequency was not written: Follow USB is on, and the unit takes its clock from the computer",
    ),
    dropUnsupported: (name: string): string => `${name} cannot be opened here — drop a plan (.json)`,
    dropUnsupportedSettings: (name: string): string =>
      `${name} cannot be opened here — drop a plan (.json) or a settings file (.urxf)`,
    dropMultiple: tr("Drop one file at a time"),
    fetchError: (message: string): string => `Device fetch failed: ${message}`,
    compareConnecting: tr("Comparing with the device…"),
    compareMatch: (compared: number, ms: number): string => `All ${compared} settings read match the device (${ms} ms)`,
    compareDiff: (differ: number, compared: number, ms: number): string =>
      `${differ} of ${compared} settings read differ from the device (${ms} ms)`,
    comparePartial: (differ: number, compared: number, failed: number, ms: number): string =>
      `${differ} of ${compared} differ, ${failed} could not be read (${ms} ms)`,
    compareError: (message: string): string => `Device compare failed: ${message}`,
    // The plan holds a state the app never writes, so the write stops before the link opens.
    writePhantomHiZ: (channels: string): string =>
      `+48V and Hi-Z are both on for ${channels} — turn one of them off before writing to the device; nothing was sent`,
    writeConnecting: tr("Connecting to the device…"),
    writeNoChanges: tr("Device already matches the plan — nothing to write"),
    writeNamesNotSent: (strips: string, count: number): string =>
      `Nothing to write — ${count === 1 ? "the name of" : "the names of"} ${strips} ${count === 1 ? "is" : "are"} empty and not sent, so the device keeps its own`,
    writeNothing: tr("Nothing to write"),
    // Joined to a write's status when nothing else is written: a receiver whose L and R the plan
    // holds apart is left out of the write.
    splitNotSent: (outputs: string, count: number): string =>
      `${outputs} ${count === 1 ? "takes its" : "take their"} L and R from different sources and ${count === 1 ? "is" : "are"} not written, so the device keeps its own`,
    // Appended to a write's status: an HPF frequency the plan holds on a stop the control link
    // refuses is left out of the write.
    hpfFreqNotSent: (strips: string, count: number): string =>
      `the HPF Freq of ${strips} ${count === 1 ? "is" : "are"} outside 40 to 120 Hz and not sent, so the device keeps its own`,
    written: (n: number): string => `Wrote ${n} setting${n === 1 ? "" : "s"} to the device`,
    writePartial: (n: number, failed: number): string => `Wrote ${n}, ${failed} failed`,
    writeStopped: (n: number, notSent: number): string =>
      `Write stopped after a failure: ${n} sent, ${notSent} not sent`,
    writeResidual: (n: number): string =>
      `${n} parameter${n === 1 ? "" : "s"} did not update after the write (see console)`,
    writeUnconfirmed: (n: number, unread: number): string =>
      `Wrote ${n} setting${n === 1 ? "" : "s"}, but ${unread} could not be read back — the device's state is not confirmed`,
    writeReadFailed: (n: number): string =>
      `Write canceled: ${n} setting${n === 1 ? "" : "s"} could not be read from the device`,
    writeError: (message: string): string => `Device write failed: ${message}`,
    writeLocked: (sent: number): string =>
      `The unit went into Console Lock, so the write stopped: the unit took ${sent} write${sent === 1 ? "" : "s"}. Write again once it is unlocked to compare the unit with the plan again and send what differs`,
    writeLost: (sent: number): string =>
      `The changes the device announced could not be fetched, so the write stopped: the unit took ${sent} write${sent === 1 ? "" : "s"}. Write again to compare the unit with the plan again and send what differs`,
    // Console Lock during Live sync (core/control/console-lock.ts).
    consoleLocked: tr("The unit is under Console Lock — the app sends it nothing until it is unlocked on the unit"),
    consoleUnlocked: tr("The unit's Console Lock is off — edits are sent to the unit again"),
    consoleLockedNotSent: tr("The unit is under Console Lock, so nothing was sent"),
    consoleLockedEditPutBack: tr("The unit is under Console Lock, so this edit was not sent and has been put back"),
    consoleLockedPutBack: tr(
      "The unit went into Console Lock before every edit was sent — the plan shows the unit's values again",
    ),
    consoleLockedUndo: tr("The unit is under Console Lock, so this would not be sent — nothing was undone or redone"),
    consoleLockedStopped: tr("The unit went into Console Lock, so the operation stopped"),
    deviceSetupReading: tr("Reading the device's settings…"),
    deviceSetupRead: tr("Read the device's settings"),
    deviceSetupApplying: tr("Applying settings to the device…"),
    deviceSetupApplied: (n: number): string => `Applied ${n} setting${n === 1 ? "" : "s"} to the device`,
    selfTestRunning: tr("Running device self-test… do not disconnect (use the menu again to cancel)"),
    selfTestRefused: tr(
      "Self-test did not start — some parameters it would have to restore could not be read first. The device was not touched.",
    ),
    selfTestRefusedHead: tr(
      "Self-test did not start — a setting whose write changes other settings could not be read from the device. The device was not touched.",
    ),
    selfTestRefusedHpfFreq: tr(
      "Self-test did not start — a channel's HPF Freq is outside 40 to 120 Hz, which the control connection cannot write, so the run could not restore it. Set it inside that range on the unit first. The device was not touched.",
    ),
    selfTestRefusedInputGain: tr(
      "Self-test did not start — an input gain on the unit is between whole dB, and the app writes a gain in whole dB, so the run could not restore it. Set it to a whole dB first. The device was not touched.",
    ),
    selfTestRefusedHiZGain: tr(
      "Self-test did not start — a jack with HI-Z on holds an A.Gain above +40 dB, which the unit keeps without applying, so the run could not put back the gain the jack plays at. Set that jack's A.Gain to +40 dB or below first. The device was not touched.",
    ),
    selfTestRefusedProcessing: tr(
      "Self-test did not start — a channel's processing setting on the unit is between the steps the app writes it on, so the run could not restore it. Set it to one of those steps on the unit first. The device was not touched.",
    ),
    selfTestRefusedEffect: tr(
      "Self-test did not start — an Insert FX or FX value on the unit (a Compander setting, or a Ping Pong delay time) is between the steps the app writes it on, so the run could not restore it. Set it to one of those steps on the unit first. The device was not touched.",
    ),
    selfTestRefusedGeq: tr(
      "Self-test did not start — a Flex12GEQ band gain on the unit is between the 0.5 dB steps the app writes, or outside the GEQ Limit of its side, so the run could not restore it. Set it to one of those steps inside the Limit on the unit first. The device was not touched.",
    ),
    selfTestRefusedGeqMoved: tr(
      "Self-test did not start — a Flex12GEQ value on the unit changed while the run was starting, so it could not be sure of putting the bank back. Leave the unit's panel alone and start the self-test again. The device was not touched.",
    ),
    selfTestModelMismatch: (device: string, model: string): string =>
      `Self-test did not start — the connected device is ${device}, not ${model}. The device was not touched.`,
    selfTestCancelled: tr("Self-test canceled — device left silent; fetch again to restore your state"),
    selfTestCancelledUntouched: tr("Self-test canceled before it wrote anything — the device was not touched"),
    selfTestPass: (n: number): string =>
      `Self-test passed: sent ${n} write command${n === 1 ? "" : "s"}. The final values read back from the device matched the expected values.`,
    selfTestFail: (n: number): string =>
      `Self-test FAILED: ${n} parameter${n === 1 ? "" : "s"} did not match after write`,
    // "did not match after write" is a claim about the device, and a run that stopped
    // partway has none to make: the loop never finished converging them.
    selfTestIncomplete: (n: number): string =>
      `Self-test did not complete: ${n} parameter${n === 1 ? "" : "s"} still differed when the run stopped — see the report`,
    selfTestRestoreFail: tr("Self-test: device may not be restored — fetch again to check"),
    selfTestRefusedLock: tr("Self-test did not start — the unit is under Console Lock. The device was not touched."),
    selfTestLockedUntouched: tr(
      "Self-test stopped — the unit went into Console Lock before the run wrote anything. The device was not touched.",
    ),
    // The run stopped part-way and kept what the restore needs; the Device menu runs it once the
    // unit is unlocked.
    selfTestLocked: tr(
      "Self-test stopped — the unit went into Console Lock. The unit is left changed: once it is unlocked, choose Restore after self-test in the Device menu",
    ),
    selfTestLostUntouched: tr(
      "Self-test stopped — the changes the device announced could not be fetched before the run wrote anything. The device was not touched.",
    ),
    // The run stopped part-way and kept what the restore needs; the Device menu runs it on the next
    // connection.
    selfTestLost: tr(
      "Self-test stopped — the changes the device announced could not be fetched. The unit is left changed: choose Restore after self-test in the Device menu",
    ),
    selfTestRestorePending: tr(
      "A stopped self-test is not restored yet — choose Restore after self-test in the Device menu first",
    ),
    selfTestRestoring: tr("Restoring the unit to what it held before the self-test…"),
    selfTestRestored: tr("Restored the unit to what it held before the self-test"),
    selfTestRestoreRefusedLock: tr(
      "The unit is still under Console Lock — nothing was written. Unlock it on the unit, then restore again",
    ),
    selfTestRestoreModelMismatch: (device: string, model: string): string =>
      `Nothing was restored — the self-test ran on ${model}, and the connected device is ${device}`,
    selfTestUnverified: (confirmed: number, roundTripped: number, refuted: number, untestable: number): string =>
      `Self-test guesses: ${confirmed} confirmed, ${roundTripped} round-tripped only, ${refuted} refuted, ${untestable} untestable`,
    selfTestError: (message: string): string => `Self-test error: ${message}`,
    // A headless launch flag asked for a run at a start with experimental mode off; `flags` is the flag names.
    headlessNotStarted: (flags: string): string =>
      `${flags} did not start — the experimental features are off. Turn on Preferences → Experimental features → Enable, then start URX Router again`,
    // A headless launch flag named a model with --model that this app has no model for; `models` is the ones it has.
    headlessUnknownModel: (flag: string, named: string, models: string): string =>
      `${flag} did not start — --model ${named} is not one of ${models}`,
    liveConnecting: tr("Connecting for live sync…"),
    liveOn: (model: string, n: number): string => `Live sync on · ${model} · ${n} setting${n === 1 ? "" : "s"} read`,
    liveOff: tr("Live sync off"),
    // The device scope changed while Live sync was up: the session is started again for the new scope.
    liveRescoped: tr("Device scope changed — starting Live sync again for the new scope"),
    liveSynced: (n: number): string => `→ device (${n})`,
    liveFollowing: tr("← device…"),
    liveFollowed: (n: number): string => `← device (${n})`,
    liveHeld: (unrunnable: number, source: number): string =>
      [
        ...(unrunnable ? [`${unrunnable} kept and re-sent (the unit's own sample rate cannot run them)`] : []),
        ...(source ? [`${source} kept and re-sent (a source drawn here while the read ran)`] : []),
      ].join(" · "),
    sharedSetting: (dropped: string, kept: string, more: number): string =>
      `${dropped} shares device settings with ${kept}${more > 0 ? ` (+${more} more)` : ""} — only ${kept}'s values reach the device`,
    liveError: (message: string): string => `Live sync stopped: ${message}`,
    unverifiedGuess: (key: string): string => `the address rests on the unverified mapping ${key}`,
    linkLogFailed: (message: string): string => `Link ledger could not be written: ${message}`,
    connected: tr("Connected"),
    connectionDeleted: tr("Connection deleted"),
    fixedConnection: tr("Fixed connection — cannot be removed"),
    streamingSourceRequired: tr(
      "STREAMING always has one source, as on the unit — draw another source onto it to replace this one",
    ),
    noteMinimized: tr("Note minimized"),
    noteExpanded: tr("Note expanded"),
    hidUnused: (n: number): string => `Hid ${n} unused node${n === 1 ? "" : "s"}`,
    noneToHide: tr("No unused nodes to hide"),
    hidNode: (label: string): string => `Hid ${label}`,
    hidSelected: (n: number): string => `Hid ${n} node${n === 1 ? "" : "s"}`,
    shownNode: (label: string): string => `Showing ${label}`,
    shownAll: tr("Showing all nodes"),
    pathTraced: (label: string, n: number): string =>
      `Tracing the signal path into ${label} — ${n} node${n === 1 ? "" : "s"}`,
    pathNone: (label: string): string => `No live signal path feeds ${label}`,
    undone: tr("Undone"),
    undoneNode: (label: string): string => `Undid the change to ${label}`,
    redone: tr("Redone"),
    redoneNode: (label: string): string => `Redid the change to ${label}`,
    nothingToUndo: tr("Nothing to undo"),
    nothingToRedo: tr("Nothing to redo"),
    undoBusyDrag: tr("Finish the current drag before undoing"),
    undoDeviceBusy: tr("Busy with the device — undo is unavailable until it finishes"),
    undoModal: tr("Close the open dialog before undoing"),
    undoRateLocked: tr("The sample rate cannot be undone while a device operation is running"),
    undoRateLockedMixed: tr(
      "This step also changes the sample rate, which cannot be undone while a device operation is running — the whole step is held back, not lost; it works again once that operation ends",
    ),
    undoRateScope: tr(
      "Scene only leaves the sample rate out of Live sync. To undo it during Live sync, set Scope in Preferences to All supported",
    ),
    undoRateScopeMixed: tr(
      "This step also changes the sample rate, which Scene only leaves out of Live sync — the whole step is held back, not lost; it works again once Scope in Preferences is All supported",
    ),
    undoRateFollowUsb: tr("Turn Follow USB off to undo the sample rate during Live sync"),
    undoRateFollowUsbMixed: tr(
      "This step also changes the sample rate, which Live sync takes only while Follow USB is off — the whole step is held back, not lost; it works again once Follow USB is off",
    ),
    // The step is held back rather than taken: the same press works once the channel holds
    // one of the two.
    undoPhantomHiZ: (channels: string): string =>
      `This step would leave +48V and Hi-Z both on for ${channels} — turn one of them off there first; the step is held back, not lost`,
    undoWireShape: (receivers: string): string =>
      `This step would leave ${receivers} with a connection the unit cannot hold — two sources on one input, or STREAMING with none; the step is held back, not lost`,
    // Only while Live sync is up: the session cannot send the value, so the plan and the unit
    // would part. The same press works once the session has ended.
    undoHpfFreq: (channels: string): string =>
      `This step would set the HPF Freq of ${channels} outside 40 to 120 Hz, which Live sync cannot send — the step is held back, not lost`,
    // Only while Live sync is up: the session writes no output whose L and R come from different
    // sources, so the plan and the unit would part. The same press works once the session has ended.
    undoSplit: (outputs: string): string =>
      `This step would leave the L and R of ${outputs} coming from different sources, which Live sync does not write — the step is held back, not lost`,
    // A deletion on the board during Live sync, for the same reason; drawing one source onto the
    // output is taken.
    splitEditRefused: (outputs: string): string =>
      `Deleting this would leave the L and R of ${outputs} coming from different sources, which Live sync does not write — nothing was deleted; draw one source onto it instead`,
    midiBusy: tr("Busy with the device or a file — incoming MIDI is ignored until it finishes"),
    themeDark: tr("Switched to dark mode"),
    themeLight: tr("Switched to light mode"),
    themeAuto: tr("Following the system theme"),
    language: (name: string): string => `Language: ${name}`,
    loadError: (message: string): string => `Load error: ${message}`,
    saveError: (message: string): string => `Save error: ${message}`,
    exportError: (message: string): string => `Export error: ${message}`,
    updateDownloading: tr("Downloading update… the app will restart"),
    updateInstallFailed: (message: string): string => `The update could not be downloaded and installed: ${message}`,
    updateRestartFailed: (message: string): string =>
      `The update was installed, but the app could not restart (${message}). Quit the app and open it again to use the new version.`,
  },
  confirm: {
    discard: tr("You have unsaved changes. Discard them?"),
    deviceSetupDiscard: tr("The device setup screen has changes you have not applied. Discard them?"),
    update: (version: string): string => `Version ${version} is available. Update now?`,
    switchModel: (device: string, ui: string): string =>
      `The connected device is ${device}, but ${ui} is selected. Switch to ${device} (replacing the current plan) and fetch?`,
    write: (n: number): string =>
      `Write ${n} change${n === 1 ? "" : "s"} to the device? This overwrites the device's current settings.`,
    unauthoredWrite: (strips: string): string =>
      `The write also changes settings you did not edit — values the plan filled in for you, or values the device has moved since it was read.\nAffected: ${strips}`,
    namesNotSent: (strips: string, count: number): string =>
      `${count === 1 ? "The name of" : "The names of"} ${strips} ${count === 1 ? "is" : "are"} empty and not sent — the device keeps its own.`,
    splitNotSent: (outputs: string, count: number): string =>
      `${outputs} ${count === 1 ? "takes its" : "take their"} L and R from different sources and ${count === 1 ? "is" : "are"} not written — the device keeps its own.`,
    firmwareMismatch: (device: string, supported: string): string =>
      `The connected device's firmware (${device}) differs from the version this app was tested with (${supported}). It may not work correctly. Continue anyway?`,
    selfTest: tr(
      "Run the device self-test? It briefly overwrites every parameter to verify writes, then restores the original state. Outputs stay muted throughout (faders floored, oscillator and phantom off).",
    ),
    selfTestExport: tr(
      "This model has unconfirmed parameter mappings. Save the self-test report so it can be sent back to confirm them?",
    ),
    selfTestFailExport: tr(
      "The self-test found problems. Save a report listing every parameter that did not match and every read or write that failed?",
    ),
    deviceErrorExport: tr("Some parameters could not be read or written. Save a report listing each failure?"),
    // Nothing FAILED here: the read worked and the merge declined to overwrite what
    // was edited while it ran. Saying "could not be read or written" would report the
    // merge working as a fault, right after a success on the status line.
    deviceUnappliedExport: tr(
      "Some device values were not applied, because they were edited here while the read was running. Save a report listing them?",
    ),
    importSettings: (name: string, model: string): string =>
      `Import ${name} onto the current ${model} plan? A settings file does not say which unit it came from, so check that ${model} is the right model. Layout, hidden nodes, and notes are kept — the file carries no editing state.`,
    // The same question while Live sync is up, where the imported settings go to the unit.
    importSettingsLive: (name: string, model: string): string =>
      `Import ${name} onto the current ${model} plan and write it to the unit? Live sync is on, so every imported setting is sent to the unit; the sampling frequency stays as it is. A settings file does not say which unit it came from, so check that ${model} is the right model. Layout, hidden nodes, and notes are kept.`,
    reclock: (deviceRate: string, planRate: string): string =>
      `The device is running at ${deviceRate} and the plan is set to ${planRate}. Writing re-clocks the device and renegotiates the USB stream, interrupting audio for a moment. Continue?`,
    followUsbOn: tr(
      "Turn Follow USB on? The device hands its clock back to the computer. Turning it on does not change the device's rate, and a rate written to the device afterwards goes back to the rate it was running.",
    ),
    // A settings file imported during Live sync that turns Follow USB off at the rate the
    // device is already running.
    followUsbOffImport: (rate: string): string =>
      `The settings file turns Follow USB off. Turn it off? The device stops taking its clock from the computer and runs at ${rate}.`,
    insertsOffAtRate: (list: string): string =>
      `This rate takes ${list} off: the unit runs no insert above its own rate limit and puts that channel or bus on No Effect. Lowering the rate again does not put it back.`,
    geqOffAtRate: (list: string): string =>
      `This rate puts ${list} back to 4band PEQ with every GEQ band at 0 dB: the unit runs no Flex12GEQ above 48 kHz. Lowering the rate again does not bring it back.`,
    trackCountDrop: (from: number, to: number): string =>
      `The microSD recorder is set to ${from} tracks and this rate allows ${to}, so the unit lowers it. Nothing this app can write raises it again — the way back is the unit's own microSD screen, RECORDER menu, [Track Count].`,
    trackCountMayDrop: tr(
      "Above 48 kHz the unit also lowers the microSD recorder's Track Count to what the rate allows, and nothing this app can write raises it again — the way back is the unit's own microSD screen, RECORDER menu, [Track Count].",
    ),
    writeRetry: (sent: number, notSent: number): string =>
      `The write stopped after a failure: ${sent} setting${sent === 1 ? "" : "s"} reached the device and ${notSent} did not. Try again? Only what still differs will be sent.`,
    writeRetryUnread: (sent: number, unread: number): string =>
      `${sent} setting${sent === 1 ? "" : "s"} reached the device, but ${unread} could not be read back to confirm the result. Try again? Only what still differs will be sent.`,
  },
  consent: {
    title: tr("Before you start"),
    body: [
      tr(
        "URX Router can write settings to a connected YAMAHA URX-series interface, overwriting its current mixer settings. The control protocol was determined by independent analysis, not official documentation, so sending data to hardware always carries some risk.",
      ),
      tr("Parameter mappings are verified on hardware for the URX44V and the URX22; the URX44 is not verified yet."),
      tr(
        "The software is provided “as is”, without warranty of any kind, and the authors are not liable for any damage to hardware, loss of settings, or other loss arising from its use.",
      ),
    ],
    accept: tr("By continuing, you accept this risk."),
    agree: tr("Agree and continue"),
    quit: tr("Quit"),
  },
  rateChoice: {
    title: tr("The device is following its USB host"),
    intro: (planRate: string, deviceRate: string): string =>
      `The plan is set to ${planRate}, but the device is running at ${deviceRate} and Follow USB is on, so it takes its clock from the computer. Writing ${planRate} now would re-clock the device and then revert to ${deviceRate} a moment later.`,
    hiRateNote: (limits: string): string =>
      `${limits} Those settings stay out of this write, but the plan keeps them — lowering the rate writes them again.`,
    /** Named for its ARM, not positioned next to it: the three buttons wrap onto a second
     *  row on a narrow window, so anything that reads as "the note above the buttons"
     *  reads as true of the arm that costs nothing too. */
    trackCountDrop: (from: number, to: number): string =>
      `Turning Follow USB off and writing the plan's rate lowers the microSD recorder: it is set to ${from} tracks and that rate allows ${to}. Nothing this app can write raises it again — the way back is the unit's own microSD screen, RECORDER menu, [Track Count].`,
    /** Named for its ARM, like the Track Count line: only adopting the device's rate takes these off. */
    insertsOffAtRate: (deviceRate: string, list: string): string =>
      `Writing at ${deviceRate} takes ${list} off the plan, as the unit already has: those effects do not run at that rate.`,
    geqOffAtRate: (deviceRate: string, list: string): string =>
      `Writing at ${deviceRate} puts ${list} back to 4band PEQ in the plan with every GEQ band at 0 dB, as the unit already has: Flex12GEQ does not run at that rate.`,
    adopt: (deviceRate: string): string => `Write at ${deviceRate}`,
    release: (planRate: string): string => `Turn Follow USB off and write at ${planRate}`,
    cancel: tr("Cancel"),
  },
  loadReport: {
    title: tr("Plan could not be loaded"),
    intro: tr(
      "The plan in this link has problems and was not loaded. Copy the report below and give it back to the tool that generated the plan so it can be fixed, then reload.",
    ),
    copy: tr("Copy"),
    copied: tr("Copied"),
    close: tr("Close"),
    slotTitle: tr("Plan has an insert-FX slot conflict"),
    slotIntro: tr(
      "Two nodes in this plan claim the same device-wide insert-FX slot. The app's own screens cannot author that, but a device readback does not check it, so a plan saved from the device can carry one — which is why this is a warning and not a refusal. Load it and resolve the conflict here, or close and fix it where the plan came from.",
    ),
    loadAnyway: tr("Load anyway"),
  },
  compareReport: {
    title: tr("Device comparison"),
    intro: tr(
      "Read-only — nothing was written. Every parameter the tool round-trips was read from the device and compared with the plan; the summary counts them and the full log lists each one, so a match can be verified rather than trusted. Use it to check an imported settings file against the hardware — connect the unit the file came from and compare.",
    ),
  },
  // The link ledger (status bar, experimental builds). Names what the app asked of the
  // broker, in the operator's terms rather than the protocol's.
  //
  // One vocabulary, used by both surfaces: the status bar prints a SUBSET of these rows
  // and prints them with these words. It used to carry its own shorter set — `cmd` for
  // the row called `Sent` — and a reader had no way to know the two were one number.
  //
  // "Subscriptions", not "Re-subscribes": the count includes the session's FIRST
  // registration of each set, so calling it a re-subscription made a healthy session
  // open at 2 and read as churn. The churn itself is the registration-frames row,
  // which counts each address and so distinguishes a first registration (no unregist)
  // from a replacement.
  // The status bar's readout of what is cued, and the button that clears it.
  cueBar: {
    label: (names: string): string => `CUE ${names}`,
    clear: tr("Clear CUE"),
  },
  // The strip above the board while Console Lock holds a live session.
  lock: {
    title: dev("Console Lock"),
    body: tr(
      "The unit is locked. The app writes nothing to it until it is unlocked on the unit, and edits made here are put back.",
    ),
  },
  linkStats: {
    title: tr("Device Center link"),
    row: {
      up: tr("Link up"),
      sent: tr("Sent"),
      subscriptions: tr("Subscriptions"),
      frames: tr("Registration frames"),
      reads: tr("Full reads"),
      noanswer: tr("No answer"),
      log: tr("Log"),
    },
    set: tr("set"),
    get: tr("get"),
    params: tr("params"),
    meters: tr("meters"),
    regist: tr("regist"),
    unregist: tr("unregist"),
    // What the pair means, not what it is: the left figure is the session's total, this
    // one is the CURRENT consecutive run and the session ends when it reaches the
    // limit. "stall 2/3" said neither of those.
    stall: (n: number, limit: number): string => `${n}/${limit} to cutoff`,
    noLog: tr("not written yet"),
    copy: tr("Copy"),
    copied: tr("Link ledger copied to the clipboard"),
    copyFailed: tr("Couldn't copy to the clipboard — read the ledger from the panel"),
  },
  errorBox: {
    // The box an error takes when its dialog could not be raised. Plural: it queues, since a
    // shell that cannot raise one dialog is unlikely to raise the next.
    title: tr("Errors"),
    close: tr("Close"),
  },
  licenses: {
    title: tr("Third-party licenses"),
    close: tr("Close"),
    error: (message: string): string => `Could not load the license notice: ${message}`,
    familyMeta: (components: number, texts: number): string =>
      `${components} ${components === 1 ? "component" : "components"} · ${texts} ${texts === 1 ? "text" : "texts"}`,
  },
  prefs: {
    title: tr("Preferences"),
    close: tr("Close"),
    desktopOnly: tr("Desktop app only"),
    uiSection: tr("Language & theme"),
    language: tr("Language"),
    theme: tr("Theme"),
    themeAuto: tr("Auto"),
    themeDark: tr("Dark"),
    themeLight: tr("Light"),
    uiNote: tr("Auto follows the OS appearance."),
    deviceSection: tr("Device read / write"),
    scope: tr("Scope"),
    scopeAll: tr("All supported"),
    scopeScene: tr("Scene only"),
    deviceNote: tr(
      "One scope for Fetch from device, Write to device, and Live sync. Changing it during Live sync starts the session again.",
    ),
    sceneNote: tr(
      "Scene only leaves the URX's device-wide settings untouched: monitor, phones, microSD recording, oscillator, and the sample rate.",
    ),
    diagNote: tr("Compare and self-test always cover everything."),
    planSection: tr("Plan files"),
    saveScope: tr("Save scope"),
    planFull: tr("Full plan"),
    planNote: tr("Opening a scene-scoped plan keeps the current values of everything outside the scene."),
    planNoteShare: tr("Applies to the share URL and the JSON download."),
    versionSection: tr("Application version"),
    updateLaunch: tr("Check at launch"),
    updateNow: tr("Check now"),
    checking: tr("Checking…"),
    upToDate: tr("Already up to date."),
    updateAvailable: (version: string): string => `Version ${version} is available.`,
    updateCheckFailed: tr("Update check failed."),
    warnSection: tr("Warnings"),
    warnFirmware: tr("Untested firmware"),
    warnRate: tr("Sample-rate limits"),
    warnDucker: tr("Ducker bypass"),
    warnNote: tr("OFF hides that class of warnings. Device behavior is unchanged."),
    controlsSection: tr("Controls"),
    wheel: tr("Wheel step"),
    wheelOption: (steps: number): string => (steps === 1 ? "1 step per notch" : `${steps} steps per notch`),
    fine: tr("Fine-tuning"),
    fineHold: tr("Hold Shift"),
    fineLatch: tr("Latch"),
    controlsNote: tr("Latch flips fine-tuning on each Shift press instead of holding."),
    sleepSection: tr("Computer sleep"),
    preventSleep: tr("Prevent sleep while live"),
    sleepNote: tr(
      "ON keeps this computer and its display awake for as long as Live sync is running, so watching the meters does not end in a sleeping machine. The idle screen lock is held off with them; outside a session the computer sleeps and locks as usual.",
    ),
    sleepFailed: (message: string): string => `Could not change the sleep setting: ${message}`,
    filesSection: tr("Files & export"),
    exportScale: tr("Export scale"),
    exportNote: tr("PNG / PDF resolution, as a multiple of the graph's 1:1 size (zoom independent)."),
    exportBg: tr("Export background"),
    exportBgActive: tr("Active theme"),
    exportBgDark: tr("Dark"),
    exportBgLight: tr("Light"),
    recent: tr("Recent plans"),
    clearRecent: tr("Clear list"),
    experimentalSection: tr("Experimental features"),
    experimental: tr("Enable"),
    experimentalNote: tr(
      "Adds Self-test, Compare with device, Import settings file, the SIM view and the Device Center link readout. Turned on, they are enabled from the next start of URX Router; turned off, they are disabled from the next start.",
    ),
    experimentalRestartOn: tr("Restart URX Router to enable them."),
    experimentalRestartOff: tr("Restart URX Router to disable them."),
  },
  dropzone: {
    plan: tr("Drop a plan (.json) to open it"),
    planOrSettings: tr("Drop a plan (.json) or a URX settings file (.urxf)"),
  },
  // The words a screen reader is handed in place of a mark it would misread (ui/glyph.ts,
  // spoken): the slash of an a/b pair and the middle dot between a name's parts.
  speech: {
    slash: tr("slash"),
    dot: tr("dot"),
  },
  filter: {
    plan: tr("URX Router plan"),
    settings: tr("URX settings file"),
    png: tr("PNG image"),
    pdf: tr("PDF document"),
    report: tr("Self-test report"),
    errorReport: tr("Device error report"),
  },
  error: {
    trackCountReread: (message: string): string =>
      `A sample rate write went out, but the microSD recorder's Track Count could not be read back afterwards. The unit lowers it by itself when the rate cannot carry it, so what the panel shows may be the value from before the change — read the device to find out. Cause: ${message}`,
    trackCountRereadAfterHistory: (message: string): string =>
      `Undo or Redo moved the sample rate, but the microSD recorder's Track Count could not be read back afterwards. The unit lowers it by itself when the rate cannot carry it, so what the panel shows may not be what the unit holds — read the device to find out. Cause: ${message}`,
    deviceSetupRead: (message: string): string => `Could not read the device's settings: ${message}`,
    consoleLocked: tr("The unit is under Console Lock, so nothing was written. Unlock it on the unit, then try again."),
    followUsbRead: (message: string): string => `Could not read the device's Follow USB setting: ${message}`,
    // A value the unit announced at one of its own settings that the control package does not read.
    announcedRefused: (detail: string): string =>
      `the unit announced a value this app does not read as one of that setting's (${detail})`,
    deviceSetupWrite: (message: string): string => `Could not apply the settings: ${message}`,
    noRule: tr("This route cannot be connected"),
    duplicate: tr("Already connected"),
    singleInput: tr("This input accepts only one source (remove the existing connection first)"),
    monoPairOnly: tr("An output takes one source, or both channels of a MONO IN pair (remove a connection first)"),
    cannotConnect: tr("Cannot connect"),
    // What a failure that described itself as nothing is reported as. `errorText`
    // substitutes it so an empty description cannot reach the operator as an empty
    // dialog, or as a frame with nothing after its colon. A lower-case fragment
    // like the shell codes below, since most of its uses are framed.
    noReason: tr("the failure reported no reason"),
    recPointRequired: tr(
      "Connect the outputs, the MONITORs and microSD Rec from the Rec Point tap — the jack on top of the channel",
    ),
    recPointTargets: tr(
      "The Rec Point tap reaches only the outputs, the MONITORs and microSD Rec — use the channel's output for the rest",
    ),
    /**
     * Stable error codes raised outside the UI layer — the Rust shell (lib.rs file
     * IO, vd.rs broker link, midi.rs bridge, keepawake.rs) and core's export path —
     * resolved by `errorText` in i18n/index.ts. A code either stands alone or is
     * followed by ": " and a technical detail (an address, a URI, an OS message),
     * which the entry takes as its argument. Most of these are embedded after a
     * "<action> failed: " frame, so they read as lower-case fragments.
     */
    shell: {
      brokerUnreachable: tr("Device Center isn't running. Start it, connect the URX, then try again."),
      noDevice: tr("Device Center is running, but no URX is connected. Connect the unit, then try again."),
      multipleDevices: tr(
        "More than one URX is connected, and the selected Model does not pick one of them. Connecting to more than one unit is not supported — connect only one URX, then try again.",
      ),
      controlWorkerGone: tr(
        "The control connection was interrupted. Reconnect, and restart the app if it keeps happening.",
      ),
      deviceLost: tr("the device link dropped (USB unplugged or Device Center quit)"),
      brokerClosed: tr("Device Center closed the control connection. Start it again, then retry."),
      notConnected: tr("not connected to the device"),
      brokerTimeout: (detail: string): string => `Device Center did not answer in time (${detail})`,
      brokerUnresponsive: tr(
        "Device Center stopped answering, so the operation was stopped. Restart Device Center, then try again.",
      ),
      brokerRejected: (detail: string): string => `the device refused the write (${detail})`,
      brokerRejectedRead: (detail: string): string => `the device refused the read (${detail})`,
      brokerBadResponse: (detail: string): string => `Device Center sent an unexpected response (${detail})`,
      brokerIo: (detail: string): string => `the connection to Device Center failed (${detail})`,
      effectMismatch: (detail: string): string =>
        `the unit holds another effect on that insert, or on another insert sharing its engine, so the value was not sent (${detail})`,
      geqTypeMismatch: (detail: string): string =>
        `the unit's bus is not on Flex12GEQ, so the GEQ value was not sent (${detail})`,
      geqLimitRefused: (detail: string): string =>
        `the gain lies outside the GEQ Limit the unit holds on that side, so it was not sent (${detail})`,
      followUsbOn: (detail: string): string =>
        `the unit's Follow USB is on, so the sampling frequency was not sent (${detail})`,
      recorderBusy: (detail: string): string =>
        `the microSD recorder is playing or recording, so the value was not sent (${detail})`,
      notificationsLost: tr(
        "the changes the device announced could not be fetched, so the app sends nothing more on this connection. Start it again.",
      ),
      fileNotFound: tr("the file no longer exists at that path"),
      fileDenied: tr("access to the file was denied"),
      fileIo: (detail: string): string => `the file could not be read or written (${detail})`,
      fileBadExtension: (detail: string): string => `unsupported file extension (this action takes: ${detail})`,
      fileNoTemp: tr("no temporary file could be created beside the file, as every name for one is already taken"),
      fileNotGranted: tr("the file was not chosen in a dialog, dropped on the window or taken from the recent plans"),
      pngEncode: tr("the image could not be encoded as PNG"),
      canvasUnavailable: tr("the drawing canvas is unavailable, so the image could not be rendered"),
      svgRasterize: tr("the board could not be drawn as an image"),
      convergeFailed: tr("a write to the device failed without giving a reason"),
      midiPortNotFound: tr("That MIDI port is no longer available. Reconnect the device and pick it again."),
      midiOutputNotOpen: tr("no MIDI output port is open"),
      midiInitFailed: (detail: string): string => `the MIDI subsystem could not be started (${detail})`,
      midiOpenFailed: (detail: string): string => `the MIDI port could not be opened (${detail})`,
      midiSendFailed: (detail: string): string => `the MIDI message could not be sent (${detail})`,
      keepAwakeFailed: (detail: string): string => `the OS refused it (${detail})`,
      keepAwakeUnsupported: tr("keeping the computer awake is not supported on this platform"),
    },
    firmwareUnread: tr(
      "The device's firmware version could not be read, so this build cannot check that its parameter mappings apply to your unit. Reconnect and try again.",
    ),
    liveReadIncomplete: (n: number): string =>
      `${n} setting${n === 1 ? "" : "s"} could not be read, so the device's state is not fully known. Live sync needs a complete read to start.`,
    liveFollowStopped: tr(
      "Device follow stopped while the session was starting, so a change made on the device would not reach the plan. Live sync was not started.",
    ),
    liveSyncStopped: tr(
      "Sending edits to the device stopped while the session was starting, so an edit would not reach the device. Live sync was not started.",
    ),
    followReadIncomplete: (n: number): string =>
      `${n} setting${n === 1 ? "" : "s"} could not be read back after a change on the device, so the plan no longer matches it. Fetch again to resync.`,
    clockUnread: (message: string): string =>
      `The device's sample rate and Follow USB state could not be read (${message}), so the plan's rate was not checked against the unit. Nothing was written.`,
    playbackUnread: (message: string): string =>
      `Whether the microSD recorder is playing or recording could not be read (${message}), and the device does not let its sample rate change during either. Nothing was written.`,
    rateDuringPlayback: (deviceRate: string, planRate: string): string =>
      `The device's sample rate cannot be changed from ${deviceRate} to ${planRate} while the microSD recorder is playing or paused. Stop the playback on the device, then write again. Nothing was written.`,
    rateDuringPlaybackLive: (deviceRate: string, planRate: string): string =>
      `The device's sample rate cannot be changed from ${deviceRate} to ${planRate} while the microSD recorder is playing or paused. Stop the playback on the device, then choose the rate again. Nothing was written.`,
    rateDuringRecording: (deviceRate: string, planRate: string): string =>
      `The device's sample rate cannot be changed from ${deviceRate} to ${planRate} while the microSD recorder is recording, paused or in record standby. Stop the recording or leave standby on the device, then write again. Nothing was written.`,
    rateDuringRecordingLive: (deviceRate: string, planRate: string): string =>
      `The device's sample rate cannot be changed from ${deviceRate} to ${planRate} while the microSD recorder is recording, paused or in record standby. Stop the recording or leave standby on the device, then choose the rate again. Nothing was written.`,
    // A settings file imported during Live sync that changes how the unit is clocked — its
    // sampling frequency or Follow USB — while the microSD recorder holds a file.
    settingsClockDuringPlayback: tr(
      "The settings file changes how the device is clocked, so it is not imported while the microSD recorder is playing or paused. Stop the playback on the device, then import the file again. Nothing was imported.",
    ),
    settingsClockDuringRecording: tr(
      "The settings file changes how the device is clocked, so it is not imported while the microSD recorder is recording, paused or in record standby. Stop the recording or leave standby on the device, then import the file again. Nothing was imported.",
    ),
    trackCountUnread: (message: string): string =>
      `The microSD recorder's Track Count could not be read (${message}), and a rate change can lower it for good. Nothing was written.`,
    followUsbWrite: (message: string, on = false): string =>
      `Follow USB could not be turned ${on ? "on" : "off"} (${message}). Nothing was written.`,
    unknownModel: (model: string): string => `Unknown model: ${model}`,
    modelMismatch: (device: string, ui: string): string =>
      `The connected device is ${device}, but ${ui} is selected. Open or switch to a plan for that model first.`,
    notPlanFile: tr("This is not a URX Router plan file"),
    urxf: {
      notUrxf: tr("This is not a URX settings file"),
      truncated: tr("The settings file is truncated or has an unexpected record"),
      badBlock: tr("The settings file's block structure is not readable"),
      badDescriptor: tr("The settings file describes a parameter this build cannot decode"),
      lengthMismatch: tr("The settings file's parameter table and values do not match (the file looks corrupt)"),
      noCurrent: tr("The settings file holds no current settings (only stored scenes)"),
    },
    missingModel: tr("The plan file has no modelId"),
    badPlanUrl: tr("The plan link is malformed (could not be decoded)"),
    planUrlUnsupported: tr(
      "This browser doesn't support compressed plan links — use a recent Chrome / Edge / Firefox, or Safari 16.4+",
    ),
    planVersionUnsupported: tr("This plan was saved by a newer version of URX Router — update the app to open it"),
  },
};

// A leaf that was added without dev() / fixed() / tr() widens to `string`, which is the
// only way `string extends T` holds — every marked leaf is either a literal or branded.
type UnmarkedLeaf<T> = T extends (...a: never[]) => unknown
  ? never
  : T extends string
    ? string extends T
      ? true
      : never
    : T extends readonly unknown[]
      ? UnmarkedLeaf<T[number]>
      : { [K in keyof T]: UnmarkedLeaf<T[K]> }[keyof T];

const _everyLeafIsMarked: UnmarkedLeaf<typeof en> extends never
  ? true
  : "an unmarked string leaf was added to en.ts — wrap it in dev(), fixed() or tr()" = true;
void _everyLeafIsMarked;

// The brand is dropped here, so a translation is an ordinary string; dev() / fixed() keep
// their literal type through the mapping, which is what pins those keys across catalogues.
type Unbrand<T> = T extends Translatable
  ? string
  : T extends (...a: never[]) => unknown
    ? T
    : T extends object
      ? { [K in keyof T]: Unbrand<T[K]> }
      : T;

export type Messages = Unbrand<typeof en>;

# Architecture

> 日本語版: [../ja/architecture.md](../ja/architecture.md)

## Purpose

The editor lets you plan and view audio routes for the YAMAHA URX22, URX44 and URX44V.
You can connect only the inputs and outputs that the selected model can route.
You can save a plan as JSON and export an image of the routing diagram.
In the desktop app, choose **Write to device** to send an open plan to the connected device.
If you want to send subsequent edits as you make them, turn on **Live sync** after writing.
Live sync starts by reading the device's settings into the plan.

## Tech stack and rationale

| Layer | Choice | Rationale |
| --- | --- | --- |
| Desktop shell | Tauri 2 | Ship Windows 11 / Apple silicon macOS from one source. Small binary. Hardware control is implemented natively in Rust |
| Frontend | TypeScript + Vite | The planning UI is pure frontend. It can be verified in a browser even without Rust |
| Rendering | Plain SVG | Draws the node-graph wiring. Keeps the no-runtime-dependency policy |
| Persistence | JSON | People can read the saved plan. The desktop app uses it to configure the device |

Hardware control is handled on the Tauri (Rust) side, and the UI and core (model / constraints /
plan) are kept shell-independent.

Node in the range `package.json` `engines` declares is required. That range is where the `engines` ranges
of the direct dependencies meet, together with the 21.2 the `?plan=` deep-link codec's
`CompressionStream("deflate-raw")` needs; `pnpm test node-engines` fails when the field and that
intersection differ, so a dependency update that narrows its range is red on its own pull request. The
Rust counterpart is `src-tauri/Cargo.toml`'s `rust-version`, held to the highest one the locked crates
declare by `cargo test --manifest-path src-tauri/Cargo.toml --test rust_version`
(`src-tauri/tests/rust_version.rs`). The matching browser floor is Safari 16.4+; `plan.ts` raises a typed
`planUrlUnsupported` error on older webviews instead of failing as a malformed link.

## Module structure

```mermaid
flowchart TD
  subgraph frontend[Frontend src/]
    main[main.ts<br/>bootstrap & wiring]
    subgraph models[models/ device definition]
      types[types.ts]
      build[build.ts<br/>model generation]
      reg[index.ts<br/>URX22/44/44V]
      seed[initial-state.ts<br/>new-plan defaults]
    end
    subgraph core[core/ logic]
      routing[routing.ts<br/>connection constraint engine]
      constraints[constraints.ts<br/>sample-rate limits]
      plan[plan.ts<br/>plan state + JSON]
      levels[levels.ts<br/>level_gain grid<br/>snap/step/position]
      storage[storage.ts<br/>save/load/PNG/PDF]
      platform[platform.ts<br/>Tauri bridge / fallbacks]
      meters[meters.ts<br/>live meters<br/>map/decode/store]
      midicore[midi/ external MIDI control<br/>message/mapping/controls/engine]
      settings[settings.ts<br/>user preferences store]
      scenescope[scene-scope.ts<br/>scene boundary on plan state]
    end
    subgraph ui[ui/ presentation]
      graphts[graph.ts<br/>SVG node graph<br/>theme-aware palette]
      inspector[inspector.ts<br/>selected-element editing]
      console[console.ts<br/>mixer-style level overview]
      midiui[midi.ts<br/>MIDI control panel]
      prefsui[prefs.ts<br/>Preferences modal]
    end
    subgraph i18n[i18n/ localization]
      cat[en.ts / ja.ts<br/>message catalogs]
      runtime["index.ts<br/>language state + t()"]
    end
  end
  subgraph shell[Tauri shell src-tauri/]
    rust[main.rs / lib.rs<br/>webview host<br/>dialog plugin + file IO<br/>hardware-control vd_* / MIDI midi_* commands<br/>idle-sleep hold set_keep_awake]
  end

  main --> models & core & ui & i18n
  ui --> core & i18n
  core --> models
  shell -. hosts .-> frontend
```

## Source layout

The diagram above is the shape. This is what each file is for and why it is that way; `AGENTS.md`
carries a one-line map of the same directories and points here.

- `src/models/` — device definitions. `build.ts` generates a `DeviceModel` (nodes + connection rules) from device
  parameters. `index.ts` registers URX22/44/44V. `defaultPlan` in `initial-state.ts` produces the initial values for
  a new plan (models captured from real hardware are seeded with factory defaults; data in `initial-urx44v.ts` /
  `initial-urx22.ts`) — see "Data model". `skill-export.ts` generates the data bundled with the
  `urx-routing-planner` skill ([repository-checks.md](repository-checks.md) "What no check covers: the skill's
  hand-written half")
- `src/core/` — `plan-history.ts` the reversible plan patch behind undo / redo (a **diff, not a snapshot**,
  keyed per top-level `NodeParams` key / per wire / per record entry: while Live sync is up a whole-plan
  restore would rewind a channel the operator just moved on the hardware and the next flush would write that
  stale value back, so an inverse patch only ever writes the keys the app authored. `unreadNodes` is
  excluded by name. The file is a second encoding of `Plan`, so `HISTORY_FIELDS` is a mapped type over
  `keyof Plan` and `plan-history.contract.test.ts` round-trips one real mutation per entry — a field that
  reaches the plan without reaching the differ is an edit the user cannot undo, silently. It also arbitrates
  the device-read merge: `entryInContext` narrows a contested nested group (comp / gate / eqBands / …) to
  its LEAVES — however deep they sit — so an app edit and a device edit to *different* fields of one group
  both survive. Depth is not a detail: `fxEffect.params` is a record inside a record, and a walk that stopped
  at the first one would make the whole map a single contested key, so an edit to a reverb time and the device's own
  room size would be the same key and the app would win both. The SSMCS bank's sections and eqBands, whose bands are
  objects inside an array, have the same shape. And
  `PlanWriteWitness` records **which keys the app wrote while a read was in flight**, so `readIntoPlan`
  drops those by authorship rather than by value — an edit that went A→B→A is indistinguishable from an
  untouched key otherwise, and the read's transient B would be enshrined) / `routing.ts` connection
  constraint engine / `constraints.ts` sample-rate-dependent feature limits (warnings + 176.4/192 kHz forces
  stereo CH EQ OFF, `channelEqUnavailable`, and takes the FX2 bus away entirely, `nodeRateDisabled` — one
  predicate for the graph's dimmed node, the CONSOLE strip that would otherwise offer a live fader into a
  bus the unit is not running, and every send column aimed at it). These are **UI-only**: the device accepts and holds writes to
  the "unavailable" params at 192 kHz, so the write set is never gated by rate — see "Sample rate
  and Follow USB". It also owns the insert-FX menu (`insertFxMenu` returns every option with its lock
  reason, `"rate" | "link" | "slot" | null`, so the inspector and the console are both defined over the one
  table. The inspector renders a locked option as disabled whatever the reason, so a new reason reaches it with
  no edit at all, while the console names each reason in a row and so needs a branch and a message of its own
  for each. A surface that only has to know THAT an entry is locked
  follows for free; one that says WHY does not. A caller rendering many menus at
  once passes in one `insertFxCensus` sweep instead of paying it per node). And Ducker bypass detection
  (`channelDuckerOn` = PRE-send notes, `duckerBypassWarnings` = pre-fader tap warnings for direct outs;
  microSD Rec intentionally excluded; `duckerBypassCandidates` is that warning's own predicate without the
  on-state, exported so the inspector's repaint footprint asks the tap question the card asks rather than a
  second copy of it), and what an analog output's MONO reads as (`outputMono` /
  `canPatchFromMonitor` — see "MONO on the analog outputs", which states rather than warns and says why)
  / `plan-validate.ts` the plan loader's single validation funnel,
  `planProblems` (split out of `constraints.ts`, which is rate limits and nothing else: a rate limit warns
  about a plan the app authored, these check a plan built ELSEWHERE — a file, a `?plan=` link, a generator).
  `routing.ts` cannot host them (the cycle constraints → translate → routing). It runs from `loadFromText`
  ALONE — a device readback and a `.urxf` import author a plan without it, deliberately — and its kinds
  are reported differently: an illegal wire refuses the document; a STEREO-linked pair whose two members
  disagree about their one insert effect refuses it too, since the unit keeps a single selector, bypass and
  engine for the pair and no state of it satisfies such a document (`insertFxPairProblems`, compared over the
  state a WRITE would leave rather than over what the document stores — `insertFxWireState` in `translate.ts`
  is that projection, and it sits in the emit path so the comparison and the write cannot drift apart);
  two holders of one Insert-FX engine whose effects lay it out differently are refused as well, since the unit
  runs the engine for the one written last (`insertFxLayoutProblems`; "Insert FX and the FX returns: through the
  control package"); an insert-FX slot collision with one layout only warns and
  offers to open it anyway (the offer is about the plan on screen when it was made: a plan replaced since
  takes the report down, and one edited since asks the discard confirm again); a stored value outside what the app can write is repaired before the document
  opens and reported on the status line, since nothing failed and nothing is being asked — bounded to the
  window, or DROPPED where there is nothing to bound: a leaf that is not a finite number (the window is
  shared across a channel's types and the DEFAULT is not), a `type` the channel's menu does not offer (a
  menu has no nearest member), and an `fxEffect` or its `params` that is not an object at all, which the
  sanitiser keeps and every reader below then treats as absent. On every node the model's factory values
  describe, a value whose kind is not the factory value's at that path is dropped the same way and the fill
  supplies the factory value — a value that is not a number where a number belongs, a group or a list where
  an on/off does, anything but a group where a group does (a number where an on/off belongs is converted
  instead, below). Every node-param leaf the write bounds is bounded the same way, to the value the write
  sends, by the one rule the write bounds it by (`nodeLeafRules` / `admitLeaf` in `translate.ts`) — an enum
  off its menu to the menu's default — and a leaf the write never sends at all, a filter type on one of the
  PEQ's two fixed-peaking bands, is dropped. One leaf is bounded tighter than the write sends it: A.Gain at
  a jack with HI-Z on, to +40 dB here as on every edit, where the write sends up to +70 dB at any HI-Z. A plan
  holding more has read it off a unit that holds it — the unit takes such a value over the control link and
  does not apply it — and Live sync records the unit's values through the write, so a write bounding it would
  take an edit to +40 dB as already sent. PAN/BAL on an unlinked pair is bounded to PAN here and by a write to
  the unit, while Live sync sends it as the plan holds it (`EmitOptions.asRead`): a plan holds BAL there only
  when it read it off a unit holding it, and a converge set off by another edit would otherwise write PAN over
  the unit's value. A bounded value is recorded as the fill's rather than the
  document's, so the write confirm names its strip when that value would move the unit, as it does for a
  value the fill supplied; a linked pair's copy below carries the record along with the value, so the
  record is the one of the value the write sends. A dropped parameter of an FX effect the channel does
  not ship with is one the fill cannot give back, since the factory values carry only the factory
  effect's parameters, so the load gives it the default the write would send for it, recorded the same
  way. That reaches the oscillator, which is scene-external: under the
  Scene-only device scope the write does not carry it, while the load still moves it and says so. A drop of
  the effect OBJECT is the one
  repair that changes what is sent, and in the safe direction — see "An FX channel the plan does not
  describe". The two actions are counted and said
  separately, since a value moved to the nearest one the app can send and a value removed are different
  events. A receiver the unit never leaves without a source that the document gives no wire — STREAMING —
  is completed the same way, with its default source, and said on the same line (`requiredSourceProblems`;
  see "A plan that names no STREAMING source"). A fixed send into a MIX or FX bus the document lists without a
  level — which the write sends at unity while the CONSOLE's send rack and the MIDI feedback read a send with no
  level as off; a main path into STEREO is the fader, which every reader takes at unity, and is left as written —
  is given that unity level the same way, recorded as the fill's so the write confirm names its strip when
  that level would move the unit, and said on the same line (`sendLevelProblems`). A STEREO-linked pair whose
  members disagree about a value the pair holds once — a node param `pairSharesNodeKey` calls shared, as the
  fill completes it, or a pair of sends' level, on/off and PRE/POST, and the pan in BAL — has the primary's
  values copied onto the secondary the same way, the copy the unit makes when a pair is linked and the one
  `mirrorLinkedPair` makes on an edit, and is said on the same line (`linkedPairProblems`). A document naming
  only the primary is that repair too, and a valid shape: the secondary takes the primary's values rather
  than its own factory ones. The insert effect stays the refusal's. A send into a MIX bus
  whose Pan Link is on that carries a pan other than its source's own is set to the source's value the same
  way and said on the same line, reading the pair as its copy leaves it, since in BAL the copy moves the
  balance the send is held at (`linkedSendPanProblems`; see "Reset chains, and what a converge round sends"). A COMP whose
  1-knob is on and whose attack, release or Auto Makeup is not the value the knob gives it — switching the knob on sets
  all three on the unit, and nothing on the unit moves them while it stays on — has them set to the knob's values the
  same way and said on the same line, reading a key the document leaves out as the factory value the fill gives it and
  the pair as its copy leaves it (`compOneKnobProblems`; channel-tuning.md "COMP"). An M.B.Comp whose
  1-knob is on and whose Attacks, Bypasses, Release, crossovers or Out Gain are not the type's own values —
  the switch sets them on the unit, and nothing on the unit moves them while it stays on — has them set to
  those values the same way and said on the same line, reading each the way the write would send it
  (`mbcOneKnobProblems`; known-issues.md "While the Multi-Band Compressor's 1-knob is on, its values are the
  unit's"). An on/off written as a
  number — a leaf the model's factory values hold as a boolean, at the same path on the same node — is
  converted to the on/off the write sends, off for 0 and on for any other number, and said on the same
  line (`booleanParamProblems`). It comes first, and every other check reads the document as it leaves it,
  so `panLink: 1` is a linked MIX to the send-pan check and `stereoLink: 1` a linked pair to the insert-FX
  pair check, as both are to the write. A repair after it can move a converted value again — +48V converted
  to on is turned off on a channel whose HI-Z is on — so the line says how many were converted, not which
  way. The repairs are applied in that order by `applyLoadRepairs`, and `prepareLoadedPlan` follows them with
  the completion from the model's factory values and the rate rule; `loadFromText` and
  `scripts/plan-tool.test.mjs` both call it, so the load's order is written in one place. `isRefusal` and
  `needsDecision` are the two predicates that split
  them, one seat each / `plan.ts` plan state + JSON + the `?plan=` deep-link codec (deflate-compressed
  `"z"` format; legacy uncompressed links must keep decoding) / `levels.ts` the device's discrete level_gain
  grid (`LEVEL_STEPS_DB`, the canonical list of settable dB values, plus position/snap/step helpers. Every
  level the APP authors snaps to this grid — inspector, CONSOLE and external MIDI alike, with the steps laid
  out at even spacing — while a level the app RECEIVES does not: a device readback divides the raw value by
  100, and a JSON / `?plan=` / `.urxf` load only checks that it is finite, so the plan says what the unit or
  the file actually holds rather than the nearest name this grid has for it) / `storage.ts` save/load/image
  export (PNG/PDF; PDF via home-grown FlateDecode) / `platform.ts` runtime bridge between Tauri IPC and the
  browser / `package-transport.ts` the control package's `Transport` (urx-device's `packages/control`,
  imported as `@urx/device-control`, linked from `vendor/urx-device` and built into its `dist/` by
  `pnpm build:common`, which every build, dev and test script runs first): each request goes to the shell's `vd_package_request` and resolves with the K34 record
  the shell built, which urx-device's operation context validates and then adopts (`vd_package_adopt`); a
  result it cannot adopt ends the connection (`vd_package_fail_delivery`, `vd_package_terminate`). Writes pass
  the page's own holds first, as `vdSet` does, and a write the shell held for Console Lock resolves once the
  page has handed on the fetch that carries the announcement. The transport records that the lock stopped the
  write — its own hold, or the shell's — when it stops, and the refusal is worded from that record (`refusedForLock`),
  so an unlock that arrives before it is worded leaves it the lock's refusal and the session goes on. A subscription is the page's parameter
  subscription (`vdParamsSubscribe`), which the package's Console Lock guard registers for a write outside a
  session (see "Console Lock"); the page holds one per connection, so a live session's own is never replaced by
  one. `package-records.fixture.json` is every record shape the shell
  builds, generated by the shell's own test (`UPDATE_PACKAGE_RECORDS=1 cargo test`) and validated by
  `package-transport.test.ts` with urx-device's validators / `meters.ts` live level meters (per-model node id → broker meter address tables
  (`NODE_TAPS_URX22` / `NODE_TAPS_URX44`), dBFS decoding, latest-value store; the gain-reduction meters live
  in their own table with their own decode (`grAddr(kind, node)` / `decodeGrDb`) because a reduction is not
  a level and `tapsFor` doubles as the CONSOLE meter-point selector's contract; the two idle values are
  two distinct states (one for a processor not engaged, and OVER for one engaged with nothing to reduce) and a GR
  figure excludes any makeup gain; for the CONSOLE view. `tapsFor`/`tapFor`/`hasMeter`/`defaultTapKey` take
  an optional `modelId` and silently fall back to the URX44 table without it, so every resolution site must
  pass `getModel().id`) / `eq-response.ts` the 4-band PEQ's frequency response as the unit produces it (RBJ biquads with
  the three corrections the unit's response requires: its Q is twice the biquad Q, pass filters ignore Q, a
  shelf's nominal frequency is its −3 dB-from-plateau point from 6 dB of gain up; pinned against the device sweeps in
  `eq-response.test.ts`) / `env.ts` build-time flags (`DEMO`: demo builds hide save/image export and instead
  show share-URL / plan-JSON download buttons) / `settings.ts` user preferences (the Preferences modal's
  backing store: one validated localStorage record `urx-settings`, loaded lazily so the `?reset` clear runs
  first) / `scene-scope.ts` the URX scene boundary in plan terms (capture/apply/strip for scene-scoped
  fetch/save; the write-side mirror is the `sceneExternal` flags in `control/params.ts`, and
  `scene-scope.test.ts` pins the two encodings together) / `geq.ts` the Flex12GEQ an output bus can run instead of its 4-band
  PEQ: its values, and the edits the unit makes to them on its own — a narrower GEQ Limit pulls the bands in, turning the
  GEQ Link on copies a side, at most twelve bands leave 0 dB, a switch of the EQ Type puts the 4band PEQ and EQ 1-knob back
  to their factory values and turns the EQ and both sides' [GEQ] on and a MIX's GEQ Link off, and above 48 kHz the bus goes back to 4band PEQ — so an edit
  here leaves the plan where the unit would be after the same operation. Gain and Limit edits use the shared exact
  grid rounding, with midpoint ties going to the lower value before linked-side updates and the twelve-band check
  / `input-lock.ts` the +48V / HI-Z rule every surface reads (turning
  one on while the other is on is refused, and A.Gain stops at +40 dB while HI-Z is on — known-issues.md
  "The unit lets +48V and HI-Z be on together; the app does not"). The two paths that reach the plan
  without being an edit ask it about the STATE they would create rather than the key they move —
  `phantomHiZNewlyBothOn`, which subtracts what the plan already holds so a device read's both-on channel
  stays as it is: applying a history entry (`ui/history.ts`'s `patchBlocked` hook) and writing the whole
  plan, which stops before the link is opened. An ON taken while a device read is in flight was taken from a
  plan that had not heard what the unit holds, so the rule is asked twice more against the unit itself:
  where the read lands (`readRefusedSwitches`, applied by `readIntoPlan` to every read — the ON and the keys
  the same edit carried go back to the unit's values, and `PlanHistory.retract` takes the edit out of the
  undo stack), and per command where a live flush or a converge round sends (`onExcludedBy`, against the
  snapshot and the unit's announcements in `live.ts` — and, just before an ON goes out, against a read of the
  other switch through the control package, which the broker answers with a change from the moment the unit
  announces it, ahead of the announcement reaching the app; a value no switch holds fails that read and ends the
  session, and a +48V ON on a jack with no HI-Z asks nothing — and against the round's own read in `client.ts`). A
  live session's read also asks what the session knows (`SwitchSession`): an ON its flush already sent is
  on the unit and is not refused, and an ON the flush held back that the read's own value replaced is
  refused all the same (`unsentRefusedSwitches`). The flush holds the +40 dB A.Gain a held HI-Z ON lowered
  with it (`carrierOf`), and its converge leaves a switch the unit announced it turned on at its panel, with
  the other one on that channel, to the follow read that announcement scheduled. A read's status line leads
  its count with the ONs it refused, and a later read's line keeps leading with them while the line it replaces
  still does (`setFollowedStatus` and `ledBy` in `main.ts`) — the full read device follow runs once a burst goes
  quiet lands there, while the next burst and a send say only what they did. Whatever an operation wrote on the
  line — an outcome, a refusal, a rate change with what it took off the plan (an insert, a bus's Flex12GEQ) —
  leads every sync and follow line in front of those notes, until anything else takes the line: during Live sync
  an edit's own send and the read the unit's answer brings report a moment later, and would replace it before it
  could be read / `stereo-side.ts` the side each stereo channel shows (L until switched): which jack's input stage
  the CONSOLE strip, the Inspector and a bound MIDI control show and edit, and which side's polarity the one
  Ф inverts. UI state rather than plan state — not saved, not undoable, not in a `?plan=` link — reset on
  a model switch, and DOM-free so `core/midi` reads it. Both views' switches reach it through one funnel in
  `main.ts` (`switchSide`)
  - `src/core/midi/` — external MIDI control (desktop only). `message.ts` decode/encode of CC/note/pitch
    bend / `mapping.ts` free-mapping model (address, takeover mode absolute/pickup) + persistence validation
    / `controls.ts` catalog of fixed control ids (`node/param[@scope]`) for every CONSOLE control **and
    every parameter the channel tuning screens edit** — normalized (0..1) get/set snapping to the same grids
    those surfaces use (a tuning-screen value takes its grid from the same `DynField` table its slider is
    built from; which route each side takes to it, and where the two part, is channel-tuning.md "MIDI
    assignment"). The id's third component is a
    **scope**: a send-target bus (`@bus.mix1`) or a
    processor / band (`@gate`, `@comp`, `@eq.low`) — a node has one fader but three thresholds, and a band
    is a scope rather than a cursor because a mapping has to work with the screen closed. Device locks
    reject writes (FIXED bus send level / pan / tap, rate-restricted stereo CH EQ, COMP's device-driven
    values under 1-knob, EQ band values under 1-knob, the Q/gain a filter type does not read); a send pan under Pan Link
    moves its source's own PAN / BAL, as on the unit's SEND TO screen; +48V and HI-Z
    each refuse turning on while the other is on (`refuses`, reported rather than dropped); the enum
    selectors (knee / filter type / 1-knob type) carry no control / `engine.ts` incoming-message application
    (14-bit CC pairs; toggles have a per-mapping button behavior named after the sender's button type =
    "Momentary" (edge) / "Toggle" (state), state meaning the value is the state directly, for Stream
    Deck-style alternating 127/0 senders), an incoming message is refused, before any receive bookkeeping so
    the refusal consumes no state, while a device read or a file flow holds the plan or a destructive
    round-trip run holds the unit (the operator-started latches — deliberately not a modal, not a live
    flush's refetch await, and not learn),
    reported to the status line once per gated window rather than once per message; MIDI-learn state
    machine, feedback (diff against a sent cache + 300 ms echo suppression while receiving + a one-shot
    receive-side echo guard on every 7-bit address, toggles and continuous controls alike, the plain-CC
    halves a 14-bit emission lands on included); several mappings sharing one address form a gang (`byKey`) — one
    physical control drives every member (incoming messages fan out to all), while the gang's HEAD owns
    feedback/echo/pickup (`headOf`: the first learned member the current plan can resolve, not simply the
    first learned one, so a mapping for a processor this node no longer holds does not take the role and
    silence the rest). A gang decides every member's target from the state BEFORE the message
    and only then writes them, because applying one member can move another's control (a linked pair's
    mirror); it writes a control its catalogue entry says is GOVERNED by another before that other one, so a
    1-knob taking values over does not arrive first; and it retries what a lock refused, which is how the
    same order serves a lock being released. What that settles is narrow and worth stating as such: where one member's write
    moves another's control, the learn order does not decide which of them wins. Members a MIRROR keeps equal are ONE
    decision rather than several, taken at the pair primary and WITHIN one address — an incoming CC
    matches its own 7-bit address and the 14-bit pair it carries a half of — a controller under 32 is
    that pair's MSB and one from 32 to 63 its LSB, and learn builds a pair from exactly that span — so
    one message reaches two
    gangs at once and a member on the other one must not decide for this one. In BAL that is every
    control on the pair, since the mirror replaces the partner's node params and every send, while PAN carries
    across the insert effect alone — written in turn they would be two, and a mirror
    settles on whichever went last, so a pair that starts at different values (a plan can hold one, and it
    loads without complaint) would end wherever the learn order put it. A member that decided to do NOTHING keeps its group's seat, since a
    gang may mix edge and state deliberately and a release one member ignores is not the other's to
    act on. What the order still decides is PICKUP,
    and that is the head's own design rather than an oversight: engagement is the head's to own, so a pickup
    gang whose members sit at different values crosses over on the head's value
  - `src/core/control/` — live device control (vd protocol). Writes and Live sync are always enabled on
    desktop; the round-trip diagnostics in `selftest.ts` require experimental mode ("Preferences", Experimental features), as Compare with
    device, the `.urxf` import, the SIM view and the link statistics readout do
    - `comp-ratio.ts` the shared ratio stops in display units, with the plan's finite INF value and ratio
      formatting; `dyn-time-stops.ts` the shared GATE / COMP / DUCKER time stops converted to milliseconds.
      Their rounding uses the package's exact decimal comparison, with a tie going to the lower stop
      (channel-tuning.md "Ratio stops where the unit's control stops" and "Time values stop where the unit's controls stop") /
      `vd.ts` value encoding / `translate.ts` plan→commands (**one device address yields exactly one
      command**: an insert effect's parameters live in one engine array per effect family with no channel
      axis, so two nodes holding the same family emit the same addresses — `collapseSharedAddrs` keeps the
      LAST, at its own position, because a type selector repopulates the array it binds and a hoisted
      survivor would be erased by the later owner's selector. It runs BEFORE the scope filter so the scene
      subset stays `all.filter(pred)`, and the dropped owners are stamped on the survivor as `shadowed` so
      the salvage is spoken on three surfaces rather than made in silence — see "One device address, more
      than one owner". `planToCommandsUncollapsed` exists only for the contract test that pins which
      families share an address; nothing that talks to a device may use it) / `readback.ts` device→plan, run
      through `readIntoPlan` — a read works on a private clone of the plan and merges back with the
      `plan-history` differ (device truth first, the edits made while it was in flight over the top), so a
      whole-node assign cannot overwrite a gesture made inside a window hundreds of milliseconds to tens of
      seconds wide. **A single-input receiver's source is arbitrated per RECEIVER rather than per wire**
      (`sourceChoiceHoldKeys`, handed to `readIntoPlan`'s `hold` by the follow read, the Fetch and the
      Live-sync start alike): such a receiver takes one choice — one wire, or the two channels of a MONO IN
      pair on an output patch (`isSingleInput` with `monoPairsInto`) — while the rest of the merge arbitrates
      one wire at a time, and a replacing drop names the removal of the wire it took the place of and the
      addition of its own. Per wire, the removal is the operator's and leaves the patch with them, and the
      read's own source into the same receiver has nothing left to stop it landing beside theirs: both then
      stand, the emit sends the first of them (the one nobody chose), and the document a save writes is one
      the loader refuses (`singleInput`). So where an edit funnel authored any wire into such a receiver while
      the read was in flight, the read writes nothing about WHICH wires go into it — additions and removals
      alike, since taking a removal on its own leaves a mono pair half drawn. The receiver is then exactly as
      the operator left it, which is a state `canConnect` passed. What the read established stays in
      `deviceView`, which is what the next outgoing diff measures from, so a session writes the operator's
      choice to the unit: a Live-sync start schedules that flush itself for any edit made while its read ran
      — those had no session to flush through — and the reconciles reach the same send-back through
      `reapplyHeld`. What a read kept is reported by which hold kept it (`heldByHold`): a source is the
      operator's own gesture kept against the unit, an insert FX is the unit's own change undone, and a
      count alone tells them apart for neither — the status line names each with its own count, and a
      Fetch's report lists the device values the plan kept its own answer to beside the edits that stand.
      One read is not device truth throughout: Live sync's
      `sideEffect` refetch hands over the writes the flush just made (`settle.ts` `PendingWrites`) and
      `writeOverlay` answers those addresses
      from **what the unit announced** for them, since the unit does not answer a GET for a write that early
      — every other read path hands over nothing, and names are the one class the overlay never answers for:
      `readPass` skips them entirely while `pending` is present, for the reason given under `settle.ts`
      below. The layout heads (each FX channel's EFFECT TYPE, each insert-FX selector) are read off the unit
      even when announced: the family read checks its head a second time behind the values it lays out, and
      an answer from the announcement would make that check a constant / `settle.ts` the post-write settle: **a write is acked
      before its value is readable**, and the boundary is that write's own device notify, independent of the
      parameter's class. The answer is **the value the device announced, never the value we sent** — an acked write the
      unit silently discarded is indistinguishable from one it took, so answering from the send would record
      our value as device truth with no diff left to retry; a quantised or clamped write therefore needs no
      case of its own, and an address the unit said nothing about is simply read. `follow.ts` registers its
      subscription as the notify source and feeds it every notify **before** the echo and intercept filters
      (the answer to our own write IS an echo). Marks are **per address** (a misattribution is
      self-correcting either way, so the mark buys one fewer spurious reconcile rather than the merge's
      correctness). Two ways the wait ends: an address the snapshot held a DIFFERENT value for must be
      announced and ends at its own notify; one the snapshot held NO entry for may be a no-op that never
      announces and can only end at the bound. Only `mustSettle` — the addresses inside the read's own scope
      — holds it open; a changed write OUTSIDE it that stayed silent is reported at the bound to the notify
      source, and `follow.ts` arms its existing idle full reconcile (class (b) must not, or a legitimate
      silence orders an ~800-read sweep). A flush with NEITHER epilogue — the ordinary edit, which issues no read
      at all — gets the same report through a **watch without a wait**: there is nothing to hold open, and
      without it the everyday fader, mute or pan would be the one write nothing checks. **An address's
      outstanding obligations merge FORWARD**: the unit announces the value it ended up holding and says
      nothing about what a write passed through, so a run of writes to one address — a drag, which flushes
      more often than an announcement comes back — is answered by ONE notify carrying the last of them. The
      newest obligation is the one judged and the ones it superseded are discharged by it; judged against an
      announcement each, every move of a drag but the last reports as a write that went nowhere and arms a
      sweep of its own. Merging reaches the OUTSTANDING ones and no further — once a write has been judged,
      the next write to that address is owed an announcement of its own. **Which of them a notify answers is
      settled by its VALUE, not by the overlap**: the same single notify is produced when the earlier write
      was announced normally and the later one was acked and silently discarded, and there the later write
      really is lost. So an obligation carries what its write sent, a notify discharges the newest obligation
      it can be the answer to plus every obligation older than that, and one it matches nothing in is left
      standing. **A rename is judged on its TEXT for the same reason** — a name notify carries its text beside
      a numeric 0, so an obligation judged on the number would let any rename answer for any other write on
      that address, and would put that 0 into a numeric read's answer. Every caller that hands over pending
      writes hands the values with them, the refetch's settle included; without them that path judges by
      overlap alone and takes the reading that is wrong exactly when a write was discarded. **A rename is watched too, whatever epilogue its flush
      takes** — neither covers names, since a converge re-reads numeric commands and the refetch is the one
      caller that skips them, and a dropped rename leaves no diff for a later flush because the plan and the
      name snapshot have both moved on. Nothing is withdrawn from the handle: the last announcement wins,
      so an address the operator moved on the board comes back carrying THEIR value. `sendConverging`'s
      INTER-ROUND wait stays blind **deliberately** — a round sends whole groups the read diff never named
      (the converge heads' reset latency: "A write is not readable when it is acked") — but its SEED read takes
      the same `PendingWrites` handle and waits the flush's writes out (the wait ends at the device's own notify,
      so the bound is the fallback and not the price). The NAME path is fixed by not reading at all: `readPass` skips names
      whenever `pending` is present, because a name is written on the string path and enters no write ledger, so
      the overlay has
      nothing to answer from and a settle could only spend its bound — and a rename read back inside its own
      window goes into the plan and `nameSnapshot` together, leaving no diff to retry. See "A write is
      not readable when it is acked" / `params.ts` catalog of confirmed parameters — confirmed on the unit
      itself, by writing a value and reading the result back (`AGENTS.md` "Conventions"). A descriptor lies: the
      parameters the unit's own UI drives are frequently different ones, and some emit no notify at all when the
      front panel moves them (D.Gain, the FX / insert-FX engine arrays), so a dump can look complete and still be
      describing something the app must not write
    - `preferred-numbers.ts` the ISO 3 (Renard) grade tables R40 and R20, and the lookup that reads one.
      The unit's frequency tables step in these rather than in octave divisions, and the two catalogues
      below both index them — one seat, because two copies disagree in float
      (a 1.0-based mantissa multiplies up to 112.00000000000001 where the grade is 112, and the crossover
      screen would then print "112.0 Hz" for a frequency the unit shows as "112")
    - `fx-effect.ts` catalog of FX-channel effects (Rev-X/Rev.R3/Mono Delay/Ping Pong) — slot addressing of
      the type selector + parameter arrays, and raw↔display encoding. The two filter tables are R20 (REV-X)
      and R40 (Rev.R3 / delay) at their own offsets, and each family is PRINTED at its own precision: FX1
      an integer below 1 kHz, FX2 three significant figures throughout, both three at or above 1 kHz.
      Every delay time (Mono / Ping Pong, Initial / ER-Rev Delay) prints to 0.1 ms across its range, and
      the REV-X Reverb Time to three significant figures
    - `insert-fx-effect.ts` effect parameter catalog for insert FX (Guitar Amp Classics/Pitch
      Fix/Compander-H/S/Multi-Band Comp) — reads/writes the engine arrays bound by the selector (Guitar
      / Pitch / Compander / output) via slot addressing; raw↔display uses values calibrated
      against the device LCD (Compander reuses the existing COMP-family encodings; MBC/Pitch/Guitar have
      dedicated tables and enums for SP Type/Amp Type/Scale etc.)
    - `urxf.ts` reader for the unit's microSD settings file (`.urxf`, written by SETUP > SAVE) — two-level
      endianness (BE record/descriptor headers, LE block headers and values), a frameless D block walked
      only by its own F table, and an x axis stored flattened onto consecutive ids. The `#END` record carries
      no extra block or body and ends the file, and a numeric element is 1, 2 or 4 bytes wide, an array of no
      elements included; a file that breaks either is refused. It exposes a chunk as a
      `ParamSource`, so `readback.ts` runs its existing device→plan inverse against a file
      (`applySourceState`) instead of a second inverse — the source travels as a parameter, so a file import
      and a device follow reconcile cannot cross. A sample rate the unit does not run at is refused like a
      parameter the file does not carry: the plan keeps its rate, and a live import asks nothing about it.
      The recorder's Track Count is taken only with a rate the unit runs at and within that rate's ceiling.
      During Live sync an import is an edit the session writes to the unit. **Read-only**
      (writing back is untested against the unit's scene memory) and gated behind experimental mode
    - `device-setup.ts` the unit's SETUP > GENERAL settings (brightness / auto power off / date-time formats
      + time zone / language / HDMI + USB Main / the 16 User Defined Knobs assignments) — catalogued in
      `params.ts` under the **`planExternal`** flag (the contract test derives "never emitted" from it): no
      `translate.ts` emit, no `readback.ts` group, one read or write each through the control package in the
      Follow USB shape (see "Device controls, integration and panel selection: through the control package").
      Read on open, edited locally, applied as a diff (`ui/device-setup.ts`, Device menu).
      `device-settings.ts` names the control package's setting of each of the unit's addresses outside the
      mixer — SETUP, the clock, Console Lock, Software Integration, HOME's [Sends] destination, the LCD
      selection — and reads a value the unit announced at one with the package's codec
      (`refusedAnnouncement`). `timezones.ts` holds
      the unit's 154-entry city list — fixed data, **not strictly alphabetical**, sorting it shifts every
      index from 76 on
    - `firmware.ts` validated System firmware version gate (matches against `SUPPORTED_SYSTEM_FIRMWARE` and
      warns before read/write/live-sync on a version mismatch; an empty version skips the check)
    - `lcd-selection.ts` the unit's LCD selection: the element each value names — a mono channel, a stereo
      channel with the side it shows (2 × the stereo position, plus 1 for R), an FX channel, STEREO, STREAMING or
      a MIX bus — and `LcdEchoes`, which tells the unit's answer to the app's own write from a selection made on
      the panel. `main.ts` reads the selection at a Live-sync start, takes its notifies through the follow
      `intercept`, writes it from `switchSide` and from a strip selected on the SIM view, and gives it to the
      SIM view's LCD
    - `device-write.ts` the one funnel every parameter write goes through (`sendCommands`, Live sync's flush): a
      command the control package owns (`VdCommand.setting`: the input stage and the basic channel controls, a
      channel's processing, the sends and the bus controls, the Insert FX and the FX returns, the outputs, the
      oscillator and the device controls, "The basic channel controls: through the control package", "A
      channel's processing: through the control package", "Sends and the bus controls: through the control
      package", "Insert FX and the FX returns: through the control package", "Outputs and monitoring: through the
      control package", "The oscillator and the meters: through the control package" and "Device controls,
      integration and panel selection: through the control package") is written with the package's
      `writeSetting` over the shell's transport after the page's own holds, its failure worded and marked as
      `vdSet`'s; every other goes out as `vdSet`. The self-test's write-back goes through it too, and a channel's
      name, a bus's the package writes and the SSMCS Sweet Spot preset go through `deviceWriteName` beside it (a
      MIX's name as `vdSetStr`), a User Defined Knob's three strings through `deviceWriteKnob`. `device-read.ts`
      is the read beside it: the readback, the converge's reading of a command's address (`readAddressOf`) and
      the rate settle's reading of the microSD recorder ("The recorder's state and Track Count: through the
      control package") read a package setting from the unit with the package's `readSetting` (a channel's name, a bus's at its
      first address and the preset as text with `deviceReadText`), its failure worded as `vdGet`'s, while the
      readback's overlays and a settings file answer what they hold.
      `package-setting.ts` is the setting a command carries and the package's codec for the raw value
      kept beside it, which a settings file's raw reading is decoded with: the package's own decoder, and
      an encoder from the setting's rule checked against it
    - `effect-setting.ts` maps the shared Insert-FX and FX-return selectors and parameter slots to the plan.
      Stored raw values use `storedValueDecoder`, without traffic, including the Room Size already held for
      REV-X Reverb Time. Plan encoding and planning use the shared rules without performing the live write's
      prerequisite reads; `effect-setting.test.ts` checks them against `readSetting` and `dryRunSetting`
    - `input-targets.ts` the control package's targets for the router's nodes: the numbered jack of a
      MIC/LINE input node's side and the source token of a digital input source node, for the input stage,
      and the channel number of a mixer channel node, for the channel controls. The plan keeps the values on
      those nodes; the package addresses them by jack, token and channel number
    - `name-clock.ts` one ordering for the names the unit announces and the names a read asks for, so Live
      sync's capture can tell at an address which came last
    - `sends-target.ts` HOME's [Sends] destination, the destination the unit's side menu shows: the
      packed encode / decode (STEREO, FX 1, FX 2, MIX 1, MIX 2) and its read and write.
      `encodeSendsTarget` answers nothing for FX 2 above 96 kHz, a value the unit takes over the link
      although its own list does not offer it there. In experimental mode, where the SIM view shows
      it, `main.ts` reads it at a Live-sync start, takes its notifies through the follow `intercept`, reads
      it again 1 s after the unit announces a rate above 96 kHz — the unit moves FX 2 to FX 1 then and
      announces nothing — and writes the destination the SIM view's LCD chooses
    - `daw-integration.ts` SETUP > Software Integration: whether a compatible DAW holds the unit (read
      only) and Post Fader Send for FX (MIX 1 or MIX 2 for each FX bus), with
      their read and write. In experimental mode `main.ts` reads all three at a Live-sync start, takes their
      notifies through the follow `intercept`, and writes a send the SIM view's LCD picks while a DAW holds the
      unit
    - `recall-safe.ts` SCENE > [Recall Safe] (System 1.5): each row's [Safe] (read only — the unit takes none
      from the link) and its selection of parameters, one bit field per column laid out by the kind of row,
      with their read and write through the control package and the LCD's paths. The address of each row is `recallSafeRows` in
      `translate.ts`, where the URX44 guess is registered. In experimental mode `main.ts` reads every row
      at a Live-sync start, takes their notifies through the follow `intercept` (an answer to its own write
      told apart with `CueEchoes`), and writes a selection the SIM view's LCD makes, one write per row a press
      changed
    - `cue.ts` the unit's [CUE] flags, held outside the plan for the live session (see "CUE" under "What
      the app models, and what it leaves to the unit"): `CueSet` applies the unit's rules to every change
      from either side, `CueEchoes` tells the unit's answer to the app's own write from a press on the panel,
      `readCues` reads every flag, and `writeCueFlag` writes one and resolves once the unit has announced it. The address of each strip's flag is
      `cueAddrs` in `translate.ts`, where the URX44 guess is registered. The unit's [CUE Mode] (System 1.5)
      rides with them: `CueSet.mode` holds it and applies the Last CUE rule, `readCueMode` and `writeCueMode`
      read and switch it at `CUE_MODE_ADDR`
    - `console-lock.ts` the unit's Console Lock and the watch a write outside a session takes for it, the
      control package's guard (the write hold itself is `platform.ts`'s `holdDeviceWrites`; see "Console Lock")
    - `link-stats.ts` the link ledger (it owns its own session policy — the opening line, the per-minute
      interval, the warn-once latch — behind `begin`/`end`, as `LiveSync` and `DeviceFollow` do, so the
      timer's lifetime and `startedAt` cannot be kept in step by hand and drift) — what one session asked of
      the broker (commands, subscription replacements, registration frames, whole-device reads) and what the
      broker failed to answer (deadlines, the current stall run). Counted in the Rust worker's
      `LinkCounters` except the full reads, which are a decision this side makes; appended as JSONL to the
      app log directory a line a minute (path from the bundle identifier, so `tauri dev` and the installed
      app share ONE file — hence the `build` / `version` stamp on every line; rotated at 2 MiB keeping one
      generation, so the record is bounded at ~4 MiB and nothing in the app deletes it), which is the
      **point** — a link problem can need reading after the app is gone, so a reading that lives only on
      screen is missing exactly when it is wanted. Latency, queue
      depth and feed rates are deliberately NOT in it: they measure how the link feels from this side, and a
      broker can answer promptly right up to the moment it stops answering. The share of notifies the
      address filter drops is excluded for a stronger reason — an address nobody moves emits nothing however
      many times it is registered, so a registration accumulating at the broker is invisible in
      the inbound stream and that figure cannot measure what it appears to. `LINK_BAR_KEYS` /
      `LINK_LEDGER_KEYS` are exported as unions so `linkstats.spec.ts`'s expectation tables are `Record<…>`
      over them and a field added without an assertion fails `pnpm typecheck:e2e`. The app version on each
      line is handed to `LinkLedgerTracker` by `src/main.ts`, since no file under `src/core/` imports
      `package.json`: Vite resolves that import, but an E2E spec that imports the core module loads it through
      Node's ESM loader, which fails with `needs an import attribute of "type: json"` while the spec file is
      loading, so the run ends before its cases start. The import lives in `src/main.ts` and
      `src/ui/prefs.ts`. See "The link ledger"
    - `client.ts` write sequence + dry-run + `readClockState`/`setFollowUsb` (the pre-write Follow USB
      + rate check; Follow USB is deliberately outside the plan, and the rate written after it waits for its
      announcement, `FollowUsbHold`) + `diffPlan`/`diffNames` (device vs plan
      diff for write) + `sendConverging` (send the diff, re-read, re-send what still differs — but what a
      round SENDS is `roundCommands`, not the diff: a `VdCommand.group` is a **reset chain**, where writing
      one member makes the device discard the ones emitted after it, so a round re-sends every member of a
      group any differing command belongs to. Emit order alone covers a whole send and not a partial
      re-send: without the group, the EQ 1-knob's ON → TYPE → LEVEL chain would consume one round per link and
      run out — see "Reset chains, and what a converge round sends"; `translate.test.ts` pins which
      `sideEffect` heads carry a group and which are knowingly left without one) +
      `comparePlan`/`compareNames`/`formatCompareReport` (the read-only "Compare with device" —
      experimental, writes nothing; reads every param and shows a full per-parameter log + compared count +
      elapsed time, so an instant "matches" is verifiable, not trusted) / `selftest.ts` round-trip
      diagnostics (a failing pass keeps its **converge trace** — what each round sent, in order, how long it
      took, and what the re-read found — because a residual names the end state and cannot say whether the
      parameter was ever re-sent; a restore that leaves anything different is itemized address by address,
      under the label `restore`, with a converge trace of its own; the report is offered for saving whenever the run found anything, and the
      headless `--self-test` launch logs it in chunks instead. `UNVERIFIED_MAPPINGS` in `translate.ts` registers
      each guess beside the addresses that decide it, which is what lets the self-test return a verdict per guess
      (`unverified[]`, which `summarizeVerdicts` tallies as confirmed / round-tripped / refuted / untestable)
      instead of one pass. That is the instrument for a claim that acquires a "provided that" (`AGENTS.md`
      "Conventions"): the rule that only confirmed parameters are written fires before an implementation and
      cannot catch one, because there the second item arrives as a subordinate clause inside the answer to the
      first ("the URX22 stereo fader block holds, provided its instance follows stereo-pair position"). The
      private notes hold how each question is measured and what the readings were) / `prepare.ts` audit-prep writer
      (`--prepare-modified` launch flag, no UI exposure): captures the device, spreads every writable plan
      scalar to a distinctive in-range value, and writes it (tolerant send: a write the unit refused is
      passed over, any other failure ends the run; no restore; the sample rate stays as captured and is not
      written, since Follow USB on or a busy recorder stops that write before it is sent) so a scene
      SAVE/RECALL audit can save and diff the result; shares the `floorSilent` silence contract with
      `selftest.ts`. What a device scene stores vs not — and which excluded settings URX Router still
      preserves — is documented in `docs/{en,ja}/known-issues.md`
    - `live.ts` immediate device reflection of edits (snapshot diff, debounce; builds the address→node index
      alongside the snapshot and exposes it as `lookup`. One `capture`: the snapshot's SHAPE comes from the
      live plan — which addresses exist, and so what is registered for notifies — and its VALUES from the
      private copy the readback ran against, so an edit made during a read is neither overwritten nor
      recorded as a value the device was given, and an address the plan only just grew is left out entirely
      so the next diff sends it. The flush translates ONCE and then awaits per command, while the snapshot
      it diffs against keeps moving under it — the follow side writes into it from inside those awaits
      (`noteDirect`, `capture`) — so both bump a `snapshotEpoch` and a flush that sees it move re-takes the
      translate for its remaining VALUES only: the order is the flush's own and binds meaning, and an
      address that grew mid-flush is a pending app edit whose `markChanged` already scheduled the trailing
      flush. Without it the loop would send the value the plan has stopped holding — the device's own previous one
      — back over a knob still being turned. Names are held in a SECOND snapshot, `nameSnapshot`, with an echo
      test and a note of its own (`isEchoName` / `noteDirectName`): the numeric snapshot has no entry for a
      name, so asking it would read the app's own rename as a device-side change and bounce it back)
    - `follow.ts` board follow of device-side operations (subscribes to param notify → classifies via
      `live.lookup`: direct = node-local scalars (`follow: "direct"` in `params.ts`) applied with
      `applyDirect` without readback; scoped = readback of the owning node only via `applyNodeState`;
      unknown params or more than 3 controls escalate to a full readback; a safety full readback runs when
      idle. A rename is a fourth path, taken after the echo gate and before the numeric filters. **`isEcho`
      answers for both paths** — the host dispatches it on `valueStr`, because the numeric and name snapshots
      are separate maps and neither can answer for the other. One gate rather than two, and the unit makes
      that matter: it announces every name write it accepts, so the operator's own rename in the app comes
      back as an echo, and counting that echo as a followed change would arm a full reconcile — whose reflect
      calls `planHistory.reset()` — after every rename. Past the gate, `applyName` answers with the owning
      node, which keeps a rename a direct follow (one repaint, no readback), or undefined for a string notify
      on an address that is not a name, which falls through to the unknown-address path)
- `src/ui/` — `graph.ts` SVG node graph (studio-rack styling, dark/light themes; `refresh()` re-adopts the
  plan-backed view state — the shelved and note-collapse sets plus the unread provenance, via
  `adoptPlanState`, shared with the constructor and `setModel` — and re-validates the selection through the
  one `selectionIsStale` predicate, because a caller cannot tell which of those a given in-place mutation
  moved and the sets are write-back caches (`commitHidden` pushes `hidden` into the plan, so a stale one
  resurrects an undone hide); unlike `setModel` it keeps the viewport. `labelOf` is public so every status
  line that names a node prints what the canvas prints) / `graph-text.ts` the board's text measurement,
  split out of it: how wide a string renders in monospace cells, how a note wraps to the panel's budget, and
  how far a label shrinks to clear the header button. None of it needs an element, and the cases that decide
  it — a fullwidth token wider than the whole budget, a codepoint above the BMP, a paragraph of blank lines,
  a clip whose last line is all wide glyphs — are trivial to state as arguments and awkward to produce by
  typing into a textarea / `history.ts` undo / redo (`Ctrl/Cmd+Z`,
  `Ctrl/Cmd+Shift+Z`, `Ctrl/Cmd+Y`): gesture boundaries, the keyboard predicate, and the apply sequence over
  `core/plan-history.ts`. One entry runs from the first edit to the first boundary
  (`pointerup`/`pointercancel`/a window `blur`/a mouse move with no button held a macrotask later, so a `click`-handler edit lands inside it — and the next
  `pointerdown` lands that commit first, or a late macrotask merges two clicks; a stepping-key `keyup`
  outside a text field and `focusout`, both committed **at once**, since nothing is dispatched after them on
  the gesture's behalf and deferring lets an autorepeat outrun the macrotask; a re-arming 300 ms idle
  matching the MIDI engine's `RECENT_MS`, armed only for edits with no boundary of their own — suppressed
  while a pointer is down and while a text field has focus, whose `focusout` is the boundary) and **the diff
  is taken at the commit, not at the edit** — several funnels mutate the plan further after calling
  `markChanged()`. A refusal is decided **before the open entry is closed**, not merely before it is
  consumed: committing under a device read would freeze that read's own writes into the entry, and the retry
  the refusal invites would push them back at the unit. Refused while a device read holds the plan — the
  operator's fetch / Live-sync start, and equally device follow's two reconciles and Live sync's 1-knob
  refetch, and EVERY silent-address park a flush takes — the one in front of its head writes, the one in
  front of a D.Gain it has not sent and the one in front of its converge, each under its own condition, so a given
  flush has 0 to 3 of them — which are
  tracked by membership in the in-flight set rather than by a flag because the families overlap; a converge
  ROUND is not one of them, since it reads the whole write scope but writes nothing back into the plan, which
  makes the parks the only part of a converging flush that refuses a press — or while a file flow does, while a *drag* (a press that has moved — a press
  alone cannot gate it, since a wire is selected by a script-dispatched `pointerdown` with no matching
  `pointerup`) is in progress, with a modal open (except the channel tuning screen, the one that edits the
  plan), and for a `sampleRate` patch while the rate is locked — any device action but a live session that takes
  the rate (the whole device in scope, Follow USB off), which asks instead (see the undo refusals below) — (refused WHOLE — a partial undo would put the plan in a
  state no gesture produced and `reflectHistory`'s `markChanged()` would push it at the unit — so the
  wording is chosen by `touch.fields.size === 1`: an entry that moved something else too says the whole step
  is held back, since naming only the rate leaves the collateral edits refused in silence. It is a deferral,
  not a discard: the refusal runs on a peeked entry before `take()`, and `deactivateLive` does not reset the
  history), and for a patch whose RESULT the host refuses (`patchBlocked` — the +48V / HI-Z exclusion,
  a wiring the unit cannot hold and, while Live sync is up, an HPF frequency the control link cannot take
  or an output's L and R held apart differently from now (`app/undo-refusal.ts`), asked of the state the patch would leave rather
  than of the keys it carries; `peekUndo` answers with the
  patch that would land, which is the entry's inverse). A text field / textarea / `contenteditable` keeps the chord (no `preventDefault`) — on
  macOS the page receives `Cmd+Z` even with a native Edit menu installed, and `preventDefault` is what
  suppresses WebKit's own field undo. `menu(kind)` is the macOS Edit menu's entry point and delegates to
  that field's own undo (`document.execCommand`, which works in WKWebView) so the menu cannot mean
  something different from the chord; `notifyDepth` reports the depth only on a real transition, since
  `note()` fires per edit and each report crosses IPC to a native menu item / `keys.ts` who owns a
  keystroke: `ownsNativeUndo` (the text-surface allowlist both undo paths share) and `isChord` (asked by
  anything acting on a bare modifier — the Shift tracker behind fine mode must not latch on the Shift of
  `Cmd+Shift+Z`, and listing today's chords at each such site is what makes the next chord a bug in a file
  its author never opened) / `edit-menu.ts` the frontend half of the macOS Edit menu (routes a click into
  the history, pushes the items' enabled state and labels; the menu lives outside the document so neither
  follows from a re-render, and it self-registers its own `onLangChange`) / `inspector.ts` selected-element
  editor (a bus with a section of its own is picked out by comparing `node.id` inline where that section is
  built; no helper stands in for the comparison), with the layers a rendered panel cannot check split out
  of it: `inspector-format.ts` the value
  formatters and slider-position mappings (the exact display strings — which `glyph.ts` splits on the
  infinity glyph and the E2E specs assert verbatim — pinned without rendering a panel),
  `inspector-sections.ts` the persisted section folds, keyed by section kind rather than per node so the
  preference is the same on every node (a section with an ON-state default clears its override when the
  value is toggled, so it goes back to auto-collapsing when off, while a user fold persists; the store is
  resettable because clearing `localStorage` alone is not enough — its cache is loaded once and re-persisted
  on every write), `send-fields.ts` which per-send controls a wire shows and what a wire with none of them
  says instead (decided entirely by the routing rules and the destination bus's params, ordered as the
  device's SEND TO screen reads it; no DOM, and the note comes back as a catalog key so the module stays
  language-independent like `core/*`), `input-share.ts` which other channels read the jack or source a
  channel shows — the one answer the panel's share line and the CONSOLE gain knob's tooltip both print — and
  `insert-fx-model.ts` the insert-FX value model — which stored raw
  an engine slot reads, how an edit re-keys it, and what has to happen to the outgoing effect's values
  before the selector names another family, which is the step a rendered-DOM assertion passes straight over
  (the bare slot key) / `console.ts` CONSOLE view (mixer-style level overview. Switched via the
  GRAPH/CONSOLE tabs; an
  alternate view of the same plan; fader/MUTE/EQ edits go through `markChanged` for the same live sync as
  the graph; per-strip SENDS rack; a scribble power LED toggles each node master (channel ON / bus master ON /
  osc.on) with the off-state dimmed via the shared `isNodeInactive`; live meters only during Live sync, ~10
  Hz) / `glyph.ts` wraps the `∞` glyph in a `.glyph-inf` span to compensate the reduced x-height of mono
  fonts (shared by console readouts and inspector values), and hands a screen reader the spoken form of a
  name, a status line, a hint line or a tooltip / `spoken-mark.ts` which marks are announced by a reading
  of their own, with no imports so the E2E fixture asks the app's own question / `dropzone.ts` drag & drop onto the window (two
  paths: the shell's `tauri://drag-*` events carrying real paths on desktop, taken only for the main window,
  DOM drag events carrying `File` objects in a browser; DOM handlers registered only outside Tauri so a drop
  is never handled twice; a drop behind the first-run consent is not taken) / `toolbar-edge.ts` marks the
  toolbar (`overflow-end`) while its content runs past the right edge, which the stylesheet fades into the bar /
  `consent.ts` first-launch consent gate (fullscreen inert modal, disclaimer text, persisted in
  `localStorage`, declining exits the app; desktop only) / `load-report.ts` copyable report modal for plan
  load failures (`?plan=` decode failures, routing validation failures) / `rate-choice.ts` three-way modal
  for the write path's sample-rate settle (write at the device's rate / turn Follow USB off and write the
  plan's / cancel) / `error-box.ts` where a failure goes when the dialog it was routed to could not be
  raised at all — the shell's own dialog command can reject, and the status line cannot hold it (one
  transient slot, holding what the run achieved and taken by whatever the app reports next) — and where a
  Live sync drop goes ("Aborting on failure" says why). Messages
  QUEUE, since a shell that cannot raise one dialog is unlikely to raise the next, and it sits on a rung
  of its own ABOVE the decision gates: the failure arrived while something else was open, so a shared rung
  would put it behind that (style.css, the overlay ladder) / `licenses.ts` third-party license modal (parses the bundled cargo-about page with
  DOMParser and renders it as app DOM — a collapsed family index whose header rows unfold their license
  texts, text nodes only, released on close; no iframe, since WKWebView subframe scrollbars are a separate
  broken code path; File menu, desktop only) / `midi.ts` MIDI orchestration (Device menu → opens the MIDI
  control **window**; owns the ports, the engine, the learn state and the per-model persistence under
  `urx-midi`; wires the arming hooks and the feedback into `markChanged`/follow application). The panel
  itself is a separate OS window — `midi.html` + `src/midi-window.ts`, a second Vite entry dropped from the
  demo build, which does nothing but hand `ui/midi-window-app.ts` its host element (that module holds the
  state and the relay; `ui/midi-window-view.ts` is the state → DOM half, so both are drivable without a
  window) — which is a **view**: it renders a pushed state and reports intents (`ui/midi-protocol.ts`),
  because a MIDI input port delivers its bursts to the window that opened it and only the main window has a
  plan. Both directions are Tauri Channels through one Rust relay (`src-tauri/src/midiwin.rs`), so the
  second window needs no capability beyond the relay pair: `capabilities/midi-window.json` grants the two relay
  commands and, of core, only the devtools hotkey a debug build injects — no event emit or listen, so a script
  in it cannot raise an event the main window listens for. It raises itself when learn turns ON and deliberately NOT
  when a binding lands — on macOS a click on a window that is not active does not reach the
  webview (`accept_first_mouse` defaults to false), so raising per binding would make every following assignment
  two clicks; gang members render contiguously below their head with a Linked tag, and the Behavior column's
  vocabularies are printed as a key under the table — for the vocabularies the list actually uses, since a
  native dropdown cannot annotate its own options and a hover-revealed card is an affordance nobody finds; the
  vocabularies share one name column through `subgrid`, so their notes start on one left edge /
  `midi-learn.ts` the one MIDI-learn treatment and arming path, shared by the CONSOLE strips and the channel
  tuning screens (target ring, armed pulse, mapped dot — plus the bound address as a tooltip at all times,
  since the MIDI window can sit behind the app and a dot says only "assigned", never to what) /
  `keyprobe.ts` keyboard measurement harness, **dev builds only** (F2 IME record / F3-F4 an inspector
  repaint pulse through the app's gated path and through the ungated rebuild — the two arms of the IME
  measurement, whose keys avoid F6-F10 because **Kotoeri consumes those during a composition** / F6 blur /
  F7 chord log reporting `defaultPrevented` / F8 make + focus a probe text input / F9-F10
  `document.execCommand("undo"/"redo")`, every reading printed to the status bar). It exists because the
  questions that only the real desktop webview can answer — does a chord reach the page, does WebKit's field
  undo fire, what does a native menu click do — otherwise need pointer coordinates synthesized into a window
  other windows overlap, which lands clicks in the wrong app. Published as `window.__urxKeyProbe` under
  `import.meta.env.DEV`, statically dropped from a production build (guarded in `ci.yml` beside
  `__urxConsole`), bindings pinned by `keyprobe.test.ts`; installed from `main.ts` **after** the app's own
  keydown handler, which is what lets the chord log report whether the app claimed the chord /
  `param-watch.ts` the parameter watch, **dev builds only**: a wall-clock record of a few parameters the app
  does not write — one that only the watch reads, and three the SIM view reads as well — kept while Live sync
  is up and published as `window.__urxParamWatch`
  ([The parameter watch (dev builds)](#the-parameter-watch-dev-builds)) / `trace-sink.ts` the JSONL trace file
  `midi-probe.ts` and the parameter watch both write through: records batched behind a timer, flushed on
  `pagehide`, and the file given up for good — the queue cleared — on the first batch the shell refuses, which
  each instrument's `report()` prints / `dom.ts`
  shared DOM helpers — the builder `el`, `onOff` / `sliderRow` (the ON/OFF pair and the labelled range row
  every settings surface prints, so a hand-built one cannot silently drop the wheel-step contract),
  `onWheelStep` (a wheel notch steps by the wheel-step preference's detent count; reused by the SENDS/main
  faders, head knobs and inspector sliders), `popTop` (popover vertical flip calculation, used by the
  console popovers) the `settings*` row builders (the label-left/control-right `prefs-row` idiom shared by
  the Preferences and Device setup modals — the inspector stays out, its controls wrap `paramBlock`) and
  `wireDismiss` (capture-phase outside-press + Escape dismissal, shared by the Preferences modal, the Device
  setup modal, the licenses modal and the channel tuning screen; the three decision-gate modals — consent /
  load report / rate choice — deliberately stay off it) / `fine.ts` fine-tuning mode (hold Shift, or latch
  via the fineLatch preference; mirrors the device's push-and-turn fine grids on the verified params only —
  EQ band gain / COMP gain 0.1 dB, STREAMING TIME 0.02 ms — by toggling the `.fine-mode` root class and
  swapping `input[data-fine-step]` steps; faders/sends have no device fine mode and keep the
  `LEVEL_STEPS_DB` grid) / `dyn-screen.ts` the channel tuning screens (a per-node modal on the Preferences
  shell, one host for every processor chosen per open: the parameters beside the meter taps that show what
  they do. **The host knows nothing about which processor it is showing** — a `DynProcessor` resolves what a
  node has (`bind` → fields + meter lanes), reads and writes its own corner of the plan (`read`/`patch`),
  and arranges its display column out of the parts the host offers (`display` over `parts.lanes()` /
  `parts.plot()`). It owns the session's one meter subscription while open, so the console is told to release and
  regain it. `dyn-gate.ts` / `dyn-comp.ts` / `dyn-eq.ts` / `dyn-ducker.ts` / `dyn-ssmcs.ts` / `insert-fx-screen.ts` /
  `fx-effect-screen.ts` are the
  descriptors — DUCKER is
  the one whose node is not the node it tunes, since a ducker hangs under a stereo channel keyed by a wire
  from somewhere else, so its lanes are gathered from three places instead of read off the node the screen
  opened on — and `dyn-ssmcs.ts` the one that is three faces of one bank rather than one processor, moved between from
  the bar over the display without closing. `dyn-geq.ts` is an output bus's Flex12GEQ: its display column is the
  thirty-one band gains as vertical faders (`parts.faders()`, which the host lays out from the bound fields when a
  binding asks for a rack), one side at a time from the bar, and a band's move that leaves or reaches 0 dB re-locks
  the rack in place against the twelve-band rule rather than rebuilding it under the pointer. `insert-fx-screen.ts` is the one that stands for several effects
  rather than one: what it shows is the insert effect the node HOLDS, which is a plan value another surface
  changes, so it resolves the family on every call and a device follow re-binds the same modal instead of
  closing one screen and opening another. It carries no EFFECT TYPE row deliberately — a selector write refills
  the bound engine array with that type's defaults and is not reversible (`core/control/insert-fx-effect.ts`) —
  and its fields name an engine SLOT rather than a parameter, since those values live in `insertFxParams` keyed
  by family and slot. It shows every family the app edits at all — nothing is edited in the inspector,
  so a value cannot be authored on two surfaces — and a family whose state the flat catalogue does not carry
  supplies its own rows beside the catalogue's: Pitch Fix its Key, Scale and note mask, and the multi-band
  compressor the 1-knob pair the app reads and never writes. `fx-effect-screen.ts` is the second of that kind and stands for the three parameter
  families an FX channel's effect can take (Rev-X on FX1, Rev.R3 on FX2, the two delays on both), resolved from
  the EFFECT TYPE the plan holds. It carries no EFFECT TYPE row for the same reason INS FX does not, and its
  fields name the PLAN KEY rather than a family and a slot: the two delay types are one family and put their
  time on one slot, differing only in the range they accept, so that spelling would name two parameters with
  one key — while the catalogue's own keys already carry a family name exactly where two families collide and
  share one where the parameter really is one. Its display is a lane rack alone: neither reverb's decay nor a
  delay's repeats is derivable from the values (the algorithms are the unit's, and the frequency a Hi Ratio
  acts from is not a parameter at all), so a curve there would be an invention. Its two lanes are the effect's
  own input and output — the mono FX send sum arriving, and the stereo tap immediately after the effect and
  before the fader — so the shared Input / Output captions are literally true on it; the channel's post-fader
  level belongs to the CONSOLE strip, and the fader is not this screen's. `dyn-chan.ts` the binding the
  MONO IN channel-strip processors share, `dyn-plot.ts` the dB×dB transfer plot they draw, `dyn-freq-plot.ts`
  the frequency×gain plot the two EQs draw, and
  `dyn-registry.ts` the one place that knows which processors exist.
  Every screen that draws a response shows it and its lane rack at once — the threshold is dragged as a fader
  cap on the input meter, the two sharing one coordinate — and a band is selected by pressing its marker on the
  response rather than from a bar. INS FX draws one only where the response IS defined by the parameters — the
  companders' transfer, and the multi-band compressor's per-band curves — whose MAIN face swaps those axes for
  frequency against band make-up, the way the SSMCS strip's side-chain segment does. A guitar amp's frequency response
  and a pitch tracker are not derivable from the parameters and the unit meters neither, so those faces are a
  lane rack alone; `DynPlotProcessor` keeps `plotGeo` / `drawAxes` / `drawCurve` required together wherever one
  of them is supplied, and the descriptor's own `display` decides per family whether the column carries a plot
  at all. The EQ's filter model is `core/eq-response.ts` (the unit's Q is twice the biquad Q,
  pass filters ignore Q, a shelf's nominal frequency is its −3 dB-from-plateau point from 6 dB of gain up).
  **Every plot draws
  its curve at the true value and the host clips it to the plot area** — the `drawAxes` / `drawCurve` split
  exists to enforce that: clamping a value onto the axis draws a horizontal bar along the edge, i.e. a
  response the processor does not have (an annotation *of* a value may still be clamped, deliberately, so it
  stays readable). See `docs/{en,ja}/channel-tuning.md`) / `device-setup.ts` the Device setup modal (Device
  menu, desktop only: reads the unit's SETUP > GENERAL settings on open, batches edits, applies the diff;
  rows for a page the model lacks render locked with a model tag) / `prefs.ts` Preferences modal (toolbar
  gear, every build: language + theme (kept off the toolbar; they keep their own stores `urx-lang` /
  `urx-theme`, read before settings load) + device read/write scope + plan-file save scope + update check +
  warning visibility + wheel step + fine style + the idle-sleep hold (taken only while Live sync is up, and
  stored only once the OS agreed) + export scale/background + recent plans; rows needing the desktop shell
  render locked with a "Desktop app only" tag, and changing the device scope during Live sync starts the session again (the control holds still while a session starts) — see
  "Preferences") / `link-stats.ts` the link ledger's face: **two of the ledger's rows** (`Link up` /
  `No answer`) at the right end of the status bar and the full ledger on click, live while a session is up
  and **only in experimental mode**. The bar is a subset held to it by
  `LINK_BAR_KEYS satisfies readonly LinkLedgerKey[]`, printing the panel's labels and the one `ledgerValue`
  — a shorter vocabulary of its own would leave nothing saying that a `cmd` on the bar and the panel's `Sent`
  are one number — the counters and the log run in every desktop build, since a record that only exists when the
  operator remembered a flag records nothing. The status bar is therefore a row (`.statusbar-row`) holding the
  message (`#statusbar`, which `setStatus` writes) and this readout beside it. Introduces no colour: the only
  cell that may change is the no-answer one, since a broker that stopped answering is the only state on the row
  that asks for something to be done / `trace-probe.ts` the read-only probe over the module state the race harness cannot otherwise reach — the plan-key write ledger (who
  wrote which key) and the live snapshot's contents — built into the `VITE_TRACE=1` bundle only; the ledger reuses
  `plan-history`'s differ rather than a second encoding (live-race-harness.md "Observables")
- `src/core/sim-map.ts` + `src/ui/sim-view.ts` — the SIM view: the table from the LCD simulator's paths to the
  plan, and the view that mounts the simulator over it (see "SIM view (the unit's LCD)"). The table is assembled
  from `sim-map-processors.ts` (the processors), `sim-map-routing.ts` (routing and setup) and `sim-map-geq.ts` (an
  output bus's EQ Type and Flex12GEQ), on the shapes and
  helpers in `sim-map-base.ts`. `sim-map-setup.ts` maps the simulator's SETUP > GENERAL paths onto the unit's own
  settings, which the unit holds outside the plan, and `sim-map-scene.ts` its scene pointers onto the unit's current
  scene and SCENE LIST cursor. `sim-locks.ts` names the controls the view holds shut and the
  reason each gives.
- `src/app/` — the parts of the app entry that are not wiring, lifted out of `main.ts` so each can be
  driven without booting the whole application. `view-state.ts` the UI state that persists per browser
  profile rather than per plan (the model and rate the app reopens on, the view, the label source, the
  off-send declutter, the per-model shelf, and the `?reset` clear that has to run before anything else
  reads storage) — every reader answers a default rather than throwing, because a throw out of module init
  takes the app with it / `node-param-effects.ts` which repaint a node-parameter edit earns. It is a pure
  function of the patch and the previous values, and the distinction it holds is **relayout versus in
  place**: a toggle changes which controls the inspector shows and must re-render, a value slider must not,
  since a re-render replaces the element under the pointer and the drag ends there. The panel is therefore a
  SNAPSHOT of the plan between re-renders, and a control whose write depends on another value — the Hi-Z
  switch, which carries A.Gain down to its cap in the same edit — reads that value out of the plan when it is
  pressed rather than out of the snapshot, which holds the gain as it was before every slide since
  / `flow-latch.ts` the two
  re-entry guards and the difference between them — `singleFlight` is a silent rapid-repeat guard on one
  handler, while `FileFlowLatch` is shared across every plan / settings entry point and **reports** a
  refusal caused by a device read (the operator's click went unanswered) while staying silent for a second
  file flow (its own dialog is already on screen) /
  `param-source.ts` where each of a plan's parameter values came from — the fill records `load` /
  `default` as it goes, an edit records `manual` — the engine slots an effect selection seeds with
  the type's defaults excepted, which are `default` — and a settled read or a landed write records
  `device` for everything they reached. A scene-scoped document's values it did not carry take the
  record of the plan on screen they were copied off, but for a value the load repaired. Transient,
  and never serialized: the document holds state, not a record of how it was operated /
  `unauthored-writes.ts` which of a write's changes the operator never chose. The plan is dense — the
  loader completes a document from the model's factory values — so a write carries keys nobody set, and
  this names the strips they are on by re-emitting the plan with those keys blanked: an address that
  survives that emit is one an authored key asks for. `load` counts as authored (the document named the
  value); `default` and `device` do not. A wire's params are asked the same way — a send level the load
  completed is `default`, and a fixed send the document left out, which the install seeds, carries no
  record — with the wire's own record standing for a param nothing recorded separately. A routing selector is named only for a wire the app completed —
  the load, or a Fetch / Live-sync start that found the unit on NONE (see "A plan that names no STREAMING
  source") /
  `undo-refusal.ts` why an undo / redo entry is held back, judged on the plan it would leave: +48V and HI-Z
  both on for a channel, an input that takes one source left with two, STREAMING left with none, or —
  while Live sync is up — an HPF frequency outside the 40 … 120 Hz the control link writes or an output's
  L and R held apart differently from now. The
  states it refuses are ones no surface produces, so a case reaches them by handing it that plan /
  `fx-reseed.ts` which EFFECT TYPE defaults an Inspector selection put in the plan the park in front of that
  type's write leaves standing, and when that record is spent or dropped (see "What the app models, and what it
  leaves to the unit") / `link-state-change.ts` whether a device read moved which pairs are STEREO-linked, which
  is what decides between the follow reflect's two branches — the fine-grained one repaints the nodes a read
  named and the heart tie belongs to the pair, so only the full one draws it

- `src-tauri/` — Rust shell. Webview host + tauri-plugin-dialog + file IO commands
  (`read_text_file`/`read_binary_file`/`write_text_file`/`write_binary_file`; `third_party_licenses` reads
  the cargo-about notice bundled via `bundle.resources`, shown from File → "Third-party licenses") + device
  control commands (`vd_connect/vd_set/vd_get/vd_set_str/vd_get_str/vd_disconnect`; meter subscription
  `vd_meters_subscribe/vd_meters_unsubscribe`, device-side change subscription
  `vd_params_subscribe/vd_params_unsubscribe`, the dev build's parameter watch `vd_probe_subscribe` (a second
  parameter subscription beside that one; dev binaries only), and link-loss events `vd_watch_link` are
  delivered over Tauri Channels; `vd_link_stats` reads the session ledger straight off atomics rather than queueing a `Cmd`, so a
  reading taken during an ~800 command sweep reports now instead of reporting the sweep's start;
  `append_link_log` appends one JSONL line to the app log directory and `append_midi_log` a batch of them
  to the MIDI trace beside it and `append_watch_log` to the parameter watch's file (dev binaries only — both
  refuse outright otherwise); headless launch actions: `self_test_requested` and `prepare_modified_requested` answer
  for `--self-test` and `--prepare-modified`, each taken once per process, and `launch_model_requested` for the
  model `--model` names for them, and the page runs either only at a start
  with experimental mode on — the Preferences row, the one way into the mode, which the shell does not read) + the control package's requests (`vd/package.rs`, `PackageLink`: `vd_package_request` submits one request
  of the page's operation owner on the session's connection beside the worker's, through the same Console Lock
  gate for a write, and answers its K34 record; its result keeps the connection's single wire slot until
  `vd_package_adopt`, so the worker's own requests wait behind it; an open ticket's request and reply are one record,
  so a resend Tauri makes after the page could not read a reply is answered from it and reaches the unit no second
  time; the page sends with every call — a request, an adoption, a report, a terminate, a cancel, a finish — the
  oldest ticket it may still name and the oldest owner it has not finished, and the shell keeps no record below
  either; an operation's calls go to the connection it was made on, and the last of them may be lost or never answered, so
  whenever the floors move a check is due half a second later: unless a call to the connection the page follows has
  carried them and been answered, that connection is sent the floors alone (`vd_package_floors`), round after round,
  answered or not, until it says it has them: settled tickets and finished owners above them are kept as
  ranges of numbers, a request on a ticket or of an owner the page is done with is rejected and sends nothing, and a
  report or terminate that arrives ahead of its request leaves the ticket ended; a ticket below the floor the shell
  still holds unsettled is one the page gave up, which ends the connection with its slot, and so does a result that
  holds the slot for the request deadline (3 s) with neither an adoption nor a report, ended by a thread of the link's
  own, so a page gone quiet stops the worker's requests no longer than one of them waits for its response; where that
  thread cannot start, every package request is refused unsent; `vd_package_cancel` / `vd_package_finish` stop
  and release an owner;
  `vd_package_fail_delivery` / `vd_package_terminate` end the connection for a result still holding the slot, and
  the session's link watch and every later command report that end as `control-worker-gone`, since the close
  records none on the connection; letting a session go tears the link down first, starting the connection's close
  outside the worker's queue while a package request is on its way or holds the slot, and a result that completes
  after it lets its slot go) + **the session teardown** (one epilogue
  every way out lands on, the transport's `Connection::close`: unregister every address the session may still
  have registered, then shut the socket down and wait for the connection's threads, within one teardown budget —
  a replaced connection, an explicit disconnect, a dropped channel, a link that has already ended and the
  app's quit all leave the same way; the app is `build`+`run` rather than `run` so a `RunEvent::Exit`
  handler can call `vd::shutdown_blocking`, which WAITS, bounded, for those frames to reach the wire.) + the MIDI
  control window and the relay between it and the main window (`midiwin.rs`: `open_midi_window` — async on
  purpose, since building a webview from a blocking command deadlocks on Windows — `close_midi_window`,
  `focus_midi_window`, `pin_midi_window`, `midi_window_open`, and four Channel relay commands; the main window's
  destruction closes it, and its own closing drops learn mode) + where each window was and whether it is
  still on a display (`winfit.rs` + `tauri-plugin-window-state`, with the files on disk read and written in
  `winstate.rs`; see "Window geometry") + the lock that lets one instance of the app run at a time
  (`instance.rs`; see "One running instance") + MIDI bridge commands
  (`midi_list_inputs/outputs`; `midi_open_input` delivers received bursts over a Tauri Channel;
  `midi_close_input`; `midi_open_output/midi_close_output`; `midi_send`; `midi_open_ports` answers which
  ports are open, since a native close cannot be reported to the page it happens to. Uses midir;
  synchronous commands since they only touch local OS APIs) + the idle-sleep hold (`set_keep_awake`, `keepawake.rs`: IOKit power
  assertions on macOS / a power request on Windows, both process-scoped and released by the `Hold`'s `Drop`;
  the bindings come from `core-foundation` / `windows-sys`, already in each platform's tree, and only
  IOKit's `IOPMAssertion*` is declared by hand) + the macOS Edit menu's app-owned Undo / Redo (`build_menu`
  rebuilds `Menu::default()` and swaps only the predefined pair, located by their own text; a click is
  emitted on `menu://edit` and the frontend routes it, and `set_edit_menu_state`/`set_edit_menu_labels` push
  the enabled state and the localized labels. Tauri's predefined `undo:` items reach AppKit, never the page
  — a click runs WebKit's field undo on the last edited field even after focus has left it, silently
  changing the plan — and they cannot be enabled/disabled at runtime, so replacing them is the only way to
  make the menu agree with the chord. macOS only; no other platform installs a menu). The installer's
  consent page is `bundle.licenseFile` (`LICENSE.txt` = disclaimer + trademarks + MIT); exiting on
  consent-gate rejection requires the `process:allow-exit` permission. `build.rs` is the crate's build
  script, and it declares the app's own command set (`tauri_build::try_build` with `AppManifest::commands`) —
  which is what gives each app command a permission the capability files can grant. A new command therefore
  takes three edits: `generate_handler!` in `lib.rs`, the list in `build.rs`, and an `allow-<command>` grant
  in the capability of the window that may call it (`capabilities/default.json`, or `midi-window.json`);
  `every_app_command_is_declared_and_granted_to_the_window_that_may_call_it` in `lib.rs` fails when one is
  missing, and the header of `build.rs` carries why the list exists. It is also what turns `tauri.conf.json`
  and `capabilities/*.json` into the code `tauri::generate_context!` expands to, so a capability added to the
  configuration reaches the binary through it rather than through any Rust under `src/`


## Data model

- **DeviceModel** — an immutable per-model device definition. It holds `nodes` (inputs / channels /
  buses / outputs / duckers), `rules` (legal paths = `RoutingRule[]`), `channelPairs` (the MONO IN
  pairs — CH1/2 and CH3/4, CH1/2 alone on the URX22: the channels that share one input source, and the
  pairs a USB output takes as two wires), and `requiredSources` (the receivers that always hold exactly
  one source, each with the source a plan naming none is given — STREAMING and its STEREO; see "A plan
  that names no STREAMING source"). `models/build.ts` generates it from per-model
  parameters. A node may *ride on* a parent via `attachTo` (a ducker on its channel, the microSD Rec
  slots on their header), drawn hung just below it ([below](#hung-nodes-ducker-microsd-rec-slots)).
- **Plan** — the mutable state the user creates. It holds `modelId`, node positions (`positions`),
  connections (`connections`, a wire into an output carrying `lanes` where the output's two halves are held
  apart — [An output's halves held apart](#an-outputs-halves-held-apart)), per-connection parameters (level /
  pan / pre-post, etc.),
  node name overrides (`nodeNames`, the device's CH SETTING name — read and written over the string
  IPC for the same nodes that carry a color; an empty name falls back to the model's default label.
  An empty name is never sent — Live sync stops sending a name the moment its field is emptied and
  resumes with the next name it holds, the unit keeping the last one sent, and Device > Write says
  which names are empty and not sent instead of reporting a match. The load gives every nameable node a
  document leaves unnamed — no entry, or an empty one — its factory name, recorded as the fill's, so
  the write confirm names the strip when that name would move the unit: `completeNodeNames`).
  The toolbar's labels toggle chooses whether the canvas shows the planner's fixed labels ("CH 1",
  the default) or these device names ("ch 1"); model mode ignores `nodeNames` entirely),
  node color overrides
  (`nodeColors`, the device CH SETTING color, drawn as a thin top accent cap; the picker offers the
  device's fixed palette and its Off — the plan's `"off"`, written as palette index 10 — so a chosen
  color is read and written 1:1 to hardware — input channels, MIX, STEREO, FX and STREAMING. On URX22,
  CH 3/4, CH 5/6, CH 7/8 and CH 9/10 each carry their own color, independently of CH 1 and CH 2. A plan
  holds one of those eleven values or none (`isPlanColor`): the load drops any other string and says
  so, and gives every colorable node a document leaves without a color its factory color, recorded as
  the fill's so the write confirm names the strip when that color would move the unit
  (`nodeColorProblems`, `completeNodeColors`); the CH SETTING **Icon**, a sibling of name and color, is
  intentionally not modeled — every node kind exposes it, but its value is a bare glyph id that
  would have to be calibrated against the unit's screen first), hidden nodes (`hidden`),
  and per-node notes (`notes`) with their minimized state (`noteCollapsed`). It serializes to JSON.
  These fields are also the unit of undo: `core/plan-history.ts` diffs them into a reversible patch
  ([below](#undo--redo)). The transient `unreadNodes` provenance is excluded, being neither serialized
  nor reachable through an edit.
  A new plan comes from `defaultPlan(modelId)` in `models/initial-state.ts`, which seeds every model
  with a factory initial state (node parameters + routing + CH SETTING colors and names). A scalar node
  parameter is written only when the plan holds it, so the factory value of each one is seeded on every node
  that has it (the oscillator, MONITOR, the STREAMING delay, the PHONES level, EQ 1-knob, Rec Point, BUS Type, the
  FX channel's ON); a new plan that left one out would not bring that setting back to its factory value.
  URX44V and URX22 are
  checked against a factory-initialised unit: every address a new plan writes already holds the plan's value there.
  URX44 reuses the URX44V capture verbatim (it differs only by URX44V's HDMI input, which no default routes), and
  URX22 is that capture remapped to its channel layout (`models/initial-urx22.ts`). The one address that differs on
  a factory-initialised URX22 is the sample rate, which follows the USB host while Follow USB is on (the
  factory setting). A device fetch instead starts from an empty plan (`emptyPlan` in
  `core/plan.ts`) and lets the readback (`core/control/`) fill in the live values.
  On startup the model selection is restored from the last choice (`localStorage("urx-model")`),
  falling back to URX44V when it is unset or invalid (the same "saved value → fallback" pattern as
  the theme and language).

The constraint core (`core/routing.ts`):

- `legalTargets(model, plan, fromRef)` — returns the set of input ports an output port can connect to.
- `legalSources(model, plan, toRef)` — the reverse: the output ports that can connect into an input
  port, so a wire can be dragged from the input side as well.
- `possibleTargets(model, fromRef)` / `possibleSources(model, toRef)` — supersets of
  `legalTargets` / `legalSources` that ignore the plan and return rule-defined partners only,
  occupied single-input ports included, so a "rule exists but already full" target can still be shown.
- `canConnect(model, plan, fromRef, toRef)` — checks rule existence and receiver multiplicity
  (`source` / `patch` / `key` / `record` accept one wire; `send` / `sendSwitch` accept many). A
  single-input port's occupancy counts any existing wire into it regardless of kind, so a hand-edited
  file carrying a malformed / mismatched kind cannot slip a second input past the guard. **An output
  patch (USB, MAIN or LINE OUT) is the one exception**: holding one channel of a MONO IN pair, it takes
  the partner's wire as its second, and it refuses any other second wire — and any third — with
  `monoPairOnly` rather than `singleInput`, which the MONITOR and STREAMING sources, channel inputs,
  ducker keys and SD Rec tracks keep. The board
  takes a drop either reason refuses as a replacement (below); the load-time check (`validatePlan`)
  still refuses a document carrying either. A receiver whose wires carry `lanes` is held to its lanes instead
  of to the count — two laned wires are two sources on two halves — and `validatePlan` refuses lanes it cannot
  hold with `laneShape`; any drop onto it, the source a lane comes from included, is a replacement
  ([An output's halves held apart](#an-outputs-halves-held-apart)). `wireShapeBroken(model, before, after)` names the receivers
  a change leaves overfilled — or, for one in `requiredSources`, empty — that `before` did not, which is
  what an undo / redo is refused on.
  `monoPairsInto(model, toRef)` names the pairs a receiver takes — every `channelPairs` entry both of
  whose channels have a `patch` rule into it, which only an output patch (USB, MAIN or LINE OUT) has — and
  `monoPairOf(model, toRef, fromRefs)` names the pair a set of wires makes, primary first whatever order
  they are in, or null. `validatePlan` holds a loaded plan to the same sets. The device translation and
  the readback read the pair through `monoPairOf` as well: what is written and read for it is in
  [device-model.md](device-model.md) §6.
- `partnerChannel(model, nodeId)` — returns the other channel of the MONO IN pair. A `source` wire is
  mirrored onto the partner (and removed together with it) so a channel pair always shares one input
  source (UI: `graph.ts`). An output's pair is **not** mirrored this way: its two wires are
  independent `patch` wires, each deleted on its own, and the gesture that puts both on the output is
  the linked-pair draw described below the list.
  A ducker key source is the `key` kind, not `source`, so it never enters this mirroring — guaranteed by the
  kind rather than by the incidental fact that duckers are not in `channelPairs`.
- `isStereoLinkedPair(model, plan, id)` / `mirrorLinkedPair(model, plan, id)` — when a MONO IN pair's Signal Type
  is STEREO, an edit to one channel is mirrored onto the partner (the node params except the polarity invert,
  which is each member's own — the input stage is on the jack or source each member reads, which the mirror does
  not reach ([below](#the-input-stage-on-the-jack-and-the-source)) — plus each send's LEVEL /
  PRE-POST / ON; the Signal Type / PAN-BAL flags stay on the primary). `pairSharesNodeKey` answers which is which, and the
  mirror, the MIDI catalogue's mirror identity and each funnel's write witness all read it, so none of the
  three can claim a key the copy left with the partner. **The gate is Signal Type, not the
  PAN/BAL mode**, which is what the unit does ([device-model.md](device-model.md)). What the
  mode decides is the one parameter on top: `isBalLinkedPair` gates the PAN, which is the pair's one shared
  balance in BAL and the member's own in PAN, and it is the same question the BALANCE label asks. Called from
  each edit funnel: `main.ts` `onUpdateParams` / `onUpdateNodeParams` for the graph / inspector, and
  `console.ts` `commit` for CONSOLE — both views share the one function so they behave identically.
- **The channel tuning screens meter such a pair as one channel**, on Signal Type alone rather than on PAN/BAL:
  every level lane carries both members' addresses and the reduction lane stays one bar. The rule, the readings
  behind it and the one screen it does not reach (the DUCKER's KEY lane) are in
  [channel-tuning.md](channel-tuning.md), "A MONO IN pair whose Signal Type is STEREO".
- **A Signal Type transition is the one thing that clears the pair's insert FX, and nothing else does.** On the
  unit, the transition itself — in **either** direction — clears the selector and its ON on **both**
  members, whichever member was holding one, and the engine array keeps its values (only a selector write
  re-seeds it). While the pair *is* linked the selector mirrors both ways and both members point at one engine
  instance, so a linked pair holds one insert effect between them rather than one each. That mirror does **not**
  depend on PAN/BAL: it holds in both modes, and a PAN⇄BAL toggle on its own never clears the effect.
  It therefore takes a mirror pass of its own (`mirrorLinkedInsertFx`) beside the node mirror: the two share
  the `stereoLink` gate and write the same values, and the separate pass is what names the three pair keys as
  the edit's own writes whatever that edit touched.
  `applyPairTransition` sets `insertFx` to No Effect and `insertFxOn` to off and removes `insertFxParams` on
  both members at the transition (an absent selector is one the write sends nothing for), the mirror carries them whenever the pair is linked, and the 1-of slot census (`insertFxCensus`) counts a
  linked pair as a single holder — the app follows what the device does instead of modelling a second copy of
  the rule ([What the app models, and what it leaves to the unit](#what-the-app-models-and-what-it-leaves-to-the-unit)).
  **What a linked pair may take is the companders and nothing else.** The guitar amps and Pitch Fix are
  mono-channel effects (`monoOnly` in `INSERT_FX_OPTIONS`, from the user guide's Effect list) and
  `insertFxMenu` locks them as `"link"` on both members while the pair is linked. It is the second of the
  three lock kinds and it is asked SECOND, after the rate: a linked pair above every ceiling has to report
  the rate on every entry, or `insertFxAllRateLocked` stops answering for it and the rate warning and the
  forced-off bypass go with it. Like the other two it is UI-only, and here that is the unit's behaviour rather than
  a convention: the unit **accepts** a mono-only selector on a linked pair, mirrors it to both members and
  binds the engine, which is how the pair's mirror was established in the first place. Its panel does not allow
  selecting such an effect. On URX22 at 48 kHz, Clean, Crunch, Lead, Drive and Pitch Fix remain listed but
  dimmed on CH 1 and CH 2 in PAN and BAL alike, while Compander-H and Compander-S keep their normal appearance.
  The state is therefore one only software can put it in — and a plan that carries such a value
  (a file, a `?plan=` link, a device read of a unit some earlier build wrote to) still emits it, rather than
  being silently rewritten on the way out. What the unit's DSP does with it is not known.
  The transition also **names every key it wrote** to the edit funnel's write witness, because none of them
  has to move: the three deletions land on a member that carried no effect, and unlinking a BAL pair re-centres
  pans that are already centred. A device read in flight arbitrates by authorship for exactly that reason, and
  a gesture that named nothing would have both halves taken back — the effect the unit had just dropped
  re-selected, and the pans it had just centred put back where the read found them.
- A STEREO-linked pair is tied on canvas by a heart connector and drags as one unit. Linking
  (`alignStereoPair`, called from `onUpdateNodeParams` when `stereoLink` turns on) first snaps the partner back
  beside the kept node — the selected member stays put, the other moves to its default-layout relative offset —
  so the tie is never stretched across a gap an earlier manual move opened. The pair keeps independent saved
  positions afterwards (unlike a ducker's parent-derived position), so it stays freely draggable.
  A link the app did not make gets the same snap from `alignLinkedPairs`, which reads the pair off the plan
  instead of off an edit: a loaded document and a whole-plan device read both go through `Graph.setModel`, and
  the three device-side reads call it beside the read that brought the link in — the scoped reconcile of a
  Signal Type moved on the unit's own panel, the whole-device one a scene recall and the idle sweep take, and
  the side-effect refetch, whose re-read of a pair primary's body carries the Signal Type with it. All three go
  through `snapLinkedPairs`, ahead of that read's trace sample, so the layout consequence is attributed to the
  funnel it rides in rather than to whichever writer samples next. The refetch also asks for the full reflect,
  since the fine-grained one repaints the nodes its read named and draws no tie — and it asks on the **link
  state** having moved (`changesLinkState`) as well as on the snap having moved a node, because a pair that is
  already adjacent has nothing to snap and its tie would otherwise wait for whatever re-rendered next. There the **primary** is kept rather than the selected
  member, so the pair settles on the same two slots whatever the board's selection happens to be, and a pair
  with either member shelved is left alone: no tie is drawn for it, so there is no gap to close, and snapping
  the visible member toward a shelved one would relocate it for a partner that is not on screen.
  The shelf is where such a pair comes back together. A member restored from a chip lands at its canonical
  offset from a partner already on the board instead of under the viewport (`placeRestored`), and the node
  already there stays put — the tie is drawn the moment both are up, so the one arriving is the one that
  moves. *Show all* follows the same rule per pair: where exactly one member is returning it moves, and only
  a pair whose two members were both shelved — neither of them "already there" — falls to the primary-keeping
  sweep. A node with no partner on the board still parks under the viewport, where it is easy to find.
  Because that placement follows the partner wherever it is — which can be outside the viewport the operator
  panned to, while the chip's status line says the node is shown and the inspector selects it — the
  single-node restore then pans by the least that brings it into view (`panIntoView`), leaving the zoom alone.
  What it brings in is the node the CHIP named, never the parent a hung one takes its position from: a track
  slot restored on its own is what the chip, the status line and the inspector all say came back, and framing
  the recorder above it shows the recorder. The partner (or that parent) comes along only while both fit in
  what is VISIBLE: the shelf covers the bottom of the canvas
  and is open exactly then, and a pair too tall for what is left of it — a small window, a deep zoom, an
  expanded note whose whole rows Arrange reserved — would otherwise be framed from its top, showing the
  partner and leaving the node the chip named behind the shelf. There the node asked for wins.
  The position written is the default layout's offset, but what counts as "already in the slot" is a **band**
  (`inPairSlot`): the primary's column, on the side the layout puts the partner, no closer than that offset and
  no further than the rows the upper of the two occupies. Arrange advances a column by whole rows big enough to
  clear an expanded note, and the band shares that arithmetic (`rowsFor`), so a load does not undo it — while
  writing the widened offset instead would land the pair on top of whatever sits in the row it grew into, since
  Arrange re-packs a whole column and this moves two nodes. The band's floor carries a sub-pixel tolerance: a
  dragged pair's saved offset is the default one re-added at a different base, which lands ~1e-13 px off often
  enough to matter, and on the device-follow path a write nobody can see would still be a plan write outside
  every edit funnel.

The UI (`graph.ts`) uses these to let a wire be dragged from either an output or an input port,
highlighting the opposite-side ports in two layers: legal targets filled, rule-defined-but-occupied
ones outline-only. A drag from an output opens on any possible route; a drag from an input opens only
when a legal source exists. **Drawing a channel of a STEREO-linked pair onto a USB output draws both
wires in one change** — from either member, in either drag direction — and drawing it onto an output
that holds that same channel alone adds the missing partner. An unlinked channel goes alone; a USB
output holding it stays a legal target for its partner, which joins by its own drag. The two wires are
deleted one at a time. Clicking a single-input port that already holds a source selects that wire, the
same as clicking the wire itself; on a USB output holding a pair it selects the primary's wire.
**Drawing another source onto an input that takes one replaces the wire it holds**, in one change and so
one undo step — a channel input, an analog output, a MONITOR, a ducker key, an SD Rec track, STREAMING and
a USB output alike (`replacesWire`: the drop `canConnect` refuses with `singleInput` or `monoPairOnly`).
On a USB output the held channel's mono-pair partner still joins as a second wire; any other source
replaces what the output holds, and a channel of a STEREO-linked pair replaces it with both of the pair's
wires. A mono channel's replaced source carries to its pair partner, as any source drawn onto it does
(`mirrorPairSource`). That drop is lit as legal — filled like any legal target, but ringed in the warn colour rather than the legal one, since it removes a wire — in the same set a render or a fine-grained repaint
(`repaintDirtyNodes`) mid-drag relights (`connectCandidates` serves the drag's start and the repaint
alike), which also lets a drag open from an occupied input; a click there still selects its wire.
**STREAMING alone keeps its last wire**: the unit's source list for STREAMING has no None, so the board
never leaves it empty (`DeviceModel.requiredSources`, asked through `requiresSource`). The board's Delete
key reaches `deleteConnection`, which refuses it with a status message, and the Inspector offers no
delete for it — a hint in that refusal's own words instead (`isLastRequiredSource` is the one predicate
both ask). Every other input's last wire can be deleted.

**Path trace**: long-pressing a node (`LONG_PRESS_MS`, ~450ms, held without moving past
`LONG_PRESS_TOLERANCE`) highlights the signal path feeding it. `routing.ts`
`upstreamNodes` walks connections backwards through live wiring only (`isOffSend` false) to gather
the node's upstream closure (its inputs, channels, and buses) — OFF / -∞ sends are skipped, or the
always-wired send mesh would trace every node back to all inputs and the closure would be the whole
board; so is a wire to or from a node the sample rate has taken away (see "Uniform OFF display"). A
channel's active ducker (on, with a live key wire) shapes the channel's level though no wire joins the
two (`upstreamNodes`' `feeders`), so it joins the closure, with its key source, wherever the walk takes
the channel after its Ducker: the STEREO main path, a POST send, any send into a FIXED MIX bus, or the
traced channel itself. A direct out, a PRE send and a channel key take the channel ahead of its
Ducker (`tapAheadOfDucker`, which reads the block diagram's taps through `directOutTarget`,
`duckerKeySource` and `sendIsPreFader`), and a walk through one of them leaves the Ducker out. Tracing
the ducker takes in its channel and the channel's sources. Nodes in the closure wear an accent frame; live wires with both endpoints in it light up. While a trace is
active only those light: a wire that merely touches the selected node from outside the closure fades
like any other off-path wire. Both
wires and nodes off the path fade (the same lit / faded split a multi-selection uses); a node fades
by a factor of its resting opacity, derived from node state by `restingOpacity` (the same precedence
`makeNode` dims it: rate-disabled > inactive > unread > plain), so a muted / unread node keeps its own
dim instead of having it clobbered. The trace is a state (`pathNodes`)
independent of the selection, cleared by any selection change, Escape, an empty-canvas click, or the
board being handed a plan (`setModel`: Fetch, the Live-sync read, a `.urxf` import, a file, a model
switch). It keeps the node it was taken for (`pathRoot`) and takes the closure again from it before
every wire and node repaint, so an edit, an undo, a MIDI move or a device read under the trace moves
it with the wiring; a root shelved or left with nothing live feeding it ends the trace. A
node with no upstream (an input) just reports it on the status bar and lights nothing: its own wires
neither light nor fade until the selection changes. The closure is route-accurate, not per-node: a stereo input mirrors its source onto a channel pair, so muting one
half of the pair leaves the muted channel off the path while its shared input stays lit through the
still-live partner channel — the input is genuinely on the path until both halves are silenced.

**CUE on the board**: while a strip is cued (the unit's [CUE], live-session state — see "CUE" under "What
the app models, and what it leaves to the unit"), the board shows what the CUE bus carries and where it goes,
without a node for the bus. The path is each cued channel's upstream closure (the path trace's `upstreamNodes`, taken
as the CUE bus takes the channel — ahead of its Ducker, so the Ducker and its key stay off it),
each cued output (STEREO, a MIX bus, STREAMING) alone — its upstream would frame most of the board — and every
drawn monitor whose Cue Interrupt is on, since such a monitor plays the CUE bus in place of its own source,
whichever bus that source is, while anything is cued. Off the path, wires fade to 0.16 and nodes to 0.3 of their resting opacity, as
under a trace; each node on it wears a 2 px frame in the CUE colour drawn outside its jacks; only a monitor carries
the CUE badge; and a 2.5 px line in the CUE colour runs from each cued strip to each of those monitors, drawn over
the nodes and wires, from the outer edge of one frame to the outer edge of the other and never into a frame. The wire
feeding such a monitor — the feed the unit drops for the cue — is drawn faint and dashed. All of it lives in its
own layer (`.cue-layer`) and in the wire and node attributes the repaint sets, and the path is taken again before
every repaint (`recue`), so a rewire or a Cue Interrupt switched under a cue moves it. An image export carries
none of it: the board is redrawn without the cue for the clone and with it straight after, in one task.
The board itself switches nothing: a selected node that has a [CUE] carries a **CUE** row (ON / OFF) in the inspector,
which switches it the way the node's CONSOLE chip does. A change of cue and a session starting repaint that row in
place (`syncInspectorCue`) rather than rebuilding the panel, so a name being typed or a picker holding the focus is
left as it is.

The unit's [CUE Mode] has two places, both live-session state as the cues are. The status bar's CUE readout
carries a joined pair, **Mix CUE | Last CUE**, for as long as a session is up — with nothing cued the pair
stands alone, and what is cued and Clear CUE join it while something is — and each MONITOR node's panel has a
**CUE Mode** row between CUE Interrupt and MONO, where the unit's MONITOR screen keeps it. The row is repainted in
place with the CUE row (`syncInspectorCue`); with no session it is read-only on Mix CUE, the mode a unit ships with.

**Uniform OFF display**: every state that silences a node — a muted channel / master / FX / MONITOR
(`params.on`), a bypassed ducker (`duckerOn`), the oscillator off (`osc.on`) — funnels through the
`isNodeInactive` predicate, dimming the node and tagging it (MUTE, or OFF for a ducker / the
oscillator). A node can be in several states at once, so only the highest-ranked one shows —
**rate-disabled > muted > unread** — to keep the badges from colliding. A fixed send bound to a
silenced node recedes through the `isOffSend` predicate (dimmed and finely dotted, behind the live
wires; an OSC → bus wire also when both its L/R assigns are off, and any wire to or from a node the
sample rate has taken away — FX2 above 96 kHz — whatever its params hold, since the unit runs no
signal through that node), and its jacks stop glowing (port
lighting follows the wires' off-state). A channel's mute sits at its ON switch, after the Rec Point its
direct outs and its key leave from (`channelTapAheadOfMute`): a direct out or a channel key leaving a
muted channel stays live, and the wire into a muted channel stays live while the channel has such a
live output — and recedes, like any wire bound to a silenced node, while it has none. A
multi-selection lights every wire incident to the whole selection, matching the node highlighting.

For the detailed routing rules, see [device-model.md](device-model.md) (derived from the official
block diagram).

### An output's halves held apart

**What the unit does.** The patch of MAIN OUT and LINE OUT, the source of each USB output, of MONITOR 1 and
2 and of STREAMING are each stored as two halves, L and R, and each half names one *lane*: one side of a bus
(STEREO, STREAMING, MIX 1 / 2 and MONITOR 1 / 2 each have an L side and an R side) or one channel's input
slot. The microSD recorder stores a source per **track**, not per track pair. The unit takes and holds any
combination a write over the control link gives it — MAIN's L on STEREO's R side and its R on STEREO's L side,
a USB output on two channels of different MONO IN pairs, a channel on one half and a bus's side on the other,
one half cleared, track 1 on STEREO's L side with track 2 on MIX 1's R side — and a write to one half or one
track does not move the other ([device-model.md](device-model.md) §4, §5, §6, §8). Its own lists offer only
one source in order (and a MONO IN pair at a USB output).

**What the plan holds.** A wire stays one per source and receiver. It carries `lanes` only where the receiver
holds something other than one source's L and R in order: `lanes` names the receiver's halves the wire feeds,
each with the part of its source it takes — `L` or `R` for a bus or a stereo channel, or `M` for a mono channel,
which has one side, wherever it feeds. **A mono channel is drawn and held per channel at a record track pair too**:
the record list names a MONO IN pair by its first channel, but CH 2 on a track is a lane from CH 2 itself, never an
R side of CH 1 — the second channel's route into a record pair (CH 2, and CH 4 on the URX44 / URX44V) is a route
no rule names that a lane takes (`laneOnlyKind`; a plain wire there is still `noRule`, and no drag draws it). The pair in order (CH 1 on L, CH 2 on
R) stays the one plain wire from CH 1 the list names "CH 1/2". A swap is one wire feeding each half from the other
side; two sources are two wires, each naming its half; a cleared half is a half no wire names:

```jsonc
[
  { "from": "bus.stereo:out", "to": "out.main:in", "kind": "patch", "lanes": { "L": "R", "R": "L" } },
  { "from": "ch1:out", "to": "out.usbmain_a:in", "kind": "patch", "lanes": { "L": "M" } },
  { "from": "bus.mix1:out", "to": "out.usbmain_a:in", "kind": "patch", "lanes": { "R": "R" } },
  { "from": "ch2:out", "to": "out.sdrec.t1:in", "kind": "record", "lanes": { "L": "M" } },
  { "from": "ch1:out", "to": "out.sdrec.t1:in", "kind": "record", "lanes": { "R": "M" } }
]
```

The receivers that take lanes are the ones the unit writes as two halves (`takesLanes`): the analog output
patches, the USB outputs, the record track pairs, MONITOR and STREAMING — not a channel's input source, a ducker
key or a send. Once one wire into a receiver carries lanes every wire into it does, and no half is named twice.
One source in order, a mono channel on both halves of a USB or an analog output, and a MONO IN pair primary first —
its two wires at a USB output, the primary's one wire at a record pair — stay the ordinary wires they always were
(`collapseLanes`). A mono channel on both tracks of a record pair does not collapse: the primary's plain wire there
is the pair. A document that spells one of those as lanes, carries lanes on
any other receiver, names a part its source does not have, or holds a wire without lanes beside wires with them is
refused at load (`validatePlan`, reason `laneShape`, every wire into the receiver named); a wire whose `lanes` is
not a record naming one or both halves with one of the three parts is dropped like a wire with a mistyped param.
The field arrived with document version 7.

**The read** takes both halves of every one of these selectors, and all sixteen record tracks one by one. Each
half decodes to the node that owns its port and a part of it (`laneAtPort`) — a mono channel, `M`, at a record
track as anywhere — as the selector reads have always taken what decodes. The halves become
one wire per node carrying the lanes it feeds, and collapse to the ordinary wires where they spell one
(`wiresFromHalves` in `readback.ts`). Reads stay strict: a half naming a port no node owns leaves the receiver
unread, with the plan's own wires and the unread badge, as before; and at STREAMING a half naming a source its
list does not offer is not taken, as a whole source is not ([A plan that names no STREAMING
source](#a-plan-that-names-no-streaming-source)). A follow read takes the same path: a notify at either half, or at
either track, takes the receiver's scoped read.

**The write** sends a receiver whose wires carry lanes nothing — neither half, neither track — and the unit keeps
the halves it holds there (`splitReceivers` in `translate.ts` names those receivers); ordinary wires write as they
always have. Everything that goes through the emit follows: Device → Write, Live sync's flush and converge,
Compare with device, which reads only what the emit carries and so does not compare them, the prepare-modified
run, and the self-test, whose passes and restore leave them where the unit holds them. Device → Write names them —
in its confirm beside the changes that go out, and on the status line when nothing else is written — rather than
counting them as a match. Their halves are registered for the unit's notifies in place of the write
(`planToFollowOnlyAddrs`), as STREAMING's are while the plan gives it no wire, so a source picked on the unit's own
panel there still reaches the plan. Drawing a source onto such a receiver replaces its lanes with an ordinary wire,
which the next write sends. These selectors are still written as raw values, outside the control package.

**On the board** a wire carrying lanes is drawn one line per half it feeds. Each line leaves its source's port a
little above the centre for the source's L side and below it for its R side — left and right of a Rec Point tap's
riser, which leaves upward, the L line turning across higher than the R line — and a mono channel's from its own
port or tap, unshifted (CH 2 on a record track leaves CH 2's tap); and it lands on the receiver's input a
little above the centre for the receiver's L half and below it for its R half. Small "L" / "R" letters in the
wire's colour mark the ends: left of the receiver's input, "L" above and "R" below; right of a source's output
with two sides, the side each line takes (at a tap, left of the risers, each level with its own line); none at a mono
channel. They use the board's label font, and stay clear of every node face. Each line is the line the wire would
be — the same stroke, width, opacity, selection and fading — and any of them selects the wire, so the path trace,
the hover note and a multi-selection treat it as the one wire between its two nodes. An image export carries the
lines and the letters.

**Editing** builds no lane by hand. A source drawn onto a receiver holding lanes replaces them, the source a lane
already comes from included, in one change and so one undo step (`canConnect` answers it as the replacing drop
it answers for any input that takes one source). Deleting a lane's wire removes that wire and so clears the halves
it fed: for two sources the other half stays, and for a swap, which is one wire, both go. A click on the
receiver's input selects the wire feeding its L half. A change of lanes
replaces the wire whole in the undo history, and an undo or redo that would leave lanes the receiver cannot hold is
held back like one that overfills a receiver (`wireShapeBroken`). **During Live sync**, since the session writes no
such receiver, an edit that would leave one holding lanes other than the ones it holds now is held back as well, and
the plan keeps what it had: a deletion on the board — the Delete key or the inspector's delete — is not made, and
the status line says so (`splitEditRefused`, asked of the plan the deletion would leave
through the board's `rewireRefusal`, for as long as a session holds the device link: from its start, through its
starting read and registrations, to its end); an undo or redo is held back, not lost (`undoSplit`, in `undo-refusal.ts`).
What still applies is what leaves the receiver one source or none: a source drawn onto it, a choice on the SIM view,
deleting a swap's one wire, and the SIM view's None, whose deletions are judged together on the plan they leave
(`deleteConnections`). A `.urxf` import during a session is taken, and its status line names such a receiver the
import moved, as not written (`splitNotSentNote`). Offline the plan keeps any of these. The SIM view's source selects read such a
receiver as none of their choices, since each choice is one source on both halves, and show its field blank — as
the unit's own screen showed one — rather than the screen's factory source; a MONO IN pair at MAIN / LINE, which
the analog list does not offer, reads the same. A choice made there is drawn in place of the lanes, and None
removes every wire into the receiver. The inspector shows a lane's wire as any other wire; an analog output's MONO row
reads the MONITOR of the wire feeding the output's L half, whatever order the document lists the wires in, and
nothing to switch where no wire feeds L.

### The input stage: on the jack and the source

The unit keeps +48V, A.Gain, Clip Safe and HI-Z on each MIC/LINE jack, and D.Gain on each digital source, and a
channel applies the input stage of the jack or source it reads. The plan keeps them in the same place:

- **Where.** A MIC/LINE input node holds its two jacks' keys — `gainL` / `gainR`, `phantomL` / `phantomR`,
  `clipSafeL` / `clipSafeR`, and `hiZL` / `hiZR` on a jack that carries HI-Z (jacks 3 and 4 on URX44 / URX44V,
  jack 2 on URX22) — and each digital source node holds one `dGain`. No channel holds any of them. Which jack or
  source a channel reads is its source wire (`inputStageOf` in `translate.ts`): a mono channel reads the jack its
  input slot names, a stereo channel on a MIC/LINE pair reads both of the pair's jacks, and a channel on no source
  reads none.
- **Write.** A write carries the input stage of the jacks and sources some channel reads (`inputStageReadSet`),
  after the source selects, so a write that rewires a channel and sets a value lands the value on a jack the channel
  already reads. Each value is bounded to its own address's range — A.Gain -8..+70 dB (+40 while that jack's HI-Z is
  on), D.Gain ±24 dB — and written through the control package (`device-write.ts`): A.Gain and D.Gain go out in
  whole dB, a half-dB tie rounding down, and a source's D.Gain goes out once, at the instance the package names,
  which the unit carries to the source's other instance. Whichever of +48V / HI-Z the plan holds off goes out
  first. Clip Safe goes out after
  the jack's A.Gain, and a Clip Safe OFF waits until the unit has announced the value of the last A.Gain written to
  the same jack — an announcement of an earlier value does not end it — or for the settle bound counted from that
  A.Gain's send, which is the whole wait where nothing announces it (a write outside a live session). The A.Gain
  writes it waits behind are a converge round's or a self-test write-back's own, and a live session's across its
  flushes, so an OFF opening the flush queued behind one that closed on an A.Gain waits too; a session's end
  drops them. When an A.Gain write and a Clip Safe OFF land together, the unit puts the A.Gain back to the value it
  held before (`clipSafeOffAwaits` in `input-lock.ts`, applied by `ClipSafeHold` in `client.ts`). Sent back to back,
  the A.Gain is put back whichever of the two goes first; with the A.Gain first and 50 ms apart it can still be put
  back; held for the announcement it stays. Compare with device asks every jack and
  source the plan holds instead (`everyInputHolder`).
- **Read.** A device read reads every jack and every source onto its own node, whether a channel reads it or not,
  through the control package (`device-read.ts`); a value outside the setting's range is a failed read of that node.
  A jack no channel reads is registered for follow (`planToFollowOnlyAddrs`, `scoped`), so a panel move there takes
  the MIC/LINE node's scoped read; a jack some channel reads follows A.Gain directly, by the instance the notify came
  from. A source's D.Gain is announced by nothing, so the silent park reads the sources the channels read, and a
  flush that routes a channel onto a source the session has not sent reads that D.Gain before sending it
  ("A write is not readable when it is acked").
- **Surfaces.** The Inspector's INPUT section and the CONSOLE head draw a channel's input rows from the jack or
  source it reads — a jack's +48V, A.Gain, HI-Z where the jack has it, and Clip Safe; a source's one D.Gain; none
  on no source — and write there. An edit shows on every strip reading the same jack or source, and on no strip
  reading the other jack of the pair. When another channel reads the same jack or source, the Inspector names
  those channels under its last section ("Shared with CH 3: every channel on MIC/LINE 1 uses these values.") and
  the CONSOLE gain knob names them on its tooltip; a channel reading it alone shows neither. A device read that
  could not read a jack or source marks the reading channel's INPUT section and its gain knob (the board's "?"), and the graph marks the input node. A MIDI
  input-stage control keeps the channel's id and writes the jack or source; on a channel with no source it binds
  nothing, and the MIDI window says so in that assignment's row. The +48V / HI-Z rule, its refusals and the
  unauthored-write confirm name the channels reading the jack or source.
- **One side at a time.** A stereo channel shows one side (`stereo-side.ts`, L until switched): its CONSOLE name
  and the switch at the top of its INPUT section pick it, and the input rows, the gain knob, +48V / Hi-Z and the
  one Ф show and edit that side's jack and polarity. The MIDI `gain` / `phantom` / `hiZ` ids act on the side
  shown, while each side's polarity keeps its own id (`phaseL` / `phaseR`). The side is UI state rather than plan
  state — not saved, not undoable, not in a `?plan=` link — and goes back to L on a model switch.
- **Load.** A document that carries the channel keys — every version before 5, or one written by hand — has them
  moved by the address they were written at (`migrateInputStage` in `plan.ts`): CH n's to jack n, a stereo
  channel's gain to the D.Gain of the source its model's legacy table names, the input node's own value winning.
  An input-stage key that addresses nothing on the model is dropped. Version 5 is the first written with the
  input stage on the input nodes, so a version-4 build refuses it ("Persistence format").
- **URX22 / URX44.** On the URX22 the jack axis, the HI-Z jack (jack 2) and the D.Gain sources are confirmed on
  the unit. On the URX44 the jack axis and the D.Gain sources are registered unverified mappings (`jack-axis`,
  `dgain-source` in `UNVERIFIED_MAPPINGS`). A read or write that fails at one of those addresses names the
  mapping, and the self-test prints for each that a round trip does not settle it and what does.
- **Diagnostics.** The self-test floors every jack's A.Gain and every source's D.Gain and turns +48V off. The
  audit-prep writer routes the channels through every input in turn, so that every jack and source receives a
  value, and then puts the captured routing back. The self-test also reads the side of each mic strip the unit is not
  using — the SSMCS values of a channel in COMP → EQ, the gate, compressor and EQ values of one in SSMCS — before
  it sweeps, and writes it back after the restore. No plan carries that side and no pass has a command for it, yet
  the unit rewrites it: switching a strip's COMP/EQ type refills the side that comes into use, and a STEREO-linked
  pair copies values onto its partner's unused side. That write-back is tried up to three times, each pass after
  the first writing only what the one before left different, since one value of the set can reset another and
  nothing converges behind it; what still differs then is counted in the restore's residual. A channel that has
  never run SSMCS holds no Sweet Spot preset on that side: the unit answers its Sweet Spot Data with an empty string,
  which cannot be written back, so the read leaves the preset out and takes the rest of the side. On a URX44V the same
  set also carries slot 1 of the Guitar Amp engine when no input holds that effect before the run.
  Slot 1 is the engine's ON: while an input holds the engine it follows that input's INS FX ON, which the restore
  writes, but a pass that selects the effect and releases it again leaves the engine held by nothing, and the
  release does not always turn slot 1 off. Writing it with nothing holding the engine is confirmed on the URX44V
  only, so the other models do not write it.

### The basic channel controls: through the control package

A channel's ON, fader, pan, polarity, colour, Rec Point, name and STEREO assignment, and a mono pair's Signal
Type and PAN/BAL, are written and read through urx-device's control package (K35 "Channel identity and basic
controls"), as the input stage is:

- **Write.** Each of these commands carries its package setting (`VdCommand.setting`; a name's
  `NameWrite.setting`), addressed by the channel number the package names a mixer channel node with (`channelOf`
  in `input-targets.ts`), and goes out with the package's `writeSetting` (`device-write.ts`). The router bounds a
  value first — a fader below its lowest level is -∞ and one above +10 dB is +10 dB, a pan is held to ±63, a Rec
  Point or a PAN/BAL off the channel's menu takes the router's default, and a name loses the control characters the
  package refuses (the C0 controls, tab, newline and carriage return included, DEL and the C1 controls) and is then
  cut to the unit's eight characters with its trailing spaces dropped (`nameForUnit` in `plan.ts`) — and the
  package decides the rest: a fader on its 0.01 dB grid and a
  pan on whole steps, a tie rounding down. A mono pair's Signal Type is written once, at the pair's primary: that
  one write links or unlinks the whole pair, the unit setting the partner's with it (measured on the URX44V's two
  pairs and the URX22's; the URX44 is taken to behave as the URX44V). A bus's colour and name are the sends and
  buses' ("Sends and the bus controls: through the control package").
- **Read.** The readback reads these with the package's `readSetting`, and decodes a settings file's raw and an
  announced one with the package's codec (`device-read.ts`, `package-setting.ts`): a raw the package reads as an
  invalid response — a value outside the setting's range, or a choice the channel does not offer — fails the read,
  and the channel is one the read could not take (the board's "?"). A follow that cannot decode an announced value
  leaves it to the channel's read. A name the unit holds as a preset reads as no name of the plan's own.
- **A name the unit holds in another form.** The unit can hold a name this app does not send as it is — one with a
  control character in it, longer than eight characters, ending in a blank, or a preset — and keeps a name exactly
  as it was written, trailing blanks included. A read of the unit keeps every name it took as the unit held it, at
  each of its addresses (a bus's name has two), beside the plan's bounded copy (`ReadbackResult.heldNames`; a preset
  with its number). The self-test reads every node name before
  the sweep at each of its own addresses — a bus's name has two, and a plan's read takes the first — and refuses
  to sweep if one cannot be read; its restore compares each of those names exactly, blank ones included, puts back
  one this app sends as it was, and counts any other as not put back rather than replacing it with the form this
  app sends; a preset changed to another preset is not put back. Live sync keeps, at each name address, the unit's
  value and the name the plan held for the node when that value was last confirmed — by the session's start, a read
  that took names, a rename the unit announced, or its own write — and sends a name only once the plan's name has
  been edited since, and only to the addresses whose value differs; the operator's rename (in the inspector, or an
  undo or redo that moves a name) is told to it directly with the name it gave, and stays an edit until every address
  holds it, whatever name that is, for as long as the plan holds it: a cleared name, or a rename the unit announces
  or a read brings in its place, ends it. A name the unit holds in another form is the
  unit's until then: a bus's two sides apart, a control character, a name longer than eight characters. A rename the
  unit announces after a read asked for that name is kept over the read's answer, and one announced before it is not.

### A channel's processing: through the control package

A channel's processing — the HPF, the GATE, the COMP, the input EQ and its 1-knob, the SSMCS strip with its Sweet
Spot preset, and a stereo channel's ducker — is written and read through the control package as well (K35
"Channel processing"):

- **Write.** The router still chooses what goes out and in what order: the bank the channel's COMP/EQ type
  selects, the values the unit drives and the app leaves out, the heads a converge sends first. Each of those
  commands then carries its package setting (`processingSetting` in `translate.ts`) — an input EQ band's by the
  band its address belongs to, the ducker's at the stereo channel it hangs under — and its value is read by the
  package's codec and encoded back: the router's own value where it is on the package's steps, and the package's
  step where it is not, a tie rounding down (a ducker's Threshold and Range go out in whole dB, where the router
  used to send hundredths). The Sweet Spot preset goes out as the preset it names (`NameWrite.setting`).
- **Read.** Each address of the family is read as the package's setting (`processingSettingAt` in
  `translate.ts`, `processingSource` in `readback.ts`) and handed on as the value the package sends for it, so the
  plan keeps its own form. A value the package reads as an invalid response — a switch that is neither on nor off,
  a choice off the channel's menu, a value outside the setting's range, a preset the unit does not have — fails the
  read, and the channel, or the ducker, is one the read could not take. The SSMCS compressor's internal Threshold
  and Makeup keep their own read (`readSsmcsInternal`), which refuses a value outside their range the same way. The
  self-test's read of the side of a strip the unit is not using answers the other COMP/EQ type on the package's
  read as well.
- **A value the unit holds between the package's steps** — a ducker level an older release wrote in hundredths of
  a dB, an input gain between whole dB — is the plan's own value in a plan read off that unit, which the package
  would send on its step. The command carries the value exactly beside the one it sends (`VdCommand.exact`), and
  Live sync, Write to device and Compare with device take the unit as holding what the plan asks when it holds
  either (`heldAsAsked` in `translate.ts`; Live sync records the unit's value exactly, `heldRawOf`, and after a
  converge what its reads found there, `ConvergeResult.held`): left as it
  is, nothing goes out there; edited, the step the operator chose goes out, the step the package rounds the
  unit's value to included.
- **Self-test.** A unit holding a processing value between the package's steps makes the run decline before its
  first write (`refusal: "processingUnwritable"`), as an input gain between whole dB does: the restore would put
  back the package's step and leave the unit changed.

### Sends and the bus controls: through the control package

The sends from a channel or an FX return into a MIX or an FX bus, and the bus controls — the STEREO and MIX masters'
fader, balance and ON, a MIX's BUS Type, Pan Link and TO ST, an FX return's fader, balance, ON and STEREO
assignment, and the buses' colours and names — are written and read through the control package (K35 "Sends and
buses"), and so are a MONITOR's ON and level, from K35's "Outputs and monitoring" (the rest of that family is
"Outputs and monitoring: through the control package"):

- **Write.** One write, at the representative: a send goes out once, at its L slot — a send into a MIX moves its R
  slot on the unit — and a MIX's fader, balance, ON, BUS Type and Pan Link once, at its first instance
  (`sendSetting` and `busSetting` in `translate.ts`, by the bus the package names a bus node with, `BUS_TOKEN`).
  STREAMING's name and colour go out once as well, the unit moving its second address. A MIX's name and colour stay
  the router's own writes at both instances (`vdSetStr`, `vdSet`): one write there does not move the other. Every
  name goes out without the control characters the package refuses and cut to the unit's length
  (`nameForUnit`), the MIX names the router writes itself included.
- **Read.** Each of them is read with the package's `readSetting` and handed on as the raw the package sends for its
  value (`readRawFrom` in `readback.ts`), so the plan keeps its own form, a MIX's colour and name, whose writes stay
  the router's, included. The reads that compare the unit with a plan's commands (`readAddressOf` in `client.ts`:
  Compare with device, the diff a write sends, the re-read after it, the self-test's) read a MIX's colour the same
  way, at its first instance through the package and at its second as the raw checked by the package's rule
  (`VdCommand.readAs`). At every read of a command's address, a raw the package reads as an invalid response — for
  any setting the package owns, and for a MIX's colour — is a reading its setting refuses (`RefusedReadingError`),
  not a read that failed: the self-test keeps it in its report when a later read of that address answers an
  ordinary value, and its write-back does not send that address again. A MIX's colour refused that way before the
  self-test's first write — at its capture of the unit, or at the check of the captured plan against it — makes the
  run decline without writing (`refusal: "unreadable"`); a reading of any other setting refused there is reported and
  the run goes on. A raw the package reads as an invalid response fails the read: a send's leaves its source
  unread, a TO ST's the MIX, a bus control's the bus, and a MONITOR's ON or level the whole MONITOR, the values read
  beside them included; a bus's colour, an annotation, fails alone, as a channel's does. A bus's name is read
  through the package at its first address and with the string read at its second (`nameSettingAt` in
  `translate.ts`), in the readback and in the reads of the names Write to device, Compare with device and the
  self-test make alike. A
  follow decodes an announced bus value with the package's codec and leaves one it cannot decode to the bus's read
  (`applyDirect`).

### Insert FX and the FX returns: through the control package

The Insert-FX selectors and their ON (the MONO IN channels', STEREO's and the MIX buses'), the engine values behind
them, and each FX return's type and parameter array are written and read through the control package (K35 "Shared
Insert-FX and FX returns"):

- **Write.** The package writes a parameter only after it has read, from the unit, that the holder's selector names
  the parameter's effect — and, for an Insert FX, that no other holder of the engine holds another layout — and it
  writes REV-X Reverb Time in the stops of the Room Size it reads there. So the emit sends every holder's selector
  first, then every engine's values, then every ON, and an FX return's type, then its Room Size, then the rest of its
  array (`translate.ts`); and the sender waits, before a parameter, for the unit to announce each selector, type or
  Room Size it sent before it (`PrerequisiteHold` in `client.ts`, in `sendCommands` and in Live sync's flush), since a read
  straight after a write answers the value it replaced until that announcement. A MONO IN channel's selector also
  waits for the announcement of a Signal Type sent to its pair before it: the unit links or unlinks the pair a beat
  after the write is acked and clears both channels' Insert FX as it does, so a selector sent in between is taken and
  then cleared, and the parameters after it are refused. A MIX's selector and ON go out once,
  at its first instance, and a STEREO-linked MONO IN pair's once, at its primary: the unit moves the other with it,
  both ways. Pitch Fix's Coarse, Fine and Formant go out at their own slots only; the unit moves the second slot it
  keeps for each. A write the package's check stops is refused before anything is sent (`effect-mismatch`).
- **Read.** The selectors, the ONs, each engine slot, the FX types and each array slot are read with the package's
  `readSetting` and handed on as the raw the package sends for the value (`readRawFrom` in `readback.ts`). A raw the
  package reads as an invalid response fails the node's read, and so does an engine or array value read while the
  unit's selector names another effect, or while another holder of the engine holds another layout. A value refused
  that way after the selector moved during the read is retried under the selector the unit holds now, as a reading the
  selector moved under is (`readWithStableHead`). The reads that compare the unit with a plan's commands
  (`readAddressOf`) take a parameter whose effect the unit does not hold as a difference, which the write then sends
  after the selector. They hand REV-X Reverb Time on as the raw the unit answered for it in the same read, which the
  package checked under the Room Size it read first (`deviceReadRaw` in `device-read.ts`), so a unit at another Room
  Size than the plan's compares, Room Size is what differs, and a Room Size that moves after the read changes nothing.
- **Load.** A plan whose two holders of one engine have effects of different layouts — two Guitar Amp variants on two
  inputs, or an output Compander beside the Multi-band compressor — is refused (`insertFxLayoutProblems` in
  `plan-validate.ts`): the unit keeps both selections and runs the one written last, and the package writes none of
  that engine's values while both stand. Two holders with one layout stay the slot collision's warning.
- **Self-test.** A unit holding a Compander value or a Ping Pong delay time between the steps the package writes it on
  makes the run decline before its first write (`refusal: "effectUnwritable"`); a Rev.R3 or delay HPF raw the unit
  reads as THRU does not.

### Outputs and monitoring: through the control package

An output bus's EQ Type, EQ ON, 4-band PEQ, EQ 1-knob and Flex12GEQ bank — its Link, the [GEQ] buttons, the Limits
and the band gains — STEREO's and the MIX buses', the STREAMING delay, and a MONITOR's MONO, CUE interrupt and PHONES
level are written and read through the control package (K35 "Outputs and monitoring"); a MONITOR's ON and level are
the sends and buses' ("Sends and the bus controls: through the control package"). The [CUE] flags and the [CUE Mode]
are written and read through the package too, each at its representative (`cueSetting` in `translate.ts`,
`writeCueFlag`, `writeCueMode`, `readCues` and `readCueMode` in `cue.ts`), behind the same settle, echo and read-back
as before. A flag or a mode the package refuses fails the read, which ends the session as any failed read does; an
announced value it refuses is taken from nothing, and the flags and the mode are read back instead. The output routing
stays the router's own writes and reads (`vdSet`, `vdGet`):

- **Write.** One write, at the representative: a MIX's EQ Type, EQ ON, PEQ bands and 1-knob go out once, at its first
  instance — the unit moves the second with it — and STEREO's, STREAMING's and a MONITOR's at their one address
  (`outputSettingAt` in `translate.ts`). The router bounds a value first, as it always has, and the package writes it
  on the step the unit holds it on, so none of these carries a value of the plan's that the package moves.
- **The Flex12GEQ bank.** The Link goes out once, at the bus's first instance, and a side's [GEQ] button, Limit and
  bands at that side's; STEREO's bands past 20 Hz are still not written. The package reads the unit before each of
  them: the bus's EQ Type, which has to be Flex12GEQ, and before a band gain the side's Limit, whose range bounds it.
  So the sender waits, before such a write, for the unit to announce the EQ Type, the Limit or the bus's Link it sent
  before it — the Link copies one side's Limit to the other — for at most the settle bound (`PrerequisiteHold` in
  `client.ts`), since a read straight after a write answers the value it replaced until that announcement. The router
  bounds a gain inside the plan's Limit on the unit's 0.5 dB steps as it always has, and plans it without the unit,
  since the package plans the bank only against it (`package-setting.ts`). A write the package's check stops is
  refused before anything is sent and named for what the unit holds: a bus the unit holds on 4band PEQ
  (`geq-type-mismatch`), a gain outside the Limit the unit holds on that side (`geq-limit-refused`). During Live sync
  such a refusal stops the session, as any failed write does ("Aborting on failure"). A unit holding a band gain off
  the 0.5 dB steps, or outside its side's Limit, makes the self-test decline before its first write
  (`refusal: "geqUnwritable"`), since the restore could not put it back. So does a Flex12GEQ value the unit moves
  between the capture and the check before the sweep — its panel used while the run starts (`refusal: "geqMoved"`):
  a bank's values move each other on the unit (a narrower Limit pulls its side's gains in, the Link copies a side), so
  neither the capture nor a later reading is one the restore could be sure of putting back whole.
- **Read.** Each of them is read with the package's `readSetting` and handed on as the raw the package sends for its
  value (`outputSource` in `readback.ts`), the Flex12GEQ bank among them, every band STEREO's write leaves out
  included. A raw the package reads as an invalid response fails the read: an EQ or GEQ value's leaves the bus unread,
  a delay value's STREAMING, and a MONITOR's MONO, CUE interrupt or PHONES level the whole MONITOR, its ON and level
  included. A follow decodes an announced PHONES level with the package's codec and leaves one it cannot decode to the
  MONITOR's read (`applyDirect`).

### The oscillator and the meters: through the control package

The oscillator's generator settings — ON, level, mode, frequency, burst width and burst interval — and its assign
switch at each bus it feeds are written and read through the control package (K35 "Oscillator and meters"), and the
meter addresses are the package's:

- **Write.** Each goes out once, at its one address (`oscillatorSettingAt` in `translate.ts`); an FX bus's switch is
  addressed by the bus alone, the bus being mono. The router bounds a value first — a level below the generator's
  lowest goes out at its lowest — and the package writes it on the step the unit holds it on.
- **Read.** Each is read with the package's `readSetting` and handed on as the raw the package sends for its value
  (`readRawFrom` in `readback.ts`). A raw the package reads as an invalid response fails the read: a generator
  value's leaves the oscillator unread; an assign switch's is reported and leaves the plan's wire, as a failed
  assign read always has. A follow decodes an announced ON or level with the package's codec and leaves one it
  cannot decode to the oscillator's read (`applyDirect`). The frequency is taken at the 0.1 Hz the unit holds it at,
  as a PEQ band's is (`vdToEqFreq` in `vd.ts`): one written between whole Hz over the link stays there on the unit, and
  a write that leaves it unedited sends it back as it was.
- **Meters.** Every level tap and reduction meter the CONSOLE and the tuning screens subscribe to is a point the
  package's catalog names, by channel number, bus or point (`meters.ts`), so the router keeps each tap's node, key
  and label and takes its address from the package. The subscription stays the shell's (`vd_meters_subscribe`), and
  a meter frame's level and reduction readings are decoded with the package's codec (`decodeMeterDb` and
  `decodeGrDb` call it).

### Device controls, integration and panel selection: through the control package

The unit's own settings outside the mixer are written and read through the control package as well (K35 "Device
controls, integration and panel selection"): SETUP > GENERAL — Brightness, Auto Power Off and its time, Language,
USB Main's suppression, the date and time formats, the time zone, HDMI HDCP and Input Audio Channels — the User
Defined Knobs and the bank the unit is on, the sample rate, Follow USB, Console Lock, Software Integration (whether
a DAW holds the unit, and each FX bus's Post Fader Send), HOME's [Sends] destination and the LCD's stereo channel
side (`device-settings.ts` names the setting of each address). SCENE > [Recall Safe]'s rows and, on the URX44V, the
input Guitar engine's ON while no input holds the engine go through it too (below). Console Lock, the knob bank and
whether a DAW holds the unit are only read. The router's own waits, echoes, gates and stops stay around them:

- **Write.** Each value goes out with the package's `writeSetting` (`deviceWrite` with a setting): Device setup's
  differences (`sendDeviceSetup`), the sample rate the plan's write sends first, HOME's [Sends] destination, a Post
  Fader Send and the LCD selection. A knob's Function, Parameter 1 and Parameter 2 go out together as the package's
  one knob assignment, in that order, stopping at the string that fails (`deviceWriteKnob`); the router has already
  put the triple on one of the seven assignments the package writes. The router's gates stay its own: FX 2 above
  96 kHz is not offered as a [Sends] destination, a Post Fader Send is written only while a DAW holds the unit, the
  LCD selection only for a stereo channel — the package would write the first two at any time.
- **The sample rate and Follow USB.** The package's rate write reads Follow USB first, and the microSD recorder on a
  model with one, and refuses while Follow USB is on or the recorder holds a file, with nothing sent
  (`follow-usb-on`, `recorder-busy`; a value there it does not read names the address it was read at, and so does a
  read there that fails, with the code the unit refused it with). The rate
  settle has asked both before anything is sent ("Sample rate and Follow USB"); the package's read is the last word.
  A read straight after this app's own Follow USB write answers the value it replaced until the unit announces it,
  so a rate written after the router turned Follow USB off — the settle's release arm, an import that turns it off
  — waits for that announcement first, for at most the settle bound counted from the Follow USB write
  (`FollowUsbHold` in `client.ts`, in `sendCommands` and in Live sync's flush). Follow USB itself goes through the
  package on every model (`setFollowUsb`): its write reads nothing first, so a recorder that is playing or recording
  does not stop it, as it does not stop the unit.
- **SCENE > [Recall Safe].** A row's selection is written as the package's whole selection of the row (`recall-safe.selection`,
  one integer), and its [Safe] and selection are read through the package (`recall-safe.safe`, on wherever the value is not
  0); a selection its codec does not take fails the read, and one the unit announces stops the session before it
  reaches the row, its echo or a linked partner (`refusedSafeAnnouncement`). The router keeps its own row state, pending presses, copies
  of a linked pair and echoes around them ("SCENE > [Recall Safe]" under "SIM view (the unit's LCD)"). The package
  orders one row's writes per connection — and so a knob assignment's reads and writes, and those of a MIX's name or
  color, which it writes at both of the MIX's instances — and the page makes a transport per operation, so every
  transport of one connection gives the package the same connection object (`package-transport.ts`).
- **The Guitar engine's ON.** The self-test's write-back of the engine's ON while no input holds it
  ("The input stage: on the jack and the source", its diagnostics) goes out as the package's
  `insert-fx.guitar-engine.on`.
- **A settings file's rate under Follow USB on.** During Live sync, an import made while the unit's Follow USB is
  on — the file's own, turned on by the import, or turned on at the unit while the import's confirms were up —
  writes no rate: the unit takes its clock from the computer, and the package refuses a rate written then. The rest of the file is imported, and the status line says the rate was
  not written (`status.settingsRateFollowUsb`).
- **Read.** Each is read with the package's `readSetting`, and a value it reads as an invalid response fails the
  read it is part of: Device setup's read does not open the screen, the readback's rate is a failed read
  that Fetch reports, a Live-sync start whose reads of these meet one fails, a session's re-read of the unit's
  settings, of HOME's [Sends] destination or of Software Integration stops the session, and the rate settle's clock
  read stops the write. A time zone past the city list
  or an Auto Power Off time past 20 minutes is such a value: the unit holds one written over the link, and the
  screen no longer opens on it. A knob is three reads, one per string; a failure of any fails the knob's, and so
  the screen's; the strings come back as the unit holds them, and the screen trims the unit's right padding.
- **An announced value.** During Live sync a value the unit announces at any of these addresses is read with the
  package's codec, and one it reads as an invalid response — a string among them, whatever number the shell hands
  on beside it — stops the session with that address and value
  (`refusedAnnouncement` in `device-settings.ts`, `error.announcedRefused`): the session cannot say what the unit
  holds there.
- **Console Lock outside a session.** A write outside a session — Write to device, Device setup's Apply, the Follow
  USB badge, the self-test, `--prepare-modified` — takes the package's Console Lock guard (`ConsoleLockGuard`,
  `watchConsoleLock` in `console-lock.ts`), which registers for the lock's notify over the shell's transport
  (`prepareSubscription` in `package-transport.ts`, the page's parameter subscription) and then makes one fresh,
  strict read of the lock as the run's write operation starts. A locked read refuses the run; a lock announced
  while it runs — or a value at the lock that is neither locked nor unlocked — latches the guard's stop, which never
  clears, and the router stops the run at its next command and holds every write as it does for a lock ("Console
  Lock"). The app never writes the lock.

### The recorder's state and Track Count: through the control package

The microSD recorder's state, its Track Count and whether a card is in are read through the control package (K35
"Scene and recorder observations"); the app writes none of them. The scene number and cursor and the record sources
stay the router's own reads and writes (`vdGet`, `vdSet`):

- **Read.** Both with the package's `readSetting`, on a model with a recorder only — the URX22 is never asked. The
  rate settle's two questions (`readTrackCount` and `readSdRecorderHold` in `client.ts`) take the package's value:
  the Track Count in tracks, the state as one of the six the unit reports. The readback reads the Track Count through
  its source (`readRawFrom` in `readback.ts`), which a settings import during a session answers with the plan's own
  count once the file's own is one the package reads — a count the file carries wrong is refused as it is outside a
  session. The Scene only scope does not read it: the Track Count is outside a scene, and the plan keeps its own.
- **A refused reading.** A Track Count that is none of 2 … 16 — the unit holds one after the write
  [known-issues.md](known-issues.md) "SD Rec Track Count cannot be set from software" describes as outside its range,
  and its Track Count screen then has nothing selected — and a state that is none of the six fail the read. The rate
  settle then stops the write with nothing sent, as it does on any failed read; a state outside the six was held as a
  playback before. The readback leaves the SD Rec header unread and keeps the plan's count, where a failed read used
  to be an error alone.
- **The card.** Read at a session's start and again behind the unit's writes (`readCardPresent` in `client.ts`): a
  value that is no switch's fails the read, which ends the session as any failed read does. An announced value the
  package refuses is taken from nothing, and the card is read back instead (`cardPresentOfNotify`).

## Localization (i18n)

The UI is English-first with Japanese localization. The implementation is a dependency-free,
in-house module `src/i18n/`:

- `en.ts` — the base language and the source of truth for the message shape (the `Messages` type).
  Every string in it is wrapped in one of three markers, and interpolation functions sit beside
  them unwrapped: `dev()` for a control reproduced from one of the unit's own screens, `fixed()`
  for one that is identical in every language for a reason that is not the device (most on the
  CONSOLE strip — the group separators and the two readout captions — plus the names the app gives
  a face bar's segments and a control the unit leaves unlabelled; the Terminology note below names
  each), and `tr()` for this app's
  own copy. `dev()` and `fixed()` are
  identity functions whose generic parameter keeps the value's **literal type**; `tr()` brands it
  as `Translatable`. `Messages` is `Unbrand<typeof en>`, which drops the brand — so a `tr()` slot
  becomes an ordinary `string` a translation can fill, while a `dev()` / `fixed()` slot keeps its
  literal and can only be filled by the same characters.
- **A string added without a marker widens to `string`, and that is the one case where
  `string extends T` holds** — the `_everyLeafIsMarked` assertion at the foot of the file resolves
  to an error message instead of `true` and the build stops. This is what makes the choice
  explicit at the moment a key is added rather than a translation being the silent default. It
  cannot check that the choice is *right*: a device row marked `tr()` and then translated compiles
  cleanly, so that call is stated in the pull request and confirmed by review. The contributor-facing form of
  the markers is in `CONTRIBUTING.md` "Conventions", and `README.md` carries a summary.
- `ja.ts` — the Japanese translation that satisfies `Messages`. Adding a key makes TypeScript
  require a translation in every language.
- `index.ts` — the current language state, `t()` (returns the active catalog), and
  `setLang()` / `adoptLang()` / `onLangChange()`. On startup it reads `localStorage("urx-lang")`; if absent it
  detects from `navigator.language`, with English as the final fallback. `setLang()` stores the choice;
  `adoptLang()` switches without storing it, and is what the MIDI control window uses to follow the language the
  main window relays — that window shares the main window's storage, so a stored copy would turn an unset
  ("auto") preference into a pinned one.

> **The core stays language-agnostic.** `canConnect` in `core/routing.ts` returns failures as
> `ConnectError` codes, and `deserialize` in `core/plan.ts` throws a `PlanError` (with a code). The
> UI maps them to text (`t().error[code]`). This keeps `core/` and `models/` free of i18n, so the
> Node smoke test runs without browser APIs.

The language is switched from the Preferences modal (a dropdown of native names in the
"Language & theme" section); `setLang()` notifies listeners, which re-render the static labels,
the inspector, and the open modal itself.

> **The polarity mark is Ф (U+0424), on every surface and in both languages.** It is the one code point
> that draws as a circle with a vertical bar through it, above and below, in each font the `--mono` stack
> resolves to — Menlo on macOS, Cascadia Code and Consolas on Windows; U+03C6 (Greek phi) is a looped letter in Menlo,
> U+03D5 (the phi symbol) a looped one in Consolas, and U+00D8 a slashed letter. A screen reader would announce the
> character itself as a Cyrillic letter, so every control it captions is named by its word instead —
> `Phase` / `フェーズ`, the user guide's own name for the control: the CONSOLE chip carries it as its
> name (`setNamedText`, `src/ui/glyph.ts`), the Inspector row names its pair by it with the printed Ф
> hidden from assistive technology, and a MIDI assignment on it (`ФL` / `ФR` for a stereo channel's
> sides) reads it from `midi.paramSpoken`, which the MIDI window's row and the controls on it are named
> by. A sentence that names a control by its caption — the binding, the armed control and a refused
> learn, on the app's status line and the MIDI window's, and the window's armed hint — is announced in
> its spoken form with each caption symbol read as its word (`spoken` with its `captioned` flag). Only
> those sentences are: the MIDI side marks them (`onStatus`'s `captioned`, `statusCaptioned` in the
> window's state), since a port or file name holding the same character is not a caption.
> `src/ui/glyph.test.ts` holds the captions to Ф and refuses the other marks in the sources and these
> documents. On Windows 11 (WebView2 154), read through the DevTools protocol, the chip and the Inspector
> row are drawn in the system's Cascadia Code (`CascadiaCodeRoman-SemiBold` on the chip), the bar
> standing out of the ring above and below, and Narrator with its Japanese voice read the chip as
> "フェーズ、切り替えボタン、オフ".

> **A name's marks are read as words, and only by assistive technology.** The printed text keeps
> `CH 5/6 · Source`; what a screen reader is handed spells `CH` as `C H`, reads an a/b pair as its two
> halves with the slash's word between them, a slash on its own and the middle dot `·` by their words —
> `slash` / `dot` in English, `スラッシュ` / `てん` in Japanese (`speech` in the message catalog). Read
> as printed, Windows' Japanese voice took `CH` for a country, `5/6` for a fraction or a date and `·` for
> its character name; VoiceOver took `5/6` in a sentence for a date and left `·` silent, as Windows'
> English voices did.
> `spoken` (`src/ui/glyph.ts`) builds the form, and it reaches a screen reader one of three ways, none of
> them a part with a role of its own — Narrator names that role after every such part, so a sentence
> whose marks were images read "グラフィック" after each. **A name** is the element's own `aria-label`:
> a CONSOLE strip's group, its name area, its power LED and main fader, a graph node and its shelf chip,
> a MIDI row's controls (`spoken`), and the Inspector's title, its side switch and a tuning screen's title
> (`setNamedText`). **A status line** prints the message and announces it through a live region beside
> it that holds the spoken form and is named by the same text (`setSaid`; `#statusbar-said`, the MIDI
> window's `.mw-said`) — of the region shapes read with Windows' Narrator in the English UI, only one
> named by its own text was read in the English voice alone. **The MIDI window's
> hint**, a line no role can name, and **a MIDI row's name and address cells**, whose `aria-label`
> VoiceOver does not use (it read the cell's content, `CH` as "chapter"), print their wording in a part
> hidden from assistive technology next to a visually hidden part holding the spoken form
> (`setSpokenText` / `setHeardText`). The name cell's tooltip sits on that printed part: VoiceOver reads
> an element's `title` in its printed form, as a hint a moment after the name and inside the phrase a
> table cell is entered with, and `aria-description` beside it does not stop that. **A tooltip** on a
> control the reader reaches whose spoken form differs — a mapped control's MIDI address, the gain knob's
> notes, a shelf chip's, the labels toggle's — moves to a zone hidden from assistive technology that
> covers the control, and the control is described by the spoken form instead (`setTip`). A wrapper or a
> group hands the tooltip to each control inside it, so no zone covers more than the one control it
> belongs to — a zone laid over a split ON / OFF switch took every press meant for its buttons — and keeps
> the title itself, which is not read, only for a control that cannot hold a zone (an input).
> `src/ui/midi-arm.contract.test.ts` opens every tuning screen with every control mapped and fails on a
> zone over an element holding other controls. Every ordinary E2E case
> ends by checking the page for a name, a description or such a tooltip that still holds a mark in
> its printed form (`e2e/fixtures.ts`). On both shipping engines, in both languages: VoiceOver reads a
> MIDI row's cells and such a control in the spoken form alone — the description right after the name,
> and no hint — and on WebView2, UI Automation names the cells in the spoken form with an empty HelpText,
> and gives such a control an empty HelpText and its FullDescription in the spoken form, while a control
> whose own title holds no mark keeps that title as its HelpText. `src/ui/glyph.test.ts` holds the
> readings in both languages.

> **Terminology.** Keep product / industry terms in English even in the Japanese UI: `Bus`,
> `Ducker`, `Bus send`, `Bus send (ON/OFF switch)`, `Pre-fader send`. **Those five apply to prose as much
> as to labels** — a sentence, hint or tooltip that names one writes it in English, so the same term
> cannot read `Ducker` in a heading and in kana in the line under it. The type system pins the labels
> alone: the `dev()` / `fixed()` / `tr()` marks force a string's *identity* and say nothing about which
> words a translated sentence may use, so this rule is the only thing that keeps a sentence and the
> label above it in one spelling.
> The rule reaches the Japanese documents for the same reason: they quote these labels.
> Japanese text writes the audio send `send` and does not use the Japanese noun 「送り」 (for example
> 「OFF send を隠す」); where "send" is a verb it writes 「Send できる」. 「縦送り」, a line feed in a layout, is a
> different word and stays.
> **A row that reproduces a control
> on one of the unit's own screens keeps that screen's English label, in every app language** — the unit
> is English there whichever of its three display languages is selected. That was **read off the hardware
> with its own Language set to Japanese**, screen by screen: GATE, COMP, EQ, DUCKER, OSCILLATOR, MONITOR
> and CH SETTING carry no kana at all. CH SETTING's [Color] picker prints its colours as words — `Blue`,
> `Orange`, `Yellow`, `Purple`, `Cyan`, `Magenta`, `Red`, `Green`, `LtGreen` (where the parameter table writes
> `Light Green`), `White` and `Off` — and those are the names the Inspector's swatches carry. The Japanese user guide names the same controls in English too
> (`[Attack]`, `[Hold]`, `[Decay]`, `[Release]`, `[Knee]`, `[Threshold]`, `[Gain]`, `[Frequency]`,
> `[HPF Freq.]`, `[Level]`, `[Width]`, `[Interval]`, `[Pan]`, `[Name]`, `[Color]`, and the `Assign`
> sub-menu). **The INS FX screens were read the same way**, and
> their rows are the reason the Effect Reference Guide is not the arbiter: the guide is a document and
> `dev()` names what the SCREEN prints, and on several of them they differ. The unit prints
> `Gate` on the guitar cabinet where the guide writes
> `Off/Gate`; `M.B.Comp` where the guide writes `M.B.COMP`; `L-M Xover` and `M-H Xover` where the guide
> writes `L-M XOVER`; and `Low` / `Mid` / `High` for the bands where the guide writes `LOW` / `MID` /
> `HIGH`. On Crunch and Lead the guide names the voicing switch nothing at all — it lists the two values
> and no label — while the unit prints `Type`. And one is the case no reading of a
> document could have settled — **Clean's modulation selector has no label on the unit at all**, which
> is why the app supplies its own (`Modulation`) and marks it `fixed()` rather than `dev()`: there is
> no device string for a `dev()` to reproduce. Every insert-FX row the unit does name is
> initial-capital, not shouted, which is what the guitar panel's card labels follow — and what the
> guide's shouted spellings above do not.
>
> **The FX EFFECT faces were read the same way** — Rev.R3, REV-X and the two delays,
> one face at a time, each page's captions in the order they sit. The guide is not the arbiter there
> either: it writes `ER/Reverb Delay` where the face prints `E/R Delay`. A spelling is the other
> thing the marks cannot catch — `dev()` fixes a string's *identity*, so a row that reproduces the
> right control under the wrong wording compiles and renders exactly like one that does not, which
> is why a face is read caption by caption rather than row by row as a question comes up.
>
> **A face bar segment the app named itself is `fixed()`, not `dev()`** — the multi-band compressor's
> `Main` and the SSMCS bank's `Main` / `Comp` / `EQ`. The rest of what those two bars print is not the
> app's: `Low` / `Mid` / `High` are the unit's band names, which the same catalogue entry also spells
> on a row (`Low Gain`), and `Side Chain` is a row of the unit's own SSMCS screen — so `Low`, `Mid`,
> `High` and `Side Chain` stay `dev()`. The marker cannot tell the two kinds apart on its own: it stops
> a translation at compile time and says nothing about whether the claim it makes is true.
>
> **A label of the app's own that stays English in every language is `fixed()`, not `tr()`** — a
> `tr()` whose Japanese repeats the English says nothing about whether that was meant. They are the
> terms above where they stand alone as a label (`Pre-fader send` on the CONSOLE hint and in the
> Inspector legend, the node kinds `Bus` and `Ducker`, the Inspector's `Send`), the MIDI take-in modes
> `Absolute` / `Pickup` and button types `Momentary` / `Toggle` (the words a controller's own setup
> uses), and two words that sit among the unit's English labels on the tuning screens: `Display` and
> the GEQ link's `Off`.
>
> So the whole of those seven screens is untranslated: the GATE / COMP / DUCKER rows including
> `Range` and `Ratio`, the EQ band, filter type, frequency and gain, the input HPF frequency, the level
> and pan / balance rows, the oscillator block with its bus assigns, the monitor block, the CH SETTING
> name and colour, and the matching MIDI control names. It does **not** extend to the app's own vocabulary
> — section headings, the legend, the node and connection kinds, status and error text are all translated,
> and so is any sentence, hint or tooltip — **except where it names one of the five terms above, or a
> control from one of the unit's own screens**, both of which stay English wherever they appear. That
> second half is why a translated sentence still writes `MONO`, `MONITOR`, `STEREO`, `Rec Point`,
> `PRE` and `POST`: they are the unit's labels, and the rule below does not stop at the row that
> reproduces one. A tooltip that spells out a device
> abbreviation keeps the unit's own wording (`C.INT` → `Cue Interrupt`), and so do the MIDI takeover
> mode names (`Absolute` / `Pickup`), which name a controller behavior the same way the button
> behaviors do. The CONSOLE strip group separators (`INPUTS` / `BUS / FX` / `MONITOR` / `MASTER`) stay
> in English for a reason that is layout rather than terminology: they are set in vertical writing mode,
> where a full-width glyph is as wide as the column itself, so translating one moves the rack's geometry
> and not only its wording. The readout captions under each strip (`FADER` / `METER`) follow them, so
> that the strip does not carry one translated word among English ones — which is the whole of the
> exception, and the reason the tuning screens' heading over the same meters IS translated
> (「メーター」, after the user guide's own "Channel meter" / 「チャンネルメーター」). The visible canvas element is a **node**; reserve "module" for software modules
> (`src/i18n/` etc.). The legend groups the wire kinds under "Connection types" and the node kinds
> under "Nodes".

### Error codes

The same rule applies past the app's own edges: a failure raised outside the UI layer carries a
**stable kebab-case code**, not prose. The message is either the bare code or `"<code>: <detail>"`,
where the detail is the technical part only the source can supply — an OS message, a parameter
address, a broker URI. An OS message comes in the language the OS words it in, not the app's: the
detail after `file-io:` is English on macOS and follows the Windows display language on Windows, so
Japanese there is the expected reading and not a defect. Both sides of the shell raise them:

| Source                          | Codes                                                                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src-tauri/src/lib.rs` (file IO) | `file-not-found`, `file-denied`, `file-io`, `file-bad-extension`, `file-no-temp`                                                                                                       |
| `src-tauri/src/vd.rs` (broker)  | `broker-unreachable`, `no-device`, `multiple-devices`, `control-worker-gone`, `not-connected`, `device-lost`, `broker-closed`, `broker-timeout`, `broker-unresponsive`, `broker-rejected`, `broker-rejected-read`, `broker-bad-response`, `broker-io`, `notifications-lost` |
| `src-tauri/src/midi.rs`         | `midi-port-not-found`, `midi-output-not-open`, `midi-init-failed`, `midi-open-failed`, `midi-send-failed`                                                                              |
| `src-tauri/src/keepawake.rs`    | `keep-awake-failed`, `keep-awake-unsupported`                                                                                                                                          |
| `core/storage.ts` (export)      | `png-encode`, `canvas-unavailable`, `svg-rasterize`                                                                                                                                    |
| `core/control/live.ts` (converge) | `converge-failed`                                                                                                                                                                    |
| `core/control/device-write.ts` (the control package's checks) | `effect-mismatch`, `follow-usb-on`, `recorder-busy`, `broker-rejected-read` (a read a write makes first, refused: at that read's address, nothing sent) |
| `core/control/device-read.ts` (the control package's reads), `core/control/console-lock.ts` (the lock's read as a watch starts) | `broker-rejected-read`, at the address of the read the unit refused |
| `core/platform.ts` (notification fetch) | `notifications-lost`                                                                                                                                                           |

`errorText` (`i18n/index.ts`) resolves a code against `error.shell` and hands the detail to the
entries that take one; an unrecognized message passes through unchanged, so an unexpected JS error
is still reported rather than swallowed. Every site that embeds a cause in a localized frame goes
through it — otherwise "Save failed: …" would end in an English sentence in the Japanese UI. The
aggregated error lists `core/control/*` builds for its Markdown reports keep the codes verbatim:
those reports are diagnostics, where a stable code carries more than prose would.

What passing through resolves to depends on the value: `split()` takes `.message` from an `Error` and
`String()`s anything else. A `DOMException` — what a cancel arrives as — therefore reports as
`aborted` where it inherits from `Error`, and as `AbortError: aborted` where it does not. WebView2 on
Windows (in the running app) and WebKit and bare V8 on macOS answer the first way; jsdom builds it in
another realm and is the only one that answers the second. That is why `error-text.test.ts` pins the property they share rather than either literal —
pinning a literal here would pin the environment instead of the app.

## Display themes

The UI has a studio-rack aesthetic modeled on pro-audio gear, with two palettes (dark and light)
selected by a three-way theme **mode**: `light`, `dark`, or `auto`. The mode persists to
`localStorage("urx-theme")`; a fresh install defaults to `auto`, which resolves to a palette from the
OS color scheme (`prefers-color-scheme`) and re-resolves live when the OS scheme changes. The mode
is picked in the Preferences modal (the "Language & theme" section); `resolveTheme()` maps the mode
to the applied palette.

The palette is split into two layers, kept in correspondence per theme:

- HTML elements (toolbar / inspector / background) — CSS custom properties in `src/style.css`
  (`:root` is dark, `[data-theme="light"]` is light; the attribute is set on `document.documentElement`).
- SVG nodes / wires — `PALETTES.dark` / `PALETTES.light` in `src/ui/graph.ts`. `setTheme()` re-renders.
  Light-theme nodes also get a soft drop shadow (`#node-shadow` filter) for physical lift.

The connection and node colors live in both layers: wire colors as `--w-*` (CSS) / `PALETTES.wire`
(graph.ts), and node-rail colors as `--rail-*` (CSS) / `PALETTES.rail`. The inspector's empty-state
**legend** reads the CSS variables, so it labels exactly the colors the graph draws and follows the theme.
Where one swatch stands for two things the canvas draws alike, the row's text says which: the Bus send row
names TO ST and the oscillator as on/off only (`sendSwitch`, no level), and the Rec Point tap row says the tap is a
channel's — a recording taken from STEREO or a MIX bus leaves that bus's right edge like any other route.

**Six connection kinds share three wire colors.** `WIRE_GROUP` in graph.ts maps each `ConnectionKind`
to one of `select` / `send` / `out`, and both layers are keyed by that group rather than by the kind:
`source` and `key` are `select`, `send` and `sendSwitch` are `send`, `patch` and `record` are `out`.
The three merged distinctions are already carried by geometry — a `key` is a `source` that lands on a
ducker, a `sendSwitch` is a `send` with an on/off, a `record` is an output selection that lands on a
microSD track — so a hue spent on each buys nothing and costs separability: under
deuteranopia, a palette with one hue per kind puts `record` and `source` 1.6 apart in OKLab (x100), which is to
say the same color. `WIRE_GROUP` is `Record<ConnectionKind, WireGroup>`, so a new kind does not compile until it is
placed; the read site takes no fallback, because a fallback such as `?? "#888"` would draw a missed kind in grey
with no halo and say nothing.

> As with model/rule consistency (device-model.md ↔ models/), **keep the theme palette in sync
> between the CSS variables in style.css and `PALETTES` in graph.ts** — wire (`--w-*` ↔ `PALETTES.wire`),
> node rail (`--rail-*` ↔ `PALETTES.rail`), the page background (`--canvas-bg` ↔ `PALETTES.canvasBg`),
> and the surface colors. The background pair is the one with no on-screen tell: the page reads the CSS
> variable, while an export under a *fixed* theme rasterizes `canvasBg` instead — so if the two drift, only
> the exported PNG/PDF is wrong, and only for the theme that is not the active one.
> The `--w-*` variables back the legend swatches and the inspector routing-list dots (`.dot-select` /
> `.dot-send` / `.dot-out`, named for the group rather than the kind). One more reader sits outside the
> graph entirely: the MIDI window's ganged-row rail borrows `--w-send` to mean "these move together",
> which a grep for "wire" will not find.
> **These pairs have a test.** `src/ui/palette.contract.test.ts` parses style.css and holds every `--w-*`
> against `PALETTES.wire`, refuses an orphan on either side, and pins `WIRE_GROUP` itself — re-splitting a
> group has to be a decision, not a drift. It also holds `--warn` against `PALETTES.warn`, the colour of the
> board's OFF / "?" badges and warn frames, every `--rail-*` against `PALETTES.rail` (refusing a token for a
> kind the palette does not paint), and `--canvas-bg` against `PALETTES.canvasBg` — the pair that would
> otherwise drift unseen until a fixed-theme export.

> **What a theme switch repaints, and what it does not.** `applyResolvedTheme()` in `main.ts` is the
> funnel for surfaces a CSS variable cannot reach on its own: the SVG graph (built from a palette) and
> an open tuning screen's plot (a canvas that reads its theme tokens once per render — and auto mode
> can flip underneath it with no press at all). **The CONSOLE is deliberately not in that funnel, and
> that rests on an assumption.** Its scribble ink is not a stylesheet value: `inkOn()` picks black or
> white from the ground it lands on, and for a strip wearing a rail colour that ground is a theme token,
> so the inline ink a switch leaves behind was computed
> against the ground that just left. It is harmless today, because **all five rails resolve to
> white in both themes**, so the stale answer is the right one. Move a rail to a ground where the two
> themes disagree and it becomes a strip inked for the theme that left; the fix is one
> `consoleView.refresh()` in that funnel, at the cost of one strip rebuild per switch.

PNG and PDF export (`core/storage.ts`) paint the background from the export palette — the active
theme by default, or the fixed theme chosen in Preferences (the export clone renders under that
palette; see the Preferences section). The PDF is a hand-built single-page document embedding one
FlateDecode image (deflate via the platform `CompressionStream`), so no runtime dependency is added.

**The macOS title bar is painted by the system rather than by this app, and which one it paints is
decided by a value inside the binary.** macOS 26 reads the macOS SDK version recorded in
`LC_BUILD_VERSION`: 26 or later gets a title bar that blends with the page beneath it, so it follows
the theme; an older one gets the system's opaque bar, which does not. The linker fills that field
from whichever SDK the build ran under, which makes it a property of the build machine rather than of
the product — a `pnpm tauri dev` build under Xcode 26 and a release packaged on an older runner image
then disagree, with nothing in the repository saying they should not. `src-tauri/.cargo/config.toml`
states the value instead, and cargo applies it to both (see "Build and distribution").

## Windows high contrast (forced colors)

A Windows contrast theme turns on the CSS `forced-colors` mode, which replaces every background and
every text colour with a handful of OS system colours, deletes `box-shadow` outright, and paints an
opaque backplate behind text. Anything this UI says with colour alone stops saying it: without
the rule block, the default board's 51 lit chips and 73 unlit ones all compute to the same
colour — one rectangle each, with no way to tell an engaged control from an idle one.

Two mechanisms survive, and the one `@media (forced-colors: active)` block in `src/style.css` is built
from them. Nothing in it touches a declaration used outside the query, so the ordinary themes stay
pixel-identical.

- **An outline.** An engaged control takes `3px double CanvasText`, a weight that keeps its three
  pixel rows distinct under the system palette (the other widths of a double border are untested).
  Two controls take it without changing size: the FOLLOW USB badge gives the rim's extra width back out
  of its padding, and the INS FX popover's held row draws it as an inset outline, which turns dashed while
  the keyboard focus is on that row, since the focus ring and the held state share the one outline. Anything whose job is to mark a position or a path — the knob
  pointer, the fader and mini-fader cap bars, the 0-dB lines, the slot each cap rides in, and the
  parameter sliders' track — trades its fill for an outline of the same geometry. Making the knob pointer an
  island instead does not keep its fill: with `forced-color-adjust: none` on the pointer, its computed
  background returns to the authored amber and nothing on screen changes.
- **An island.** A surface whose colours ARE the reading — the scribble's device colour, the meters'
  green/yellow/red zones on the CONSOLE **and on the tuning screens' lanes**, the board's whole
  vocabulary of wires and rails — opts out with `forced-color-adjust: none`. Forcing those into two
  system colours would not raise contrast, it would delete the information. The board additionally
  takes a rim so the island still has an edge. The property inherits, so `.gt-slot` covers a lane's
  sides, bar, shade, peak and threshold cap at once. The inspector's keys to those colours are islands
  too — the legend's and the routing list's dots and the node-colour picker's swatches — each with a
  `CanvasText` edge, and the picker's selection ring and focus ring restated in system colours, which
  still resolve to the contrast palette inside an island.

A third mechanism exists but is narrow: a **system** colour may still be used as a fill. The fader caps
and the slider thumbs take `background: Canvas` for one reason only — to keep occluding the track they
ride over the way an opaque handle does in the ordinary themes, which is the layering the 0-dB rule is
written against. An *author* colour cannot be used this way; the mode replaces it. An outlined track
without this is worse than no rule at all: the line reads straight through the handle. The status dots
are the other use: a section's ON LED, Device setup's pending-edit dot, learn mode's already-mapped dot
and the collapsed SENDS header's active-send dots are a fill and nothing else, so each paints
`CanvasText`, and the unlit LED keeps a `CanvasText` rim so its place still shows.

Two traps are worth stating.

- **A part repeats another part's grammar under its own selectors**, so a rule naming one does not
  reach the other. `.con-vfad` shares the groove / cap / 0-dB grammar with `.con-fader` by convention,
  so a block naming only `.con-fader` leaves the mini-fader without its 0-dB line and its cap bar. The
  same holds on surfaces far from the fader: the tuning screens' meter lane is the CONSOLE meter's
  grammar, and the parameter slider's track is the fader groove's — and a part the block leaves out is
  invisible until a real contrast theme is on screen.
- **A state's own rule can out-specify the block.** A media query adds no specificity, so
  `.con-scol.off .con-vfad .cap::after` (four classes) beats `.con-vfad .cap::after` (two), and without a
  rule of its own in the block a send column that is switched off keeps a filled bar. Every state that repaints one of these parts
  has to be named in the block.

`e2e/forced-colors.spec.ts` pins all of the above under Chromium's emulation of the mode and asserts no
absolute colour — the values belong to the OS theme, not to this app. What the emulation cannot answer
holds in a real Windows contrast theme in WebView2: the system colour
values are unguessable from their names, the opaque text backplate makes the usual
`Highlight` / `HighlightText` idiom unreadable, `3px double` resolves as three distinct pixel rows, and
the meter island keeps its three zones. The tuning-screen lane and the slider track hold the
same way under hcblack and hcwhite. The later rules hold in hcblack, hcwhite, hc1 and hc2, each told apart by shape:
the pressed view tab alone wears `3px double`; the INS FX popover's held row is `3px dashed` with the
keyboard focus on it and `3px double` beside a `2px solid` ring once the focus moves to the next row; the FOLLOW
USB badge keeps one box size between its dashed rim and its double one; the Inspector's section LEDs keep a `1px solid` rim, filled only when lit; and the board
node's `focus-ring` is drawn.

**A locked control is a question this block does not answer**, because `opacity` is one of the few things
forced colors leaves alone, so the read-only dims written elsewhere are supposed to survive it. They do: a
locked select stays separable in pixels from its unlocked state under every one of the four Windows contrast
themes. Every theme's locked face moves toward its own ground — which is what both the authored
alpha and the substitution below do — and hcwhite is the only one where that shows as a **rise**, because
it is the only theme whose ground is brighter than the control. So the difference survives the mode and
this block needs no restatement of the lock; whether it *reads* to an operator is not known. The engine
also substitutes on its own here: a disabled select's text and border become `GrayText`, and, with the
authored rule withdrawn through the stylesheet, the computed opacity is **1**, where
the same withdrawal in the ordinary themes leaves **0.7** of the engine's own — so under forced colors the
engine supplies none of its own, and the authored dim is the whole opacity signal, added to that
substitution rather than replacing it. The launcher caret goes the other way on purpose, and the
stylesheet has to say so by hand for the same reason: the mode would leave its authored dim standing, so
the forced-colors block **drops** it and draws the caret at full strength (`e2e/forced-colors.spec.ts`).
That dim encoded a step against a NEIGHBOUR, and the mode paints the two the same colour — leaving the
step nothing to say and a legibility cost to pay; a lock's dim encodes one control against its own
unlocked state, which the mode leaves intact.

One case in that spec reads painted pixels as well as computed styles. A range input's track and thumb
are `::-webkit-` pseudo elements whose author declarations this engine does not report through
`getComputedStyle`: the rule that draws the track computes to `0px none` while the track is on screen.
The DevTools protocol does reach them — the input's user-agent shadow tree carries the two as `#track`
and `#thumb`, and `CSS.getComputedStyleForNode` on those returns the forced-colors values (the track
`1px solid`, the thumb an opaque Canvas fill) — so the case asserts the two
declarations there, and each assertion fails with its own rule removed. What it reads from the pixels is what no declaration states: that
the painted thumb covers the painted track.

Its border-width assertions ask for **more than zero**, not for at least one pixel. A 1px border is snapped
to the device pixel grid and reported as its used value, so at a 1.25 display scale `border-top-width`
comes back as `0.8px` on Windows — invisible to this suite, which always runs at a scale
factor of 1. The intent is that a border exists; a floor of 1 quietly assumes the ratio the emulation
happens to use.

## CONSOLE view (mixer-style level overview)

Alongside the node graph (GRAPH), a second view surveys the same plan as mixer-style vertical strips.
The GRAPH / CONSOLE toolbar tabs switch between them; while CONSOLE is shown the graph and inspector are
hidden (`setView` in `main.ts`). `src/ui/console.ts` lays strips out in INPUTS / BUS · FX / MONITOR /
MASTER groups, scrolling horizontally (there is no shared left ruler). The fader zone is three columns —
a **fader** (a real-console thin slot + cap; the cap position is the value), a **dB scale**, and a **level
meter** — the meter shares that one scale: the signal ladder (signal only while Live sync streams)
maps each dBFS reading onto the same travel as the matching dB tick, its **top at the 0 dB mark** and its
bottom at the lowest real detent (−96 dB). The ladder is split into **three color zones — green / yellow / red** keyed to
**absolute dBFS** (not the lit height): green ≤ -18 dBFS / yellow -18 to -9 dBFS / red -9 to 0 dBFS. The boundaries
match the EBU R68-2000 reference levels (alignment level -18 dBFS / permitted maximum level -9 dBFS); the threshold
constants live in `core/meters.ts` (`METER_GREEN_TOP_DB` / `METER_YELLOW_TOP_DB`). A separate **OVER box** sits just
above the 0 dB top (clipping ≠ the level ceiling); it lights red on a device clip via a per-channel over latch and decays over ~1 s.
On a **stereo** tap (`isStereoTap` — the tap carries a second `r` meter address), the ladder and OVER frames stay undivided but each hold **two bar
columns and two clip cells** (`.mtrcol.l/.r`, `.lit.l/.r`, a 2px centre gap between), so L and R meter and clip independently; a mono strip keeps a
single column. The strip's meter state is a `MeterLane[]` (one entry mono, two stereo) that `paintMeters` steps by index (lane 0 = L, lane 1 = R). The scale
follows each strip's range and aligns its top/bottom to the fader travel, so one ruler reads both the fader
and the meter (a functional scale, 10/5/0/-5/-10/-20/-40/-∞); the 0 dB line crosses the fader cap centre,
and the −∞ tick sits at the very bottom of the travel — the fader's off position, one notch below the
−96 detent.
Strips whose fader/meter top out at 0 dB (the meter-only STREAMING and OSCILLATOR strips) drop the
unreachable +5/+10 ticks. Each tick centres its digits with the minus sign hanging left, so `10` and
`-10` line up vertically. Above the zone the scribble shows two lines — **node name + device CH SETTING
name** (the monitor buses carry no CH SETTING name, so their second line names the linked PHONES output instead —
`Phone 1` / `Phone 2`). Left of the name sits a **power LED** — the LED is a button toggling the
node master ON/OFF (see the inactive-dim note below). Its hit area reaches from the strip's own top-left corner across
to where the name text starts and down to the chip row, so it covers the start of the device-name row; the name text is
not part of it. On a stereo channel the name is the button that switches the side the strip shows: its hit area is the
rest of the scribble, under the LED's, and the shown side's number is underlined, both numbers at the name's full ink
("CH 5/6" with the 5 underlined while CH 5 is shown) — a faded digit on the channel's own colour falls under every
contrast floor, and it names the other half of the pair rather than a control out of use. It arms no MIDI control.
A strip whose own node a device read could not read carries a **`?`** on the scribble's top-right corner — the mark
the board puts on that node — and says so to a screen reader on the strip itself; the strip is not dimmed, since a
dimmed strip already means one whose master or rate holds it. Below it sit two 2-column chip groups: (1) channel / input (HA) — **MUTE**, only on the strips that
send to STEREO (channels, FX channels, MIX buses): it drives that fixed → STEREO send's ON/OFF — an **input /
FX channel's → STEREO assign ON** (firmware V1.3, the post-fader SEND TO STEREO switch) or a **MIX bus's
MIX → STEREO TO ST switch** (`params.on`, muted = TO ST off) — never the node master (channel ON / FX-channel ON /
MIX ON), which is the scribble power LED. STEREO and the MONITOR buses have no → STEREO send, so they carry
no MUTE chip; their master ON is the power LED alone. A MONITOR
bus also carries **CUE Int** (`cueInterrupt` → `MONITOR_CUE_INTERRUPT`, ships ON) and **MONO** (`mono` →
`MONITOR_MONO`, ships OFF) chips. Every cuable strip (the channels, the FX channels, the MIX buses, STEREO and
STREAMING, whose CUE takes the slot beside its DELAY) carries a **CUE** chip right of the MUTE — first in the row
where there is no MUTE — lit in the CUE colour while the strip is cued. It switches the unit's [CUE] rather than
the plan, so a press commits nothing; with no Live-sync session it is read-only and stays a MIDI-learn target.
While anything is cued, a MONITOR strip whose Cue Interrupt is on is framed in the CUE colour and its CUE Int
chip is painted in it. The frame is drawn on a layer over the strip's contents, so the readout's cell borders do
not cut it, and gives way to the strip's own focus ring. During Live sync such a strip also **meters the CUE
bus** (`cue-over`, `setCueOver`), whatever level the CUE bus carries — a cue of something silent shows its floor:
the CUE bus's meter stands where the meter stood, 3.5px closer to the scale, inside a 2px ring in the CUE colour
held 1px off the ladder and the OVER box, so the ring borders the panel on both sides; the readout's METER cell
reads the CUE bus under a CUE caption, both in the CUE colour; and the monitor's own meter stays as a 5px frameless
line at the strip's right edge, ending inside the strip's frame, which is drawn over the strip's contents. What the CUE column and the line add to the row is taken back by the line's right margin, so
the fader and the scale do not move. A monitor whose Cue Interrupt is off, both monitors with nothing cued, and every
strip with Live sync off are laid out as before, and the STEREO strip never changes. The switch is made in place on
every cue change, on a press of C.INT and on every start and end of a session (`syncCueOver`, from `syncCues` and
`setLive`), and a strip built while its monitor plays the CUE bus is built showing it. Only a model whose CUE bus
meter the app reads carries the CUE column (`cueTap`, from the model registry's `cueMeter`): all three, the URX44 on
the URX44V's footing. Then +48V / Ф /
HPF on a mono channel (+48V and Hi-Z are the jack's it reads: Hi-Z where that jack carries it, neither on a source
or on no source) or one Ф on a stereo channel, which inverts the side the strip shows (`phaseL` / `phaseR`,
gated by `channelControl`); (2) the processing
chain GATE → COMP → EQ → INS FX, plus EQ + DUCKER on stereo channels (toggling the `duckerOn` of the ducker
node hung under them). A mono channel in SSMCS mode carries **SSMCS** between GATE and COMP — the morphing
strip's own master, and the one head chip whose value is a level down in the plan (`ssmcs.on`), so the strip
writes it itself rather than through the flat-key chip writer. A MIX bus adds a full-width **Pan Link** chip on a row
of its own under the two groups, the switch on the unit's MIX channel screen: live under BUS Type VARI, where turning
it on also sets each send's pan into the bus to its source's own PAN / BAL, as the Inspector's switch does, and
drawn read-only under FIXED with the reason on its tooltip; under either BUS Type it is a MIDI-learn target (`bus.mixN/panLink`). An odd group gets an invisible spacer so its last chip never stretches to
full width. At the bottom (knobs bottom-aligned) are rotary knobs (`addKnob`/`wireKnob`, drag / arrow keys)
— channel **Gain** (A.Gain of the jack, or D.Gain of the source, the channel reads; none on no source — while the
jack's Clip Safe is holding the gain down, as the unit announces, the A.Gain label reads SAFE and the value
and the knob's rim take the warn colour, which the Inspector's Clip Safe ON takes too) **and
PAN/BAL** (the CH→STEREO send's pan, L63–C–R63), the **master BALANCE** on the STEREO
master and MIX buses (the bus output's L/R balance, `nodeParams.pan`; it keeps the
`BAL` label even under Pan Link), or the **PHONES level** (a 0–10 non-dB
scale) on the monitor buses (PHONES 1 ↔ mon1, PHONES 2 ↔ mon2, independent of the monitor fader, so no extra
tab). A knob's indicator can place specific values at the horizontal (`KnobSpec.angle`, left = -90° / right =
+90°): PHONES 2.0/8.0, A.Gain +8/+55, D.Gain -14/+15, OSCILLATOR LEVEL -50/-8. Double-clicking a fader cap or
a knob resets it to the **factory value** (from `defaultPlan`; a gain knob takes its jack's or source's).

**Pressing the main fader** — a press that lands **on the cap grabs it where it is** and writes nothing; a
press on the **bare track jumps** the cap centre to the pointer, which is what an `<input type="range">`
does when clicked away from its thumb (the mini-fader has no jump at all — one pixel there is most of a
detent; see [console-sends.md](console-sends.md)). Either way the rest of the gesture is **relative** and
measured against the cap's own travel — the fader element's full height, since `--pos` is a percentage of
it under a `-50%` translate. One absolute mapping over the *groove's* inset span (`height - 12`) for both
halves would make the press position agree with the cap at mid-travel only and put a plain press
on the cap's edge up to 1.7 detents out at the default window size (3.6 at the minimum one) — reaching the
unit, live, before the operator had moved. The SENDS mini-fader's drag is measured against its own full height
the same way, so a pixel dragged is the same share of the level on both faders. The channel tuning screens' threshold cap has the same split
(`dyn-screen.ts`: the cap's own listener grabs it, the slot's jumps and defers to the cap with
`e.target === cap`), so the two surfaces share one press grammar.

The ordinary tier pins this in Playwright's Chromium (`e2e/console.spec.ts`) and **nothing pins it in
WebKit** — every `@webkit` case in the race tier is about a strip rebuilt under a live pointer or about the
chord/focus matrix, not about the press. No tier runs the shipping WebView2, and **it behaves the same
way**: a press on the cap leaves the readout unchanged, a press on the bare track puts the cap centre under
the pointer, and a drag from a grab moves the cap by the distance dragged — for the `mouse`, `pen` and
`touch` pointer types alike, where the tiers only exercise the first. One thing
belongs to touch alone: a **double-tap is a `dblclick` there**, so two taps on the cap inside the
double-click interval hit the factory reset above, while the same two taps further apart than that interval
leave the fader where it is.

**Fine-tuning (hold Shift)** — the controls whose device parameter has a verified fine grid tighten their
step while Shift is held, mirroring the hardware's push-and-turn fine mode (the V1.5 user guide describes it as Coarse / Fine operations, without naming the parameters that take it): the tuning screens'
EQ band Gain and COMP Gain sliders step 0.1 dB (coarse 0.5 dB), and the STREAMING TIME knob steps 0.02 ms
(coarse 1.00 ms; the fine step is fixed — it does not follow the sample rate, matching the device). Every
fine-eligible control carries a printed `FINE` legend at all times — silkscreen-dim, so eligibility reads
before any interaction, and placed so it can never shift the control's layout by appearing (pinned
beside the static label in the tuning screen's row — anchored to the value readout it would jitter with the
value's digit count — and floated in the whitespace above the console knob); while armed it lights
amber on the hovered / focused control. **At all times includes while the row is locked**: a value the
device has taken over (`Device-driven`) keeps its legend, ahead of the tag that says so — the legend
describes the parameter, not who is holding it, so it is not a lock indicator, and one that came and
went with the lock would move the label block it sits in. There it dims with the row and never lights,
since the slider refuses the gesture it describes. `ui/fine.ts` tracks the key globally:
it toggles the `.fine-mode` root class (the tag CSS) and swaps the `step` attribute of every
`input[data-fine-step]`, so native slider drag, arrow keys and the wheel all inherit the fine grid; the
console knob reads the modifier per event (drag rebases when Shift flips mid-gesture, so entering or
leaving fine never jumps the value), and its keys and wheel step to the adjacent grid point in the
direction of travel, so a value fine mode left between two coarse points moves one point, not two (the
drag and the double-click reset keep the nearest point). Faders, sends and every other parameter keep their normal grids — the
device has no fine mode there, so `LEVEL_STEPS_DB` remains the full settable set. The level rows step the same way on
both surfaces: the CONSOLE faders and the Inspector's Level sliders (a bus master, MONITOR, every send) take their
keys and wheel through `stepLevel` from the plan's own value, so a level a loaded plan or a device read keeps between
two detents moves to the adjacent detent in the direction of travel rather than past it from the nearest one, and a
drag lands on the nearest.

- **Meter point (per-strip tap)** — a node exposes several observable meter tap points along its signal
  chain, and each strip picks which one its meter (and the live readout) shows. An amber badge — carrying a
  meter-bars glyph so it reads apart from the send-tap PRE/POST chip — above the
  meter opens a vertical signal-chain popover (`con-tappop`, listed in flow order, active tap highlighted —
  a `menu` named METER POINT, with the badge reporting `aria-expanded`);
  it is position-fixed so it escapes the strip scroll container. Tap → `meter_id` was confirmed on the
  device against the block diagram (`core/meters.ts`; the stereo-channel maps are per-model — `NODE_TAPS_URX22` / `NODE_TAPS_URX44`, with URX44V aliasing the URX44 map — because the meters are indexed by stereo-pair position and the URX22's first stereo channel is CH3/4, confirmed on real URX22 hardware): mono channels INPUT → PRE GATE → PRE COMP →
  PRE EQ → PRE INS FX → PRE FADER → POST; stereo channels INPUT → PRE FADER → PRE DUCKER → POST (no
  HPF/GATE/COMP/INS FX, and the LEVEL sits before the DUCKER); output buses PRE EQ (sum) → PRE FADER →
  PRE INS FX → POST; FX channels INPUT → PRE FADER → POST, where INPUT is the mono send sum reaching the
  effect and PRE FADER is the effect's own stereo output. On URX22, each FX channel's POST follows its own
  level, independently of the other FX channel. Monitors and the oscillator are single-meter and have
  no selector. On URX22, the oscillator meter follows the generator's ON/OFF and Level even with no output
  bus assigned. STREAMING and the OSCILLATOR have device meters but no level fader, so they are **meter-only
  strips** (`buildMeterOnlyStrip`: a live meter with no fader, no set-level readout, and no tap selector). The
  **OSCILLATOR**'s on/off is the scribble power LED (`osc.on`, normally OFF, so its strip rests dimmed until
  switched on); it carries a **LEVEL
  rotary knob** (−96…0 dB, the shared device level; its indicator's horizontal marks read -50 left / -8 right)
  in place of a fader; **STREAMING** carries a **DELAY on/off chip** (`delay.on`) and a **TIME knob** (the delay
  time, 1…1000 ms), both MIDI-learn targets (`delayOn`, `delayTime`). The knob moves the way the unit's own Delay Time knob does: a key or a wheel notch moves
  exactly 1.00 ms and holding Shift exactly 0.02 ms, each keeping the hundredths (45.86 → 46.86), so a held
  odd centi-ms stays odd (3.41 → 4.41, and 3.43 with Shift); a drag keeps its own mapping and lands on the
  0.02 ms grid, halfway up; and it stops at 1.00 and 1000.00 ms (`KnobSpec.grid`; LEVEL, PAN and the gain
  knobs snap to their step). The inspector's Delay Time row steps 0.02 ms the same way — a key or a
  wheel notch moves the held value by exactly 0.02 ms, so a value off the grid prints, is written and steps
  as itself, and a drag lands on the grid. The chip and the knob are what make the
  otherwise-bare head read as a purposeful strip. The choice persists per model in
  `localStorage` (`urx-metertap`). The readout has two captioned cells: **FADER** (the set level, white) and
  **METER** (the selected tap's live value, amber); default tap = the most downstream point.
- **Shared edit path** — fader / chip / gain edits mutate the plan directly and flow through the same change
  funnel as the graph and inspector (`markChanged` → `live.schedule()`), so live device sync mirrors a
  CONSOLE edit through the same snapshot diff. CONSOLE re-renders only the edited strip itself, avoiding a
  full rebuild mid-drag; returning to GRAPH reflects the edits via `graph.repaint*`.
- **A re-render keeps what the DOM was carrying** — a full render (`render()`) replaces every strip element,
  and some edits still take it (the power LED's per-strip dim, a linked partner) as does every device-follow
  read-back. The transient state those elements held is carried across the rebuild rather than lost with them:
  each strip's meter ballistics move onto the fresh lanes when it still meters the same tap (`carryMeterState`,
  shared with `refreshStrip`), and keyboard focus is handed back to the same control (`captureFocus`, matched
  by strip id + the control's own identity (`data-ctl`), dropped when the rebuilt strip no longer offers that
  control to the keyboard — a chip a lock turned read-only, an opener the rate withheld — and dropped when the plan
  itself was replaced — a file load, a model switch — since the control it stood on belongs to the plan that
  is gone, and a key still held there must reach nothing in the one that took its place).
  The strip rack's scroll offset carries itself and is deliberately not saved and restored: the new strips are
  built off the document and swapped in with one call, so the rack is never laid out holding only part of them
  and the offset is never clipped — not even when a read made during the build (the rail inks the scribble
  strips take from the computed root) has the engine lay the page out first — and the restored
  focus passes `preventScroll` so it does not drag an off-screen control into view. Rewriting the offset around
  the rebuild instead reads and writes `scrollLeft` against a dirty tree, forcing a synchronous layout of the
  whole rack — ~25 ms per render on WKWebView (against ~2 ms on WebView2) where a full render is
  ~6 ms without it — on the path Live sync takes for every read-back reflect. Both halves are engine behaviour
  rather than app logic, so the bench's `scrollCheck` (`scripts/meter-bench.mjs`) re-checks them on WKWebView
  each run; the E2E suite pins the same contract in Chromium. The rebuilt meters are then redrawn in the same
  task (`redrawMeters`, narrowed
  to the one strip on the single-strip path), so no frame ever draws them undrawn — bars at the floor,
  readout "—". The redraw writes the state the meter already holds without advancing its ballistics
  (`paintStrip(…, step: false)`); only the animation loop ages them, on its own clock. The single-strip path
  needs it most: the numeric readout is throttled to every few frames (~1/6 s) while a device-side sweep
  rebuilds the strip at up to 20 Hz, so without a redraw the value flickers against "—" for the whole sweep.
- **Levels only (no routing)** — CONSOLE adjusts the levels of existing sends / paths; it never adds or
  removes connections (routing stays in the graph). The SENDS-rack mini-fader only mutates an existing
  connection's `params.level`, so lowering a send to -∞ keeps the wire (the strip stays). On a strip holding
  an effect the INS FX face switches the insert's bypass (`insertFxOn`) and leaves the selection alone; on a
  strip holding nothing it opens the type list, and an effect is selected only in that list
  ([channel-tuning.md](channel-tuning.md) "Reaching it from a strip").
- **SENDS rack** — the head always shows the MAIN control set; every strip's MIX/FX sends live in a
  per-strip **SENDS rack** between the head and the fader zone (spec: [console-sends.md](console-sends.md)).
  The rack has one fixed column per model send slot (order FX 1 / FX 2 / MIX 1 / MIX 2 = `SEND_TARGETS`, a
  shelved bus drops its column on every strip), each an **enable chip** (`params.on`, amber = active, ON
  polarity), a **PRE button** (`params.tap`; a CH → FX tap the device cannot accept is shown read-only while
  live — `sendTapWritable`, see [known-issues.md](known-issues.md)), and a **vertical mini-fader**
  (`params.level`, relative drag snapped to the level_gain grid). A send into a FIXED MIX bus keeps its ON alone,
  as the unit's SEND TO screen does: the PRE place stays empty and the fader keeps its groove with no cap, reading
  `Fixed`. A strip
  with no sends (MIX / MONITOR / STEREO / OSCILLATOR / STREAMING) renders a dimmed `SENDS` header only, and
  meter-only strips get the same spacer, so fader tops stay aligned. The header swaps its `SENDS` label for a
  value readout (`MIX 1 -3.2` — the tap is read off the column's own PRE button) while a column is
  touched, and a full-width **PAN ▾** button opens the
  **SEND PAN popover** below it — the MIX sends' pan as rotary knobs (FX sends are mono; a FIXED MIX keeps its
  column's place and name with no knob, and under Pan Link turning one moves the strip's own PAN / BAL, the column
  tagged `Pan Link`). Clicking any `SENDS` header collapses/expands every rack together (a `sends-collapsed` host
  class, persisted in `localStorage` `urx-sends-open`), showing one amber dot per active send when collapsed.
  When any node's **master is off** (the power LED off — channel / MIX / STEREO / MONITOR, all on
  `np.on`, or the oscillator's `osc.on`), the strip **dims** — the shared `isNodeInactive` predicate the graph
  view uses, so both views dim the same nodes — with the unlit power LED, not a badge, marking why. The head
  MUTE and the rack sends stay operable (the → STEREO send ON/OFF and the node master are independent device
  params), so the dim reaches only what carries no text — the grooves, the meter, the knob faces and the
  scribble's ground — and the labels and fader caps keep their strength. A send switched off keeps its column
  at full strength too; its unlit chip and the cap's dim bar say it is off.
- **Scribble colour** — the scribble uses each node's **CH SETTING colour** (`plan.nodeColors`, a device
  parameter) rather than the node-kind rail. The text colour is whichever of black/white has the higher
  APCA lightness contrast (Lc, `inkOn`), paired with a faint opposite-tone halo
  (`text-shadow`) so the small device name stays legible over a mid-tone colour; nodes with no assigned
  colour fall back to the rail colour.
- **Layout / scroll** — `#console-host` uses `min-width:0; overflow:hidden` to stay within `#stage`, keeping
  horizontal scroll inside the strip grid (`.con-strips`, its bar above the status bar). It does not scroll
  vertically except on very short windows (then within the strip grid). The master (STEREO) is not
  pinned to the right; it scrolls with the rest. **The head area (name / chips / knobs) is locked to the
  tallest strip** across every channel (measured by laying the strips out off-screen in `mainHeadHeight`,
  cached by model + hidden set); the fixed-height SENDS rack sits below it, and the fader / level-meter zone
  (`flex: 1`) takes the rest of the window height, so the fader and meter heights fit the open window.
  On a short window the zone keeps a 140 px floor (`--zone-floor`) and the strip grid scrolls vertically.
  Below the window's minimum height (640 px, which only docked devtools go under) the zone also pins to
  the bottom of the grid's visible area and the head and the SENDS rack scroll beneath it, so the faders
  and meters stay in view.
- **Readout** — each strip's bottom readout carries no send-destination row (the FADER / live METER cells are
  covered above); the send destinations are conveyed by the rack columns, and per-send levels by the rack
  header readout on column touch. The mono font draws `∞` at x-height, smaller
  than the digits, so a `-∞` readout scales the `∞` up to digit height (`setLevelText` wraps each `∞` in a
  `.glyph-inf` span; shared `src/ui/glyph.ts` covers the CONSOLE readout, the dB scale, and the inspector values).
- **Live meters** — the meter column is always shown; signal only flows while Live sync is on (`console.setLive`; at
  rest it sits at the floor). `core/meters.ts` maps node ids to broker meter addresses (`meterId:x`), decodes the
  raw value (deci-dBFS, whose top value reads OVER) to dBFS, and holds the latest reading in a `MeterStore`. The UI
  samples the readings on a `requestAnimationFrame` loop that paints only once 1000/30 ms have passed since its last
  paint. On a 60 Hz display that lands on every second or third frame, so the loop paints below 30 fps; the
  device updates at ~10 Hz, so painting
  faster gives no gain and renders with fast attack / slow release, peak hold, and a per-channel OVER latch (the top
  OVER box), writing only the lanes (L/R on a stereo strip) that changed (compared at integer-percent). **The bars
  stay out of layout and paint**: they are driven by `transform: scaleY` / `translateY` from typed (`@property`) 0..1
  custom properties rather than an animated `height` / `bottom`, so a moving meter re-resolves only its own bar's
  style. Every fifth painted frame, a numeric METER cell slides a preformatted column of values behind a
  one-line clip. The column is hidden from assistive technology, which gets only the current reading as text.
  The cell drops its column on silence or reset. Only lanes with signal (`.live`) carry `will-change`, so idle
  lanes release their compositor layers. **The loop stops once every lane rests**
  where its reading puts it — the bar and the peak on the reading's own percent, the OVER box lit by a clip still
  reported or faded out — since no later frame would write anything until a reading changes. A readout its last
  frame did not refresh is brought to its reading only once the readings have held still for `READOUT_SETTLE_MS`:
  a moving meter comes to rest between most of its readings, so a readout pass at every stop would rewrite the
  readouts several times as often as every fifth frame.
  A reading that changes (`MeterStore.onChange`), a rebuilt strip and a CUE column
  shown again start it again, so a silent console in Live sync runs no frame at all. A tap that has streamed nothing yet resolves to no reading at all (`readingTap` → null) and its
  cell holds "—": a stream that has not started is not a measurement of silence, and printing the resting floor
  would claim one. Subscriptions are scoped to the on-screen strips that have a meter in the current model
  (`startMeters` collects each visible strip's selected tap and passes it through `tapAddrs` / `subscribeMeters`),
  plus the CUE bus's meter wherever a MONITOR strip carries its CUE column, cued or not, so a cue switches the
  strip without registering every address again. Meter ids were confirmed on a real URX44V; models without a
  mapping show no meter. The CUE bus's meter sits outside the per-node tables, as the side-chain tap does, so the
  meter-point selector never offers it, and the model registry's `cueMeter` names the models whose CUE bus meter
  the app reads: all three. The address was confirmed on the URX44V and the URX22; the URX44 is assumed to behave
  as the URX44V and is not confirmed.
- **Streaming path** — the Rust side (`src-tauri/src/vd.rs`) handles a meter subscription
  (`MetersSubscribe`/`MetersUnsubscribe`) through the shared transport, `urx-device-transport` from the
  `vendor/urx-device` submodule. The subscription is a token whose addresses the transport registers one at a time,
  each verdict checked before the next, and whose notifications it hands over in bounded batches on a delivery thread
  of its own. `vd.rs` routes each batch into the session's outbox — one run per stretch of one subscription's
  readings, in receive order (`Outbox`) — and then acknowledges it, which lets the next batch form. The page fetches
  the outbox with `vd_notifications`, one request outstanding at a time, and each answer takes every run routed
  since the last: the broker streams ~250 readings/s, and one IPC crossing per fetch rather than per reading is
  what keeps the boundary quiet. Past 8192 updates the page has not fetched, `vd.rs` drops every waiting meter
  reading that a newer one for the same handler and address follows, so a page that has stopped running does not
  end the session, however long it stops: its next fetch carries the newest readings, and what the meters did in
  between is not kept. Parameter changes are never dropped: with more than 8192 updates still waiting after that,
  `vd.rs` waits for the page's next fetch before routing more, the transport's next batch waits with it, and the
  transport ends the connection once its own queue of 512 is full (`broker-io: notification overflow`). Delivery
  runs beside the worker that sends commands, not inside its read loop, so a meter stream neither holds up a live write nor waits behind a long command sequence (a device-follow readback,
  say).
  Meters stream only while Live sync is on (subscription starts in `console.setLive`).
  The subscription is bound to Live sync, not to view visibility: a GRAPH ↔ CONSOLE tab switch only stops the
  paint loop (`requestAnimationFrame` → `stopPaint`) and keeps the broker subscription warm. Re-registering every
  address on each toggle would stall the meters for ~1 s, so the full teardown (`stopMeters`) runs only when Live
  sync ends, and re-showing resumes from the warm stream at once.
- **Device follow** — the reverse of live sync. The same delivery path also carries device-side parameter
  changes: `ParamsSubscribe` registers every writable address as a token of its own, and each `notify` goes on
  in the batch the transport delivered it in, like the meter path. A notify carries the changed address **and its
  new value**, so detection is free and exact. The broker sends a notify to **every** connected client, not just
  the one that registered the address, so the transport hands a notification only to the tokens that registered
  its address, and `vd.rs` routes it only to the handler whose token is among them. Without that filter another
  broker client's registrations ride in, and so does the unit's own clock — one push every 10 s, which resolves to
  no node and escalates to a full readback every 10 s for the whole session. The address-less bulk-change sentinel
  below is the one exemption: the transport hands it to every token that holds a parameter address.
  A subscription that is replaced can still have notifications queued for its token, received before the switch;
  they go to its own handler, which `vd.rs` keeps until the kind is unsubscribed or the session ends, and one that
  several of a kind's tokens received goes once, to the newest one's. Every subscription names a handler of the
  page's own (`src/core/platform.ts`), and the page hands each fetched run to its handler in the order the outbox
  holds them, which is the order `vd.rs` received them in. The follow layer takes the old and the new subscription
  with one handler, so a Console Lock the unit announced before a re-subscription reaches it ahead of the unlock
  that followed. Notifications are fetched rather than pushed over Tauri channels for that reason: Tauri keeps one
  channel's messages in order and not two channels' — a message of 8 KiB or more is fetched by the page after the
  fact. The fetches are numbered from 0 on each connection, and asking for the next number is the page's
  acknowledgement of the last answer: `vd.rs` keeps an answer until then, and answers a resend of its number with it
  again — Tauri resends a request whose response the page could not read, when its custom protocol fails over to
  `postMessage`, and that resend would otherwise take the runs after the ones lost. A number out of sequence is
  refused. A failed fetch loses the connection's notifications immediately. A missing answer normally counts as
  lost after 5 s (`NOTIFICATION_FETCH_DEADLINE_MS`). Separate timers for the first 3 s and the last 2 s give a
  stalled page a chance to take an answer already queued when it resumes.
  A native save, open, confirmation or warning dialog can delay the shell's replies while the page's timers run.
  If one is pending after 3 s, the page asks the shell for its link counters (`vd_link_stats`, a local read).
  The last 2 s start when either that request or one of those dialogs returns, even on error. This leaves the
  shell its one-second wait for notifications and the page another second to take the answer. The same fetch
  can complete or fail throughout. Saving a plan or canceling Open keeps Live sync on. Replacing the plan ends
  the session tied to the old plan.
  When notifications are lost, a change the unit announced may not have reached the
  page, so every later write on that connection is refused before it is sent (`notifications-lost`), whichever
  operation sends it, and a live session ends with that code — through its link watch, at once if the watch is
  registered after the loss. An operation running on the connection stops with that cause at its next command, as
  it stops on a Console Lock (its lock watch is told, `onNotificationsLost`): Write to device says how many writes the unit took
  — numeric values, Sweet Spot presets, names and the Follow USB release a rate choice makes counted alike, re-sends included, with no total — asks nothing more and acts on no answer to a
  question it had open when the stop came (`askWhileWriting`), and offers no retry on that connection; a self-test
  that may have written — a write accepted, or one whose answer was lost, and not one the page or the shell refused
  before sending it, nor one the transport never sent, which the shell marks `not-sent` (`refusedBeforeSending`) — keeps what its restore needs for Restore after self-test on a later
  connection. The next connection starts clean. A Console Lock the unit announced holds the writes in the shell
  from that announcement to the announcement of the lock off: `vd.rs` takes the lock state as the transport
  receives each announcement — the transport shows it every notification as it queues it (`open_observed`), ahead
  of the batch that carries it, which can wait behind others on the cap of unfetched updates — and refuses a write
  meanwhile with `writes-held` and the number of the first fetch that carries the announcement. The hold is asked just
  before the write's first byte would go out (the transport's send gate, `submit_gated`), under the gate the
  transport takes each frame out of its buffer under, so a lock received at any point before that byte holds the
  write, however long ago the shell took it. The gate records the write as held on the announcement it refused on,
  and the shell keeps that record, with the first fetch that handed the announcement on, until the refusal is worded
  from it: what the unit announces and the page fetches after the refusal changes neither the refusal nor the fetch
  it names. To name that number it
  waits up to 5 s for the announcement to reach the outbox, even during a native dialog. After that the refusal names
  none. So a write the page handed over before it knew of the lock does not reach the locked unit, however many
  updates wait; a batch that carries a lock announcement does not wait on the cap, so the next fetch hands it on.
  The page passes the refusal on only once it has handed that fetch on — or, when the refusal names none, a fetch
  that starts after it — so whoever handles it finds the lock already taken; once the connection the write went out
  on is not the one the page follows, at once, since another connection's fetches carry nothing of it.
  While Live sync is on, `core/control/follow.ts` `DeviceFollow`
  classifies each notify against the live snapshot's address→node index (`live.lookup`): a **direct** node-local
  scalar (fader / pan / on / level, flagged `follow: "direct"` in the catalog) is decoded straight into the plan
  with no read-back (`applyDirect`), and its single snapshot entry is patched to the device value in place
  (`live.noteDirect`, no full re-translate); anything else is **scoped** — the owner
  node is re-read once the burst settles (`applyNodeState`, the same device→plan inverse as `applyDeviceState`
  but gated to just the touched node(s), so it can never drift); an unknown address or **more than three** distinct
  controls at once (more than two hands plus one — a scene / preset recall) escalates to a full read. A scene
  recall on the unit actually pushes a single address-less bulk-change notify instead of per-address ones;
  the Rust side forwards it as an unmappable sentinel so it takes the same full-read path. After the
  device goes quiet a single full read runs as a missed-notify safety net. So a fader moved on the unit itself
  follows on screen with no round-trip, while a deeper edit re-reads only its node. Every reflect funnels through
  one timer capped at ~20 Hz (the device streams at ~10 Hz). A direct-only reflect repaints just the touched nodes
  (`graph.repaintDirtyNodes`) and strips (`console.refreshStrip`) — not the whole board — and skips the snapshot
  re-base (already patched by `noteDirect`). A hung node has no console strip of its own — its chip is drawn on the
  parent strip — so `refreshStrip` retargets a node with `attachTo` (a ducker) to that parent, else the chip stays
  stale until a full re-render; the graph needs no such retarget since a ducker is its own graph node. Only a scoped
  / full read-back re-derives both views. Since only one view is ever visible the hidden view's rebuild is deferred until it is next shown.
  **Every device read runs against a private copy of the plan** (`readback.readIntoPlan`) and merges back through the
  undo differ — device truth first, the edits made while the read was in flight over the top — so a whole-node assign
  cannot overwrite a gesture the operator made inside a window that is hundreds of milliseconds to tens of seconds
  wide. "Device truth" is what the device answered for all but one read: Live sync's own `sideEffect` refetch is
  issued in the same millisecond as the write that caused it, and the unit does not answer for a write that early
  (see [A write is not readable when it is acked](#a-write-is-not-readable-when-it-is-acked)), so that read waits
  those writes out and answers their addresses from what the UNIT ANNOUNCED for them rather than asking again — so
  the clone it merges from carries the device's own word for that set too, and `readback.test.ts` pins that an
  address the unit has spoken for is not asked about a second time while one it stayed silent about still is.
  Every other read path — Fetch, Live-sync start, device follow's reconciles, the self-test, compare, prepare, the
  `.urxf` import — hands over no such set and is device truth throughout. The snapshot re-base is the other half of
  the same rule and happens at the read rather than in the coalesced
  reflect: its VALUES come from that copy and its SHAPE from the live plan, so an edit made inside a read is neither
  overwritten nor recorded as something the device was already given, and an address the plan only just grew is left
  out of the snapshot entirely so the next diff sends it.
  Echoes of the app's own writes are filtered against the live snapshot, and the address set is re-registered only
  when a structural edit changed it.

### The inspector repaint versus an IME composition

That reflect rebuilds the inspector with `replaceChildren`, and a node name is typed into it. In the real
WKWebView, with the panel repainted at the rate a knob sweep produces, typing `nihonngo` produces
**`nいhおnngお`**, with **one compositionstart per keystroke**. The
romaji buffer that spans keystrokes goes with the removed element, so a consonant that has no vowel yet lands as
literal ASCII. Focus and caret are not the problem — they are carried across the rebuild and every character landed
in the right place; the composition alone is destroyed. The field's text is carried too, while the plan still holds
what it normalizes to: the plan stores a name without its trailing space, so a rebuilt field would otherwise drop the
space the operator has just typed. Through the composition gate, at the same repaint rate: **one
compositionstart, one compositionend, `日本語` intact**, with the repaints that fall inside the composition
deferred to the commit.

The device-driven repaint behaves the same as the synthetic one it stands in for: while a composition is open,
**the repaints a device change causes are held and exactly one runs, at the commit**, so the name arrives whole.

The gate's own backstop is worth little: a rebuild that takes the composing field away delivers **no
compositionend and no focusout to the host**. `focusout` backstops a field that loses
focus, not one that is removed — so nothing releases the gate if the composing field disappears by some other path,
and what makes that unreachable is that `renderInspector` has exactly **one** call site, behind the gate. A second
one would latch the gate for the rest of the session and the panel would silently stop updating.

The same gate holds while a `<select>` inside the panel has focus (a rebuild closes an open picker), while a row is
held inert, and while a press that began inside the panel is down — the click a press produces is dispatched to the
element the press began on, and a rebuild in between removes it. **What releases a hold is usually the operator's
next gesture, so a held rebuild runs after that gesture rather than inside it.** A focus move ends the select's hold,
and the rebuild it releases runs in the task after the `focusout`: the `focusout` fires partway through the gesture
that moves the focus — a mouse press before its click, a Tab before the focus lands, a tap before its click — and a
rebuild there would remove the control the gesture is going to, so the click would reach nothing and the Tab's focus
would land on a removed button. A press is tracked by its pointer and ends at its click, after the target's own
handlers, or, for a press that produces no click in the panel, in the task after its own pointer's release, at its own
mouse moving with no button held — the release the native context menu takes from a right press — or when the window
comes back from a release it never heard. Another pointer's release ends nothing: the mouse clicking elsewhere while a
finger holds a control in the panel is not that finger lifting. It does not wait for the app-wide count of pointers
down to reach zero: a pointer pressed outside the panel whose release the page never received keeps that count above
zero, and the panel would stop updating with it. A press on a
`<select>` is left to the picker's hold, which its `change` releases. The race harness's `overtake-held-repaint-vs-the-next-gesture` drives
the three gestures against a device change held behind a focused select
([live-race-harness.md](live-race-harness.md)).

## SIM view (the unit's LCD)

Experimental mode adds a third view beside the GRAPH and the CONSOLE: the unit's 4.3-inch LCD, drawn by
urx-lcd-sim (github.com/semnil/urx-lcd-sim — one of the web layer's two runtime dependencies, both semnil's own,
a git submodule at `vendor/urx-lcd-sim` that `package.json` links) and mounted in the page with its `mountSim()`. The tab and the View menu's SIM Scale are
`data-experimental-only`; a SIM view remembered by a launch that was not experimental opens on the GRAPH.
Its SETUP → Version shows, as APP Version, the shortened commit of the urx-lcd-sim checkout the build
bundles: `vite.config.ts` reads it where the install's link resolves and defines it as
`__URX_LCD_SIM_COMMIT__` for the simulator's source, and a submodule left unchecked-out stops the build
rather than naming this repository's commit.

The view holds the line every surface holds — a write is refused only for a reason the unit or the operator gives
("Live control connection") — toward the unit: what the app can read and write is connected to the unit during Live
sync, what it can only read is shown from the unit and takes no write, and what the LCD holds shut, and why, is
"What it holds shut" below.

- **What it edits** is the plan, through the funnels the Inspector and the tuning screens use
  (`onUpdateNodeParams`, `onUpdateParams`, `onRenameNode`). An edit on the LCD is therefore an undo entry like any
  other, Live sync writes it, and a device read arbitrates it as the app's. The undo history's gesture boundaries
  observe the window, so a press, a drag, a key or a wheel on the LCD closes one entry as it does anywhere else
  — except the focus the LCD moves as it draws itself again, which is no boundary ("Undo / redo"). A title typed
  on the LCD owns ⌘Z while it has the focus (`ownsNativeUndo`), so a chord there undoes nothing of the plan.
  `src/core/sim-map.ts` assembles the table from the simulator's paths to the plan. It carries a strip's name, ON,
  fader and pan or balance; a channel's sends into MIX 1/2 and FX 1/2 (level, PRE, and pan into a MIX); the EQ of
  every strip that has one; on a mono channel HPF, Ф, GATE and COMP; and each MIC/LINE jack's input stage
  (A.Gain, +48V, HI-Z, Clip Safe — +48V and HI-Z refused together, as everywhere else), at the paths of the mono
  channel of the jack's number, where the simulator keeps it whichever channels read the jack — a channel's screen
  looks up the jack it reads. `sim-map-processors.ts`
  adds SSMCS, the 1-knob EQ and COMP, the ducker (its key a wire), an FX channel's effect, the insert FX (the patch
  and defaults the Inspector's selector builds, and every value of each effect a node's insert offers, read under
  the effect it holds; the simulator is mounted with `insertValuesFromPage`, so choosing an effect on the LCD keeps
  the values the plan holds for it, as the Inspector does), BUS Type and the COMP / EQ order. COMP's and M.B.Comp's
  1-knob write their switch alone: what a switch on the LCD sets with it — COMP's attack, release, Auto Makeup and
  level, M.B.Comp's Level and the rows the unit puts back to the type's own values — the simulator writes itself, each
  through its own path, the rows ahead of the switch and the level after it. A CH Paste or an effect's Paste writes
  the switch and then only the copy's values the channel does not already hold, so a switch applied with them would
  leave the switch's level where the copy's matched the channel's. `sim-map-geq.ts` adds an
  output bus's EQ Type and Flex12GEQ (the GEQ Link, and each side's [GEQ], GEQ Limit and bands), through the GEQ tuning
  screen's own helpers, so the link's mirror, the limit's clamp and the twelve-band rule hold on the LCD as there;
  Flex12GEQ is refused above 48 kHz, and during Live sync a STEREO band the link takes no write at (any but 20 Hz) is
  left as the unit holds it, as the GEQ tuning screen leaves it. The EQ Type's write carries the type alone: what a
  switch on the LCD moves with it — the 4band PEQ and EQ 1-knob back to their factory values, the EQ ON and both
  sides' [GEQ] on, a MIX's GEQ Link off — the simulator writes itself, each through its own path, as it would to the
  unit. A CH Paste writes the type and then only the copy's values the bus does not already hold, so a switch applied
  with the type would leave the switch's values where the copy's matched the bus's. The GEQ's paths are one group (`SimGroup` in
  `sim-map-base.ts`): the view holds the writes one press makes to them (a Paste, a Compare, Gain Flat, Default write
  every band at once) and takes them as one edit decided on the state they leave — the Link first, then each side's
  [GEQ] and Limit, then the bands — or refuses them together, so the twelve-band rule is met where the press ends
  rather than band by band, a STEREO reset during Live sync is refused whole, and an undo takes the press back in one
  step. `sim-map-routing.ts` adds the
  routing — a channel's source, the monitors' and STREAMING's source, the output patches and the recorder's
  tracks, each a wire drawn or deleted through the board's own connect and delete (`dropWire` in
  `src/core/routing.ts` is what both take) — and the sends' switches, a strip's colour, Signal Type, PAN/BAL and
  Pan Link, the monitors and phones, the oscillator, the D.Gain of every digital source (at the path the simulator
  keeps a source's gain under: its name in lower case, each run of other characters a hyphen), STREAMING's delay and
  name, and the sampling
  frequency, refused while the device link is held as the toolbar's picker is. A choice the unit takes in one
  step and the board in several — a USB output's mono pair or single channel, one side of the oscillator into a
  stereo bus, which the unit's screen has separate L and R buttons for — is applied as those board edits in order,
  inside one undo entry. A value the plan already holds is taken and changes nothing (the plan is not marked
  changed), and so is a gain of the 1-knob EQ's base curve that the LCD writes as the unit's own move — switching the
  knob on, choosing Intensity — since the unit makes that move itself. While 1-knob EQ is on
  the unit drives the bands, so the band values the LCD writes then leave the plan's as they are — as the EQ tuning
  screen, which offers no band while it is on, leaves them. A copy's bands are the exception: the unit's CH Paste
  gives the channel the copy's 1-knob EQ, the copy's own bands and the base curve its knob works from, the knob on or
  off at either end, and its EQ screen's Paste and Compare carry every setting of the page. So the plan takes the bands
  and the base gains the simulator writes as the copy's (its `WriteOrigin`, the base into `eqOneKnobBase`) whichever
  way the knob stands, and what switching the knob on
  or turning its level carries on the way leaves them alone. A delay time the unit drives while a delay's tempo Sync
  is on is turned by hand on the LCD as on the unit's own panel: the unit takes the value and keeps Sync on, so the
  plan takes it and, while Live sync is up, it is written to the unit once (the `deviceWrite` edit), since the plan's
  writer leaves that slot out (`fxRowOwners`). An undo or redo that moves a value written that way during the session
  writes the restored value to the unit the same way. The FX tuning screen and a MIDI control take it the same way
  (channel-tuning.md, "What the unit computes while Sync is on"). The simulator's own state that the LCD writes beside an
  edit or keeps for a screen is held by the view rather than the plan: which channel a linked pair's compressors hear
  (written as the pair is linked or taken into SSMCS), the recorder's playback (which a rate change stops), the output
  patch's and the Peripheral screen's tab, the scene list's bank and row (until the unit's cursor moves, below), the
  microSD folder and file a screen has picked, the User Defined Knobs bank on show, the output cues the LCD's own CUE rule remembers to put back,
  and RECALL SAFE's settings — Incoming Sends and the Others tab always, no address of the link having been found for them, and the
  rows while no session holds the unit's (below).
  Refused like a path the table does not carry, one of these would take the whole edit back with it. A value the plan holds but the edit cannot take in its present state (PAN/BAL on an unlinked pair, an
  unwired send, an FX 2 send at a rate that takes FX 2 out, the recorder's Track Count
  while Live sync is up) is refused. A path neither the table nor the unit's values below carry — the scenes'
  contents and titles, and the card's contents, name and free space — shows the simulator's value and takes no
  edit: the simulator puts it back.
- **HOME's [Sends] destination** is the unit's UI state rather than the plan's (`sends-target.ts`). The SIM view is
  built once the experimental gate resolves on, so no other launch builds it or reads the destination. While Live
  sync is up the LCD shows the destination the unit holds and follows a choice made on the unit's panel, and a
  destination chosen on the LCD is written to the unit — FX 2 is refused above 96 kHz. A choice made on the unit
  while one made on the LCD is still to be written or answered leaves the LCD on its choice — the unit ends on
  whichever lands last — and has the unit read again once that write has gone out and the unit has announced the value it wrote — a choice
  announced from the panel in between does not end the wait — or the settle bound has passed, where nothing announces
  it. A read that finds a newer choice of the LCD's still to be written, or that a choice announced by the unit
  overtook while it was out, leaves the display as it is. With no session the LCD keeps a destination of its own, which reaches nothing.
- **The unit's LCD selection** is the strip the LCD's HOME selects (`lcd-selection.ts`). While Live sync is up the
  LCD selects the strip the unit selects, with the side the unit shows on a stereo channel, and a selection made on
  the unit's panel brings the LCD's channel screens onto that strip and turns HOME to its bank. A strip selected on
  the LCD, or the side of a stereo channel switched there, is written to the unit, and a stereo channel's side is shown
  on the CONSOLE, as a side switched on the CONSOLE moves the LCD's selection. A value of the unit's that names no
  strip of the LCD leaves the LCD's selection as it is. The side of a stereo channel the unit has not selected is the LCD's own, since the unit announces the selected one's
  alone. With no session the LCD keeps the selection it shows.
- **SETUP > Software Integration** is the unit's setting rather than the plan's (`daw-integration.ts`). The unit opens
  it only while a compatible DAW (Cubase, Nuendo, MixKey) holds it, a state the unit publishes, and the LCD
  opens it only then and only while Live sync is up: during Live sync the session tells the LCD whether one does, and
  the LCD draws the entry as the unit does, out of reach with none and with nothing of the app's on it; with no session
  the app holds it shut (below). A session reads that state and the two Post Fader Send for FX values
  (one for FX 1, one for FX 2), registers all three, reads them again once registered — a DAW that took or let
  go of the unit in between announced itself to nobody — and follows their announcements, an announcement or a pick made
  while that read is out standing over its answer for that one value, the read's answer taken for the others. The LCD shows the sends the session holds, and a send picked on it is
  written to the unit behind every unit write queued so far, unless no DAW holds the unit by its turn: it is then
  dropped and the sends are read again.
- **SCENE > [Recall Safe]** (System firmware V1.5) is the unit's setting rather than the plan's
  (`recall-safe.ts`), which the unit keeps outside every scene. A session reads each row of the Input and Output
  tabs — its [Safe] and its selection of parameters — registers them, reads them again once registered, and
  follows their announcements, a row's [Safe] or selection announced while that read is out keeping its announced
  value over the read's answer and taking the read's for the other. The LCD shows the rows the session holds, and its
  own values there are dropped as the session starts. A parameter selected or cleared on the LCD is held as the bits
  to set and to clear on that row, shown over the row the session holds, and written to the unit behind every unit
  write queued so far: laid over the row as the unit holds it when the write's turn comes, so a column changed on
  the unit's panel, or found by a read, while the write waits is kept. Every press on a row before that turn goes
  out in the one write — the row's [All] and a Source with the HA beside it are one press — and the next write to the row
  waits for the unit to announce the value of the one before. Where the unit announces none within the settle bound —
  it held that selection already, or did not take it — the row is read back first, and a selection the unit announces
  while that read is out, the late answer to the write included, is kept over the read's answer; a read that fails ends the session. A selection not yet
  written when Console Lock arrives is put back, as an edit of the plan is, and the write queued for it is dropped, so
  a selection made after the unlock goes out in its own turn, behind the writes queued before it. The unit announces its answer to each write,
  and an answer to a write the LCD has since replaced does not move the LCD back. A mono pair linked over the link or
  on the unit's panel has its first row, [Safe] and selection, put on its second by the unit, which announces none of
  it and whose read of the second row stays what it was; a pair a scene recall links keeps its rows. The unit
  announces a link made over the link or on its panel and not one a scene recall turns on, so the session puts the
  first row on the second as the unit announces the link, pair by pair, whatever link it last learned for the pair,
  and takes a link a recall made from a read of the pairs' links it makes at that recall's address-less bulk
  notification, copying nothing. A read does not change the link of a pair the unit announced while the read was
  out, and a read started before the latest recall takes no link. A recall made while the session is starting is
  read the same way, and the session's end answers a read of the links already on the wire before it disconnects and
  sends no more. Rows that overlap a recall or a write are taken as they come (known-issues.md). The second row is held over a read
  of RECALL SAFE until the unit announces it or takes a write of this app's to it; a write Console Lock refuses, or one
  the unit leaves unannounced and whose row reads back as something else, leaves the row as it was. On a linked pair
  the unit puts a row pressed on its panel, or a selection this app wrote to a row, on the other row as well and
  announces that row alone, its read of the other row able to stay what it was, and the session puts it there too,
  in the order the unit announced it (a write of this app's, at the unit's answer to the last selection sent to the
  row), and holds it over a read the same way. A row's [Safe] the unit takes from
  no link, so during Live sync the LCD holds it shut (below). No address of the link has been found for Incoming
  Sends and the Others tab, which stay the LCD's own, and with no session the whole screen is, reaching nothing. Which row each
  address belongs to is unconfirmed on the URX44 (known-issues.md).
- **The [CUE] flags** are live-session state rather than the plan's (`cue.ts`; see "CUE" under "What the app models,
  and what it leaves to the unit"). While Live sync is up the LCD shows every strip's flag as the session holds it
  and follows every change of it, from any surface or the unit's panel, and a [CUE] press on the LCD reaches the
  same funnel as the CONSOLE chip. The LCD applies the CUE group rule itself and writes every flag it moved, so one
  press arrives as several writes; the view hands on the press alone — a flag turned on when there is one, a CLEAR
  CUE when the press leaves nothing cued, and each flag turned off otherwise — and the session applies the rule to it.
  The LCD is shown the output cues the unit holds to put back, so turning the last input cue off arrives as that cue
  off with exactly those outputs back on; it is handed on as the cue turned off, and the unit puts the outputs back. One
  of those outputs pressed on its own is a press of that output.
  With no session a press is refused and the simulator puts it back. MONITOR's [CUE Mode] (Mix CUE / Last CUE) is the
  session's the same way: the LCD shows the mode the session holds, a press on it reaches the Inspector's CUE Mode
  funnel, and with no session it is refused.
- **The unit's own settings and states** are shown in place of the simulator's where the app knows them
  (`core/sim-map-setup.ts`): SETUP > GENERAL as the last reading of it — a session's start in experimental mode,
  the Device setup screen, a SETUP edit on the LCD — kept until the model changes, Follow USB as the toolbar's
  badge holds it and off while the badge does not know it, the operation mode as a session read it, the unit's current scene (which a Recall and a Store move) and the row
  its SCENE LIST cursor stands on as a session read them — at its start, and again once it has registered for
  their announcements — and the unit announced them since — by number with no title, the unit's titles not being
  readable, and on the tab that lists the cursor's row where only one does, the tab shown staying where both do; a
  row picked on the glass shows until the unit's cursor moves — whether a card is in the microSD slot (on a
  model that has one) as a session read it — at its start, and again once it has registered for its announcements —
  and the unit announced it since, and each MIC/LINE jack's Clip Safe as holding its
  gain down while the unit announces it (an announcement every session registers for, since the CONSOLE and the Inspector
  show it too). What a session read or was announced of the operation mode, the current scene, SCENE LIST's cursor
  and the card is dropped when it ends, and when it fails to start after its starting read, and the LCD shows the
  simulator's own again. A session in experimental mode registers the others and reads SETUP again once
  an announcement at one settles. A SETUP setting changed on the LCD is written to the unit during Live sync,
  behind every unit write queued so far; with no session the app writes none of them, and the LCD holds those
  screens shut (below). Follow USB pressed on the LCD is a press of the toolbar's FOLLOW USB, its confirm
  included. The User Defined Knobs bank is read and never written, so the bank the LCD shows is its own once
  chosen there.
- **What it shows** follows every writer: each place that schedules MIDI feedback (`markChanged`,
  `planValuesChanged`, a load, an undo's repaint) also tells the view, which pushes the values that moved. A value
  the LCD was given that is no longer given at all — whether a DAW holds the unit, once the session that read it
  ends — cannot be pushed, and the simulator keeps what it was told; the view then has it read the whole set again,
  which drops it, so Software Integration is held shut with its reason again rather than drawn as the session left
  it. That read answers every path the app gives nothing of its own with what the LCD holds there, so the LCD's own
  showing — the channel selected on it, the bank it shows, its knob mode — stays as it was.
- **What it refuses** are the unit's own operations — a scene recall or store, the card, the recorder, playback.
  The plan holds none of them, so the LCD carries none out, and the status line says so.
- **What it holds shut** is drawn on the LCD before it is pressed (`sim-locks.ts`, handed to the simulator's
  `setLocks()` at mount, on every plan change and when the device link is taken or let go): a held control keeps its
  place with a padlock at its top right and the reason as its tooltip, and takes no touch, key or drag. **Only what the
  app cannot do is held this way** — a value it does not write, a function it does not carry, a state it cannot read.
  The LCD simulates the unit, so a control the unit itself holds still or hides, showing nothing for it, is drawn as the
  unit draws it, by the simulator: a COMP or M.B.Comp value its 1-knob drives, Pitch Fix's notes under MIDI Control,
  FX 2's sends at a rate that takes FX 2 out, the rates while Follow USB is on, Software Integration while no compatible
  DAW holds the unit during Live sync. Held are the
  SETUP > GENERAL screens of what the app does not write — the operation mode, which a session reads and shows,
  and the unit's clock ("Change it on the device"), the SETUP > GENERAL screens of what it does write and their
  values — held in place on a screen already open — while Live sync is down, since the app writes them over a
  session alone ("Usable during Live sync"), Software Integration and its two sends — held in place on a screen already
  open — while Live sync is down, since whether a compatible DAW holds the unit is read only during a session ("Usable during Live sync while Cubase, Nuendo or MixKey is connected to the device"), the unit's own operations and USB Storage
  Mode ("Operate it on the device"), a channel's PRE / POST into an FX bus while Live sync is up, as on the CONSOLE
  and in the Inspector (their wording), each RECALL SAFE row's [Safe] — and with them the heading's ALL — while Live
  sync is up, since the unit takes none from the link (the same wording), the sampling frequency while the device link is held and the unit is not known
  to have Follow USB on — with the reason the toolbar's rate gives (`rateHoldReason`): "Cannot be changed while
  connected to the device" for a link held by anything but a Live sync session, during Live sync the Scene only
  device scope, which leaves the rate out (naming the Preferences Scope that puts it back), and a Follow USB not yet
  read ("Turn Follow USB off to change it during Live sync") — and the recorder's
  Track Count while Live sync is up (the wording the Inspector already gives). A press that writes several values at
  once — a CH Paste, a Compare, SEND FROM's All Pre — is held where it would change one of these, and goes through
  where every held value it writes would stay as it is: a CH Paste whose copy sends to an FX bus at the PRE / POST
  the channel already sends at pastes during Live sync. A question or a list left up follows the unit moving a held
  value under it (the simulator's rule, `vendor/urx-lcd-sim/docs/{en,ja}/device-integration.md`), and a list or a
  sheet left up lights the value the unit moves to (`vendor/urx-lcd-sim/docs/{en,ja}/screen-inventory.md`).
- **Meters**: while Live sync is on and the view is up, it borrows the session's one meter subscription from the
  CONSOLE, as a tuning screen does, and gives it back when it is hidden. The simulator's meter ids are mapped onto
  the CONSOLE's taps (`simMeterTap`). Without Live sync the LCD's meters read nothing.
- **Look**: the LCD keeps the unit's colours, so the ground around it (`--sim-ground`) and its scroll bars are the
  same in both themes; the toolbar, the menus and the status bar follow the theme. SIM Scale (50–200 %, 100 % by
  default) sets the size the LCD is drawn at and is remembered. The LCD is drawn in the shadow tree of `.urx-lcd-sim`,
  so the app's rules do not reach inside it and its rules do not reach the app's, and a key pressed with nothing
  focused stays the app's. Seen from the app, the focus and a key inside the LCD stand on that element, which is
  why `ownsNativeUndo` asks its shadow tree which control holds the focus.
- **Names**: `html[data-view]` names the view on screen (`graph` / `console` / `sim`), for a rule or a query that
  switches on it; the SIM's own elements and classes start with `sim-`.

## External MIDI control

The CONSOLE view's controls (faders / send levels / MUTE / PAN-BAL / GAIN / PHONES / the toggles) and every
parameter the channel tuning screens edit can be driven from an external MIDI controller (desktop app
only); which of a screen's rows are offered, and under which scope, is channel-tuning.md "MIDI assignment".

Configuration lives in a **window of its own** (Device → "MIDI control"), not an overlay. That is what lets it
stay visible while a tuning screen — which is modal and runs full-bleed — is open, and it is why the assignment
list is a table with room for a whole control name: the operator reads what is bound to what there. `midi.html`
+ `src/midi-window.ts` are a second Vite entry; the demo build drops them, since MIDI is desktop-only and an
orphan page would ship to GitHub Pages.

The window is a **view**. It holds no plan, no model, no engine and no port — a MIDI input port delivers its
bursts to the window that opened it, so a window with no plan must never open one. It renders a state the main
window pushes and reports intents back (`ui/midi-protocol.ts`); everything that decides what it shows stays in
`ui/midi.ts`. Every push repaints it, and the repaint keeps two things: keyboard focus stays on the control the
operator was on — found again by its class and the assignment row it sits in, and dropped when that row is
gone rather than handed to the row that moved into its place — and the status line is one live region for
the window's life, written in place only when its text changes. The hint beside **Learn** holds every wording
it can show in one grid cell — the idle and learn ones always, the armed one while a control is armed — so it is as
tall as the tallest of them and turning learn on or off, or arming a control, moves nothing below it; only the
current wording is painted, and the others are `aria-hidden` as well as hidden from sight. An armed wording taller
than both would still grow it, and none is: in Chromium and WebKit, in either language, at the width the window
opens at and at its minimum, no armed wording — for every control id the three models' default plans list, plus
every insert-FX slot and FX parameter on every node — is taller than the idle one. Both directions are Tauri **Channels** through one Rust relay (`src-tauri/src/midiwin.rs`), the
same way the meter / param / MIDI-input streams already reach the frontend — which keeps the traffic inside
`invoke`, so the second window needs no capability beyond the relay pair — its capability grants those two commands
and, of core, only a debug build's devtools hotkey, so it cannot emit an event the main window listens for. A file dropped onto it
opens nothing: the shell raises the drag events for the window the file was dropped on, and the main window takes only those
raised for itself (see "Opening files: drag & drop, and settings files"). Where it sits is the shell's to remember (see
"Window geometry"). What keeps it in front of the main window is the shell's too, and it differs by platform —
a Win32 **owner** on Windows, a pin held while learn is armed on macOS, where an AppKit parent costs more than
it gives and is not used. Closing the main window closes it; closing it drops learn mode, which would
otherwise stay armed against a control nothing on screen names.

Because it is a window rather than an overlay it can drift behind another application — and on macOS, where
it has no owner, behind the MAIN window the moment the operator clicks the control being armed. Two things
bring the binding back to where the operator is looking: it **raises itself when learn turns on**
(`set_focus`, and always-on-top for exactly as long as the learn is armed — never for the session, which
would cover the app to solve a problem lasting a gesture), and every bound control carries **its address as
a tooltip** (`CH 1 CC 21`), which costs no layout and is readable with the window closed.

It deliberately does **not** raise itself when a binding lands. On macOS a click on a window that is not active
does not reach the webview: wry's `acceptsFirstMouse:`
returns the `accept_first_mouse` attribute, and Tauri's default for it is `false`
(`tauri-runtime/src/webview.rs`; the `tauri.conf.json` window key is `acceptFirstMouse`). It holds both ways —
with the MIDI window focused a single click on a console fader neither arms it nor moves it, and with the main
window focused the same click arms it. Raising on every binding would therefore turn each following assignment
into two clicks, one to activate and one to arm, right in the middle of the run of gestures that assigning a
bank of controls is. Turning `acceptFirstMouse` on would buy the click back at the price of a focus-click
moving whatever control is under the pointer, which on a mixer is a fader jumping.

- **Bridge (Rust)** — `src-tauri/src/midi.rs` enumerates ports through midir (CoreMIDI on macOS, WinMM on
  Windows) and holds one open input plus one open output. Incoming messages are batched per burst — the same
  idea as the vd notification batches — and streamed to the frontend through a Tauri channel (`midi_list_inputs/outputs`,
  `midi_open_input`, `midi_close_input`, `midi_open_output`, `midi_close_output`, `midi_send`). Everything is a
  local OS-API round-trip (no broker), so the commands stay synchronous. The frontend bridge is
  `core/platform.ts` (no-ops outside Tauri). midir starts at 0.11.1 (`src-tauri/Cargo.toml`): 0.11.0's CoreMIDI
  input handler slices past a packet that ends before its message does and aborts the process
  (Boddlnagg/midir#160), and 0.11.1 ends such a message at the packet's end. The frontend's decoder already ignores a message shorter than three bytes. midir has no hot-plug notification, so the port lists are
  re-enumerated every time the MIDI window announces itself. A port that fails to open reports the error on the
  status line — the app's and the window's own — and drops the select back to "None" (the stored port entry is
  removed too). The error is reported only while that port is still the latest choice for its direction: the
  wording names no port, so a failure of a choice the operator has already replaced is not said. The reverse direction — a port closed from the NATIVE side, which the page-load teardown
  under "Session teardown" does — cannot be reported, because the side that closes it is talking about a page
  that is going away. So it is **read instead of pushed**: `midi_open_ports` answers which ports are actually
  open, and every port refresh checks this side's record against it (`reconcileOpenPorts`), adopting the
  shell's answer. Without that the frontend would go on naming a port nothing is listening on and the window
  would go on offering it as chosen — with no way back, since re-picking the same entry fires no `change`. The
  reconcile stands down for anything that opens a port: the answer describes a moment and does not say which
  side of an open that moment was on, and one taken before an open that has since landed would clear a port
  that is being connected right now. In
  flight when it starts is not enough on its own — an open that begins and ends inside the round trip leaves
  that count back at zero — so finished opens are counted too and the count is compared across the trip.
  A close is counted with them: an answer taken while a port was open still names it after "None", or giving
  up a stalled output, has closed it, and adopting that answer would put back a selection the shell no longer
  holds.
  `src-tauri/src/midiwin.rs` adds the window itself: `open_midi_window` (async on purpose —
  building a webview from a blocking command deadlocks on Windows), `close_midi_window`, `focus_midi_window`,
  `midi_window_open`, `pin_midi_window`, and the four relay commands; see "Window geometry".
- **Mapping (core/midi/)** — pure, language-agnostic logic. `message.ts` decodes/encodes CC / note / pitch
  bend; `mapping.ts` holds the free-mapping model (address, take-in mode) plus persistence validation (a
  persisted mapping in the removed "relative" take-in mode migrates to absolute on load, and the STEREO /
  MONITOR power LED's old send-less "mute" id migrates to the uniform "chOn"); `controls.ts`
  enumerates and resolves every assignable control under a **fixed control id**
  (`node/param[@scope]`, e.g. `ch1/level@bus.mix1`). Fixed ids do not depend on the visible view, the
  SENDS rack's collapse state, or on any screen being open: "CH 1 main fader" and "CH 1 → MIX 1 send" are
  separate controls, assigned individually (the rack chip / PRE button / column fader arm the same
  send-scoped ids, plus a `tap` control for a MIX send's PRE/POST).

  The id's third component is a **scope**: it names what the param belongs to when the node alone does not
  say. A send target is one kind (`@bus.mix1`); a processor or an EQ band is another (`@gate`, `@comp`,
  `@eq.low`) — a node has one fader but three thresholds, and "which threshold" is the same question as
  "which send's level". A band is a scope rather than a cursor because a mapping has to keep working with
  the tuning screen closed, and the screen's own band selection — the markers on its response —
  resets to LOW on every open. The two kinds print
  differently in the assignment list, because they mean different things: `CH 1 → MIX 1 · Level` is where the
  signal goes, `CH 1 · EQ LOW · Gain` is a stage of this node.

  Values cross the boundary normalized (0..1) and are snapped on set to the same grids the surfaces use
  (the level_gain grid in `levels.ts`, the GAIN dB range of the jack or source the channel reads — A.Gain's is
  -8..+40 while that jack's HI-Z is on —
  PAN ±63, PHONES 0.1 steps, the STREAMING delay time the unit's 0.01 ms on the wire's own grid). A tuning
  screen's parameter takes its grid from the same `DynField` table its slider is built from; which route
  each side takes to that grid, and what it does and does not put a MIDI value and a dragged slider on, is
  channel-tuning.md "MIDI assignment". Device locks refuse the write: a FIXED bus's send level, pan and
  PRE/POST, the stereo-channel EQ at 176.4 / 192 kHz, COMP's threshold / ratio / gain / attack /
  release and Auto Makeup while 1-knob is on (the device sets them), COMP's 1-knob level while it is off, every EQ band
  value while EQ 1-knob is on, the Q / gain a filter type does not read, and a FIXED MIX's Pan Link, which reads
  off. A send pan under Pan Link moves the source's own PAN / BAL, as the unit's SEND TO screen does, and switching
  a VARI MIX's Pan Link either way sets each send pan into it to its source's own, as the Inspector's switch does. The enum selectors (COMP knee,
  the EQ filter type and 1-knob type) carry no control at all. +48V and HI-Z refuse differently: turning one
  on while the other is on for the jack the channel reads is refused by the control itself (`refuses`) and reported on the
  status line rather than dropped, and the CONSOLE chip that rule locks stays a learn target
  (known-issues.md "The unit lets +48V and HI-Z be on together; the app does not"). A control the sample rate
  takes away is read-only on every surface and stays a learn target on the CONSOLE and the tuning screens, its
  bound controller refused while the rate holds: FX 2's own values and every send into or out of it above
  96 kHz, the stereo-channel EQ at 176.4 / 192 kHz, and an insert held above its own ceiling.
- **Engine (`engine.ts`)** — routes incoming events onto bound controls. A take-in mode belongs to the
  physical control rather than to one binding — every binding on one address carries the same one, which a
  learn onto the address takes and a change in the window sets for all of them: absolute / pickup (swallowed until the physical value reaches or crosses the plan value). 14-bit CC assembles the MSB/LSB
  pair (n / n+32); an LSB that arrives while the pair's MSB is unknown — none received, and none sent by a feedback
  pass, since the mappings were last set, which a boot, a learn, an edit of the list and a plan load all do —
  edits nothing and is kept for the MSB that follows. Toggles carry a per-mapping button behavior instead of a take-in mode, named after the
  SENDER's button type (the controller-side setting the user reads): the default "Momentary" (edge — flips
  on each on-value: a note-on or a CC ≥ 64, the release ignored; not a rising-edge test, so a push button
  that sends a fixed on-value per press with no release-to-0 between still flips every press, not just the
  first — the feedback loopback, also ≥ 64, is swallowed by the receive-side echo guard so it does not flip
  back) and "Toggle" (state — for buttons that alternate 127/0 per press, e.g. an Elgato Stream Deck
  MIDI-plugin toggle button, which value-follows-state handles per press; note on / CC ≥ 64 = on, else off,
  so a momentary button gives hold-to-enable). The stored values stay edge / state.
- **Learn** — turning the window's Learn on gives armable controls a dashed target ring, on the CONSOLE
  strips and on an open tuning screen alike (`ui/midi-learn.ts` holds the one treatment and the one arming
  path, so the two surfaces cannot drift); clicking one arms it (pulsing outline; already-bound controls carry
  an amber dot) and the next MIDI input binds. The ring is not the only report: learn turning on from the
  window, the control an arming names and learn turning off are each said on the main window's status line,
  a live region — while armed, a control's keys arm rather than edit. A learn dropped by a plan replacement
  or by the window closing says nothing there, since that line belongs to whatever replaced the plan. On a tuning screen the target is the row's control cell, and
  the press is taken in the capture phase so the slider never starts a drag; the wheel is gated for the same
  reason. A tuning screen opens normally while learn is on — its `▸` opener is not itself assignable, so it
  passes the arming guard through. A CC
  settles on its second message (same CC = 7-bit, its pair partner = 14-bit); a lone CC (a button) commits
  after a 500 ms quiet gap. One binding per console control (a new binding replaces the control's previous
  one), but a physical control may drive several controls: learning it to more than one gangs them — one
  message moves all of them — and the first-learned owns that address' feedback (the assignment list tags the
  later rows "Linked"). A gang holds one kind of control: Pickup engages only behind a continuous head, and a
  switch ganged with a continuous control can come to head it, so a learn that would put a switch and a
  continuous control on one MIDI control is refused with the reason on the status line — as is a learn onto
  one whose bindings include a control the current plan or model does not carry, whose kind cannot be
  compared, and a learn whose armed control has itself stopped being in the current plan since it was armed
  (an edit released the insert effect its switch belongs to), on any MIDI control, one nothing is bound to
  included. A saved gang that mixes the two kinds is set to Absolute when the mappings load, and says so on
  the status line; the window offers no take-in mode on such a gang's continuous rows, Absolute being the one
  they work in there, and refuses a mode it receives for one. A binding counts toward the mix only while the
  current plan resolves it — an insert effect's switch only while its strip holds an effect — so the gangs are
  judged again once a run of plan edits settles (one judgement per run, on the 120 ms feedback debounce): a gang
  an edit made mixed is set to Absolute and said then, and the window is repainted when what its list shows
  moved. A control on a hung node (a ducker, which sits under its stereo channel and is labeled
  only "Ducker") is named by its parent channel in the list, so the binding reads e.g. `CH 5/6 · DUCKER`.
  Replacing the plan or model (a model switch, a plan load) cancels an in-flight
  learn, dropping the armed control instead of committing it under the new model's mapping key.
- **Feedback (MIDI OUT)** — plan changes (UI edits, device follow, device readbacks, plan loads) are sent back
  through the reverse lookup so motor faders / LEDs follow, and so is a switch of the side a stereo channel shows,
  which moves what its input-stage ids read without being a plan change (`switchSide` in `main.ts` schedules the
  pass itself). It hangs off the shared change funnel
  (`markChanged`) and its readback twin (`planReadFromDevice`: fetch, the initial readback at Live-sync start, the
  `.urxf` import; the follow reflect calls only `planValuesChanged`, the twin's feedback half), debounced at 120 ms
  and diffed against a sent cache so only changed values go out. Feedback
  to an address that is still sending is deferred until a 300 ms quiet gap (echo suppression).

  **Nothing goes out until a Live-sync readback has completed**, and that moment is also the one full re-send:
  every binding's current value once, ignoring the diff, because a value the device confirmed unchanged is
  precisely the one a controller replugged (or moved to another bank) since the cache was filled would
  otherwise keep showing wrong. Before it, what a pass would carry is not the unit's state but whatever the
  plan holds — a new document's defaults, a loaded file, a half-applied read — and putting that on the wire is
  not merely wrong for the controller: on a loopback or any shared bus, every other listener takes it for an
  operator's gesture. This gate is what keeps a second instance of this app from putting its startup plan
  values on the same bus — values the live instance would apply as incoming MIDI and write to the unit.
  Builds that take the instance lock do not run two at once ("One running instance"); an installed version
  from before the lock still runs beside one. So opening the output
  port sends nothing on its own, a fetch and a `.urxf` import do not open it (neither says the plan is the
  unit's state), a readback that threw or was cancelled does not either — the re-send hangs off the session
  being up rather than off reaching the `finally` all three land in — and Live sync ending, or the plan being
  replaced, closes it again. **What the fetch exclusion costs** is a motorised controller left showing what it
  was last told: touch that fader before a session opens the output side and its stale position is applied to
  the freshly fetched plan. Pickup mode is the answer to that, and the alternative — letting a fetch open
  it — is the one this rule exists to refuse, since a plan that agreed with the unit at the instant of a read
  is not a plan anything holds to it afterwards. A pass that is HELD — no readback settled yet, or no output port open — still runs: what it owes the
  receive side (a moved plan value un-engages a pickup binding) does not depend on the controller having heard. The receive side mirrors the guard: for 50 ms (`ECHO_MS`) after
  feedback goes out, the first incoming value equal to it on the same address is dropped as an echo and the guard
  disarms (a shared virtual MIDI bus, or a controller that re-sends its state when feedback changes it,
  would otherwise flip an edge-mode toggle straight back; consuming the echo one-shot keeps an equal real
  press right after it alive). It covers **both kinds**, and for a continuous control the damage it prevents
  is not a flip but an EDIT: a plan grid finer than the 7 bits the value crossed on decodes to a
  neighbouring detent, so the echo moves the value and — while live — writes it to the unit, once per
  feedback pass and so once per Live-sync start. The comparison is made in the domain the message was
  actually SENT in, since a note address carries on/off whatever position the sent cache holds; a fader
  bound to a note echoes back as full scale, which is the worst case in the family. The **14-bit forms carry
  no echo guard** — a cc14 echo arrives as two 7-bit halves that cannot be matched — and are kept from
  editing another way: an incoming 14-bit position equal to the one the control's plan value encodes to edits
  nothing, and a feedback pass that sends a cc14 records both halves as the pair's state, so each echoed half
  assembles to the position that was sent rather than against a stale half. That covers the values a plan
  holds off the codec's grid — the factory capture and a value read from the unit (1000 Hz between two of an
  EQ band's log positions), a 0.1 dB fine-mode gain, a setting
  finer than the wire (the Mono Delay time), a compander Release between two of the unit's knob stops — which the echo would otherwise move
  and, while live, write to the unit (`core/midi/controls.test.ts` drives it through the engine on the continuous
  controls the factory plan lists, the morphing bank's, and those of each insert effect and each FX type). Only a pass that actually sends records the
  pair: one that delivers nothing tells the controller nothing. At 7 bits the codecs alone would not hold
  the value either: not every control round-trips — the tuning screens' EQ frequency and Q, GATE attack /
  hold / decay, COMP attack / release and DUCKER attack, an SSMCS strip's Comp Drive, Out Gain, compressor
  attack / release, side-chain gain and band gains, and a delay effect's Delay Time, FB.Gain and BPM do not. COMP
  **ratio** and DUCKER **decay** are not on that list because each field is a stop table of the unit's that
  holds fewer stops than the wire holds positions, so a 7-bit echo decodes onto the stop it left from; the
  attack, hold and decay / release tables hold more.
  Setting `localStorage["urx-midi-log"]` traces every rx/tx
  byte string and the engine's per-message decision (drop/ignore/apply) to the console; a dev build also
  carries `window.__urxMidiProbe` (`ui/midi-probe.ts`), which records the same stream **with timestamps** on
  the engine's own clock plus the live-sync marks, because the question a console trace cannot answer is a
  gap — how long after a burst goes out the controller answers, and whether that answer lands before or
  after incoming MIDI stops being refused. **That clock has a floor in the shipping engine**: WKWebView
  clamps `performance.now()` to whole milliseconds, while jsdom and Chromium keep sub-millisecond values. `report()`
  therefore takes its decimals from the records it is printing and, when they carry none, says how many it
  counted — a gap shown as 0 ms there is *below the clock* rather than simultaneous, and one integral
  timestamp is not evidence about an engine. It follows that **no sub-millisecond figure in this document was
  taken with this probe**: the 0.13 ms echo latency `ECHO_MS` is sized against comes from a separate CoreMIDI
  monitor and lives in `core/midi/echo-repro.test.ts`. That recording is written to a **file** as well, because the ring
  alone cannot answer a question spanning a page load: it lives in page memory and `performance.now()`
  restarts with it, so a reload — in `tauri dev`, every HMR edit — empties it at the moment being
  investigated and leaves two pages' entries with no common clock. Records go to `midi-trace.jsonl` in the
  app's log directory, one JSON object per entry carrying an epoch stamp beside the page-relative one,
  batched 250 ms at a time so a controller sweep does not put a round trip behind each message, and rotated
  at 2 MiB keeping one previous generation — the link ledger's policy, through the same writer. Each page's
  run opens with a `page:open` record; the `pagehide` flush that would close the previous one is
  best-effort, for the reason the shell's own teardown is native, so what bounds a reload's lost tail is the
  batch window and not that flush. It is a **dev build's** diagnostic on both sides — `import.meta.env.DEV`
  drops the recorder from the bundle, and `debug_assertions` makes the `append_midi_log` command refuse — so
  an installed app neither writes it nor can be asked to. A refusal window timed by a clock protects nothing
  here: the whole resync goes out, and the window closes, before the loopback returns, and a window long
  enough to cover the loopback would only discard genuine input for as long as it lasted. That is why the resync is
  **not** kept inside the window: it goes out from `MidiControl.liveReadSettled`, which the Live-sync start calls once
  the session is up, after the latch clears. What protects the plan is the echo guard above, which
  decides by value and so does not depend on that latency at all.
- **Gating** — an incoming message is refused while a device read holds the plan (`deviceReadInFlight`:
  Fetch, the Live-sync starting readback), while a file flow does (`fileFlowBusy`: New / Open / Save /
  drop / `.urxf` import), or while a destructive round-trip run holds the **device link**
  (`deviceLinkHolder === "run"`: the self-test, `--prepare-modified`). That third latch is the one whose
  reason is not the plan: both runs perturb the device and then verify address by address that it holds
  exactly what they wrote, so a controller move that reaches the unit inside that window is reported as a
  write the device refused, and the self-test's restore then puts back a state that was never the
  operator's. It is also the only latch measured in **minutes** rather than seconds. It is read off the
  link holder rather than a flag of its own, so what refuses a message and what refuses a second
  connection ([Live control connection](#live-control-connection)) cannot diverge. Refusing it does not
  depend on whether Live sync is up — a controller is a physical surface the operator keeps moving, and a
  run is the one window in which what that moves must not become a device write. The refusal is decided in the engine, before any
  receive bookkeeping (the receive timestamp, the pickup engagement, the 14-bit pair assembly), so it
  consumes no state: the identical message applies once the window clears. It reaches the status line
  **once per window**, on the first message that would actually have edited something — incoming MIDI is
  wire-rate, and every refused message still reaches the trace log. During a run that means the status
  line stops showing the run's own "do not disconnect" line for the rest of it, which is accepted: the
  Device menu's entry still reads Cancel self-test, and a refusal nobody is told about is the worse
  trade. Three windows are deliberately outside it: an open modal (the MIDI
  panel itself is one, and a desk is a second physical surface), a live flush's converge / refetch await
  (it recurs per flush of a 1-knob drag, and an edit made inside one survives it, since the read merges
  rather than assigns), and MIDI learn (it binds a control, it does not edit the plan).
- **Applying edits** — an incoming edit runs the same funnel as a console edit: the pair mirror
  (`mirrorLinkedPair`) → `markChanged` (dirty + Live sync) → the ~20 Hz reflect shared with device follow
  (`requestReflect`) repaints the touched strips / nodes.
- **Persistence** — one `localStorage` key (`urx-midi`) holds the port choice (hardware-specific, shared
  across models) and the mapping list per model (control ids depend on the model's node set). Saved ports are
  reopened best-effort on boot. A port choice writes the entry of its own direction and leaves the other one
  as it is, so an entry naming a port this session does not hold — one whose restore failed or has not
  finished, an output given up after repeated failed sends — is still there for the next boot. "None" removes
  the entry of the direction it was chosen on.
- **Scope** — the browser / demo builds are out of scope (`isTauri` gate; the demo build dead-code-eliminates
  the feature). E2E stubs the Tauri IPC bridge to inject incoming messages and capture `midi_send` bytes
  (`e2e/midi.spec.ts`).

## Live control connection

Every device action (fetch, write, live sync, self-test) opens a connection through `vdConnect`, which runs
the Rust worker's `handshake`: it finds the unit, then confirms it is physically attached by reading
`/vd/synchronize` — `sync_status` is `"online"` only while a URX is connected. Device Center keeps listing a
unit after it is unplugged, and answers cached parameter reads for it, so the listing alone cannot tell a present device from a
stale entry; the `sync_status` check is what distinguishes them. On **both platforms**, with the unit
physically unplugged, the listing comes back unchanged, `/vd/synchronize` answers `"lost"`, and a parameter
read still succeeds out of the broker's cache — so of the shapes `no-device` collapses (below), the empty
list is the one not known to occur.

**Which unit, when the list holds more than one.** A unit that was ever attached stays listed, and the entry
that is not attached can be listed ahead of the one that is (a URX44V that was unplugged before a URX22 was
connected). So every listed unit is asked for `/vd/synchronize` before one is chosen (`choose_online` in
`vd.rs`): no unit online is `no-device`, one is taken whatever its model, and among several the model selected
in the app — the argument `vdConnect` passes — picks the unit. When that still leaves zero or several (two
units of one model, or none of the selected one), the connect stops with `multiple-devices`, since a session
addresses one unit and a guess would write to a unit the operator did not mean. A unit that cannot be asked
fails the connect rather than being skipped: it could be the online one. Once online, the handshake also reads the
unit's System firmware version from
`/vd/device` (the `firm_list` entry named "System") and carries it on `DeviceSummary.firmware`; the frontend
compares it against the validated `SUPPORTED_SYSTEM_FIRMWARE` (`core/control/firmware.ts`) and warns at the
start of fetch / write / live sync when it differs, letting the user continue or stop. The field is a
**three-valued** `Option<String>`, and the three values do not collapse: a version arms or disarms the warning
by comparison, `Some("")` means the unit answered with a list read in full that holds no System entry and legitimately
disables the gate, and `None` means the version could not be read — the read did not land, a row of the list
has no readable name or a System row no readable version (an empty name or version included), or two System
rows disagree — so it is unknown
rather than absent, and the operation stops instead of proceeding with the gate silently off
([Aborting on failure](#aborting-on-failure)). A device-lost push that arrives while the handshake waits for
`/vd/device` fails the connect as `device-lost`: Device Center answers that read from its cache once the unit
is unplugged.

**One transport, served to concurrent clients.** Device Center advertises a **per-session port** for each
listed unit on `:51770` (`/vddp_srv/devices`), and the link (the transport's `Connection`, which `vd.rs` opens) is a plain socket to that port
carrying newline-delimited JSON, one `vdp` message per line. The socket is scoped to one unit, so no message
names the unit, and Device Center serves the port to every client at once — any other tool touching the broker
leaves this app's link in place. The port is looked up on every connection and never cached: it belongs to a
Device Center session, not to a device. Device Center's other endpoint, a WebSocket on `:51780` that wraps the
same messages in an envelope naming the unit, is not used: it serves **one client at a time**, a second
connection silences the first with no error on either side, and the silenced one never comes back — including
Device Center's own UI, which is normally that client.

**Concurrency is what makes a reply hard to recognise.** The broker sends every notify to every connected
client, whether or not this session registered the address, so a notify for the address a command is waiting
on arrives whenever anything else touches the unit — and the reachable-by-everyone route is the one that makes
that ordinary rather than rare. A notify names the address it is about, so matching a reply by address alone
lets one answer the command: a read returns the pushed value instead of the read, and a write, finding no
`response_code`, reports a write that landed as refused and aborts. The shared transport therefore matches a
reply on **verb and address together**, and a POST reply also on the request's single `operation` (`value`,
`regist` or `unregist`), since a write, a registration and an unregistration are all POSTs on the address. A
notify never answers a command: it goes to the delivery path, to the tokens that registered its address.

**The same on both platforms.** A difference in the endpoints or the
reply shapes would mean the Windows build could not connect at all. On Windows it is
the same: the same endpoints, the same replies, the same handshake, and live sync and a write both reach
the unit.

**The shell has one connection slot, so "a second connection" is not what happens.** `VdState::install`
stops the worker already installed before putting the new one in, and commands are addressed to whatever is
installed rather than to the connection that opened them (`sender` takes no epoch). A second `vdConnect`
therefore **takes the first one's link**: the original owner's next command silently rides the new
connection, and the moment that owner disconnects — by its own epoch, correctly — the first one's next
command fails as `not-connected`. `core/control/connection-race.test.ts` models exactly that contract, and
the epoch guard it exercises is about a *stale teardown*, not about two links coexisting.

For a destructive round-trip run the cost is not a failed action. The run perturbs the unit and then
verifies it address by address, so being cut off mid-perturbation leaves the unit silent-but-modified with
the captured original living only in the dead call stack — the same unrecoverable shape as an HMR reload
during a run.

**So the link is held by exactly one thing at a time, named.** `deviceLinkHolder` is one of `fetch` /
`write` / `compare` / `device-setup` / `follow-usb` / `live` / `run` / `update`; `holdDeviceLink` takes it or refuses,
`releaseDeviceLink` gives it back and ignores a release that does not name the current holder (the same
rule the epoch enforces on the Rust side). **A live session gives it back when the LINK goes, not when the
toggle does**: `releaseLive` waits out a follow read still doing round trips, and a read carries no epoch of
its own — `vd::sender` hands it whatever worker is installed when it asks — so an action connecting in that
window would replace the worker under it and its epilogue would re-base and flush through the session that
replaced it. The holder is therefore handed back at the end of that release, and even when the disconnect
fails, since a link that cannot be closed must not leave the app locked out of its own device actions.
Every frontend path that opens a connection goes through it:
`withDevice` for the seven menu actions, `activateLive` for the whole activation — **not just its connect**,
since the starting readback runs for seconds with `liveSessionUp` still false — and the two runs, which
call `vdConnect` from `core` and so cannot be funnelled any lower.

`syncDeviceActionUi` is that latch's affordance: while the link is held, every device entry greys **except
its holder's own**, which is that holder's Cancel (fetch, write, compare, the self-test) or its stop (Live
sync). The rate picker locks for every holder but a live session with Follow USB off — a rate change
re-clocks the unit and renegotiates the USB stream, so that session asks first (`confirmLiveRate`). The model picker locks for a live **session** only, which is the one entry that unlocks at the toggle
rather than at the disconnect: a switch replaces the plan wholesale (which is
why `loadPlan` ends a session), and while live the picker is the only surface naming the unit on the wire —
the on-air tally prints the tag alone rather than repeating a model the picker already states, since a
mismatch is refused before any read. A live *start* is deliberately not covered: the model may still change
there (`offerModelSwitch`), and the switch is refused for the read's duration by `deviceReadInFlight`.
The other order is refused at the read: a Fetch or a Live-sync start whose connect lands while a file flow is
already running — a Save or Open dialog up, a document being read, a discard confirm unanswered — reads nothing
and lets the link go (`status.busyFileFlow`), since that flow holds the plan as it stood when it began.
A **write** holds the plan the same way: it converges the plan it was confirmed for and re-reads it after
every await, so while a write holds the link every wholesale replacement — New, Open, a recent row, a dropped
plan, the model picker — is refused (`status.deviceLinkBusy`), at its entry, or at `loadPlan` for a flow
that entered before the write took the link.
Follow USB is the one exception in the other direction: a live **session** lends it the session's
link (its handler writes over that link rather than opening one, and on a URX44V the session
survives the re-clock), so it stays usable while live and greys for every other holder — including a live
*start*, where the session is not up yet and the same handler would take the connecting branch.

The lock is the affordance and the latch is what makes it true, which is why both exist: a drop target, a
keyboard path or a click that races the lock reaches `holdDeviceLink` and is refused there, with the status
line saying so rather than the action silently doing nothing.

**A write is refused only for a reason the unit or the operator gives** (`AGENTS.md` "Conventions" holds the rule).
A restriction with neither basis is a defect rather than a precaution: that is why the Device setup screen, the
rate with Follow USB off and the whole device in scope, the `.urxf` import and the device scope stay open during
Live sync, and why the Delay under tempo Sync stays turnable. The SIM view holds the same line toward the unit
("SIM view (the unit's LCD)").

Every failure raised outside the UI layer returns a stable, machine-readable code rather than a raw English
string — see [Error codes](#error-codes) for the scheme. The broker link's are `broker-unreachable` (Device
Center not running), `no-device` (running, but no URX attached — the empty-list and `sync_status != online`
shapes, an empty status included, collapse to this single code, since the user's remedy is the same; a device
list that does not answer is `broker-timeout`),
`multiple-devices` (more than one URX online and the selected model does not pick one of them),
`control-worker-gone` (the Rust worker thread died, stopped responding, or panicked — handshake, command send,
reply-wait, and task-join failures all collapse to this code), `not-connected`, `device-lost`, `broker-closed`,
`broker-timeout`, `broker-rejected` (a write the unit refused), `broker-rejected-read` (a read it refused),
`broker-bad-response`, and `broker-io`.

The first four name a state the user can act on directly, so `connectFailureStatus` lets them **replace** the
"<action> failed: …" frame instead of filling it; every other code fills the frame, localized like any other
embedded cause. The MIDI panel's `midiErrorStatus` is its peer, treating `midi-port-not-found` the same way.
Because the connect doubles as a pre-check, fetch and live sync connect *before* prompting to discard edits, so
a no-device state is reported plainly without first disturbing the plan.

### What the app models, and what it leaves to the unit

Three kinds of device-side change are handled differently, and the distinction decides whether any code is
written at all:

- **The unit switches what a value reflects.** A meter that follows the output patch, the engine array an
  insert-FX selector rebinds, the 4-band EQ the unit recomputes while 1-knob EQ is on. The app subscribes or
  reads and does **not** model the switch: two copies of the same switching logic drift apart, and the unit is
  the one that is right. So `insertFxParams` addresses the engine by effect family and lets the unit move the
  pointer, and the EQ band commands are simply not emitted while 1-knob is on.
- **The unit changes actual state.** Selecting an insert effect turns its ON switch on by itself. Here the
  write model's contract applies instead — `planToCommands` writes absolute state, so the plan has to win: the
  ON parameter is emitted *after* the selector and after the engine values it applies to, to put the unit
  back where the plan says. Leaving this one to
  the unit would silently make an effect the user switched off audible again.
- **The unit changes actual state and announces none of it.** A sample-rate excursion past a selected insert
  effect's ceiling clears the selector, the pointer and the bypass, and the only address the unit reports is
  the rate; coming back to a supported rate restores nothing. The read that rate notify escalates to is the
  first thing that sees the cleared values, so this one is settled in the MERGE: `insertFxHoldKeys` names the
  keys a device-follow read keeps the plan's own value for, and `readIntoPlan`'s `hold` takes them out of the
  patch (the source arbitration under `readback.ts` in "Source layout" is that parameter's other user). The
  device view still carries what the unit answered — that is what leaves the plan and the live
  snapshot disagreeing, and the ordinary outgoing diff is then what sends the effect back, selector first,
  then the stored engine values, then the bypass intent. That re-send is accepted at the rate that cleared the
  effect and survives the return, which is why the app does not wait for the rate to come back before sending.
  What separates it from the OTHER clearing — a Signal Type transition, which drops the effect on both
  members of a pair — is the notify stream rather than the read's own values: the
  transition announces the selector and the bypass on both members while the excursion announces the rate and
  nothing else. That distinction has to come from the notifies because a read is not a snapshot — its
  addresses are answered hundreds of milliseconds apart, and the pair's Signal Type is read *before* the
  selector, so a transition landing in that gap leaves the two values equal and stale. A route the unit
  announced during the read is therefore left alone (`HoldContext.announced`, fed from `DeviceFollow`'s
  `onDeviceParam`).
  The rate is read from the notify stream for the same reason: an excursion can be over before the read asks
  for the rate address at all — 48 → 96 → 48 leaves the read holding a rate the effect runs at — so the hold
  asks the read's rate AND every rate the unit announced on the way (`HoldContext.ratesSeen`). That list is
  deliberately NOT scoped to the read's own window, unlike the announcements above: the rate notify that
  escalated to the read arrives before it starts, and it is the one carrying the rate that did the clearing.
  It does not outlive a session, though: a Live-sync start's own read establishes the unit's rate, so the list
  is emptied once that read lands, and a rate a session that has ended was told about decides nothing in the
  next one.
  It also survives a read that established no rate, rather than being emptied by whichever read ends first —
  reconciles run one at a time, so a SCOPED read for another node sits between the notify and the full read
  it escalates to. That scoped read is where both halves matter: it never asks for the rate address, and it
  is not therefore blind — it reads a node's insert FX like any other body value, so one already running when
  the unit clears an effect is the FIRST to see the cleared selector. Deciding only from a read's own rate
  would leave it adopting the clearing, with nothing for the full read behind it to keep.
  What separates this from an operator's own No Effect on the unit is the rate the READ has evidence of —
  the one it established (`ReadbackResult.deviceSampleRate`) or one the unit announced while it ran — never
  the plan's own copy, which under the *Scene only* device scope is restored across a read and can name a
  rate the unit left long ago. A read with NEITHER holds nothing, so an operator clearing an effect by hand
  is adopted. The status line says how many values were kept, since the console is not reachable in an installed
  build.

- **An edit in the Inspector takes the state the unit's own panel leaves behind.** Four of the panel's controls
  change more than the value they set, because the unit does. **BUS Type** resets the MIX's send bank — every
  send level into it to -∞, every send ON off under FIXED and on under VARI, with the PRE/POST tap and the send
  pan kept — and FIXED turns the MIX's Pan Link off, which VARI leaves off (`routing.ts` `resetMixSendBank`,
  through the panel's own `onSetBusType` action; the reset and the BUS Type are one undo entry). An FX channel's
  **EFFECT TYPE** puts each parameter the incoming type uses at that type's factory value and keeps a key only
  another type uses, which is what the unit's refill does to the slots (`fx-effect.ts` `fxTypeDefaults`, through
  the panel's own `onSetFxEffectType` action). The insert-FX selector's **No Effect** turns the bypass off. The
  STREAMING **Delay Time** is kept on the unit's 0.01 ms grid. Each rule sits in the panel's own control, or in an
  action rather than in the node-param funnel every surface reaches. The EFFECT TYPE action is also the one the
  CONSOLE's type list and the SIM view's EFFECT TYPE reach, so a type chosen on any of the three puts the same
  defaults in, and the type a channel already holds, picked again, changes nothing; the other rules stay the panel's, so MIDI and the tuning screens, which reach the funnel, keep the
  behaviour they had.
  Under Live sync the write then carries what the unit already holds. A BUS Type write's converge reads back a
  bank the plan now agrees with. The park in front of an EFFECT TYPE write reads the outgoing array as it does for
  every writer, and leaves standing the keys the panel's selection put at the incoming type's defaults — named per
  channel to the read as `keepFx`, from the `fxReseeds` record `onSetFxEffectType` makes and that park spends —
  so a value moved on the unit's panel for the outgoing type is not filed under a key the two types share and does
  not go out in place of the incoming type's default, while a key only the outgoing type uses is still parked
  (`readback.test.ts`, "leaves the keys keepFx names standing"; `main.device.fx.test.ts`, "leaves the defaults an
  Inspector selection took standing"). Only the park in front of that channel's type write is handed the keys, and
  a record no type write is pending for — the channel has left the type, as an undo of the selection leaves it, or
  the unit was last sent it, as selections that come back to the unit's type leave it — is dropped by whichever
  park runs next (`app/fx-reseed.ts` `takeFxReseeds`), so a later converge reads what the panel moved. A type
  chosen from the CONSOLE, or a session starting or ending, drops the record too.
  No Effect's OFF is not written: on a MIX output insert the unit ignores a bypass write once its selector is No
  Effect and engages the bypass with the next selection whatever it held, so the write sends the selector alone (`translate.test.ts`, "the insert-FX bypass beside No Effect").

- **The unit keeps a UI state per element and announces it for one.** The side a stereo channel shows: the unit
  keeps one per stereo channel, but its LCD selection carries the side of the selected channel only, and
  that is the only one it announces. The app keeps its own side per channel (`stereo-side.ts`) and links it to
  the selection while live: a Live-sync start and each notify of it show the selected channel's side, and a
  switch made in the app writes the selection — which also moves the unit's selection frame to that channel. A notify
  carrying a value the app wrote moments earlier is the unit's answer to it and is consumed (`LcdEchoes`), so
  two switches in a row do not bounce. One write is on the wire at a time: the switches made while it is go
  out as one write of the latest side, and not at all when that is the side the write sent — the unit leaves
  most of two writes 20 ms apart unannounced, so the answers cannot be counted. A selection the unit makes itself
  drops the switches still waiting, and a session's release waits for its write on the wire before it disconnects,
  so that write's answer lands before another session can start. A stereo channel selected on the SIM view's LCD,
  or its side switched there, is written the same way and shows its side here. No plan key moves either way.

- **CUE: the unit changes state it does not announce, outside the plan.** The [CUE] of a mono channel, a stereo
  channel, an FX channel, STEREO, a MIX bus or STREAMING is cleared at power-off and kept in no scene and no
  settings file, so the app holds it as state of the live session (`control/cue.ts`) and never in the plan: no
  dirty flag, no undo entry, nothing saved. The six fall into an INPUT group (the channels and the FX channels)
  and an OUTPUT group (STEREO, MIX, STREAMING). Cues within a group add up; a cue in the other group clears
  every cue of the group in use; the output cues an input cue cleared come back, all of them, when the LAST input
  cue goes off, and a new output cue in the meantime discards them; input cues never come back. A STEREO-linked
  mono pair shares one flag, and linking a pair copies the primary's flag onto the partner (cued or not —
  a cue on the partner alone is cleared) while unlinking keeps both; the unit announces the copied flag, so
  the notify path takes it and the app models none of it. None of what the unit clears or puts back is announced on a write over the link, and
  a press on its panel announces only part of it (a cleared input flag when an output cue is pressed, and the
  0 of an output it was holding when its CLEAR CUE is pressed), so `CueSet` applies these rules to every change
  from either side rather than waiting for a notify. A notify carrying a value the app has just written is its
  answer (`CueEchoes`), and a mirror the unit sets beside a flag (MIX's second instance, STREAMING's) is
  consumed. The flags are read at a Live-sync start and again once the session is up (a press between the
  first read and the notify registration is announced to nobody), inside every whole-device follow read (a scene recall
  reaches the app as one), 300 ms after a press on the unit settles, and behind every cue written from the app —
  the last two because a cue cleared before the session started can still be held by the unit and put back with no
  record of it in the app. The app's
  writes go out one at a time, in order, and each counts as done only once the unit has announced it (or the
  settle window has passed, for one that changed nothing): the unit acks a write before the flag is readable, a
  read in between answers the value the write replaced, and the flags the unit clears or puts back with the
  write become readable with that announcement (see "A write is not readable when it is acked"). A read is taken
  only when no write is waiting and nothing changed while it ran. **[CUE Mode]** (System 1.5:
  Mix CUE or Last CUE, one setting for the unit, kept in its settings file and in no scene) is read with
  the flags at every one of those reads and registered for notify beside them. Under Last CUE a cue turned on
  also clears the other cues of its own group, so `CueSet.apply` does; the two groups still clear each other,
  and the one output cue an input cue cleared still comes back with the last input cue off. A switch of the
  mode turns every cue off on the unit, which announces the mode and none of the cleared flags: `CueSet.setMode`
  empties the set, a switch made in the app (`setCueMode`, refused with no session) is written in the same
  one-at-a-time line as the flags with a read of them behind it, and a switch on the unit's panel schedules the
  same 300 ms read a press does. The mode is outside the plan as the flags are. A unit before V1.5 has no
  such address, and a session whose starting read cannot be completed does not start. **Clear CUE** turns the input cues off first, since turning the last input cue off is what puts
  the held outputs back, reads the flags behind those writes, and then turns off every cue that read found —
  outputs held from before the session included. A read is taken into the set it was started for: a session's end
  or a model change replaces the set, and a read that lands after it is dropped. A session that fails to start
  forgets the cues its starting read took. A session's end forgets every
  cue, and with no session nothing switches one: the CONSOLE chips (which stay MIDI-learn targets) and the inspector's
  CUE row are read-only, and a
  MIDI control assigned to a CUE is refused.
- **RECALL SAFE: the unit copies a row it does not announce, outside the plan.** A mono pair linked over the link
  or on the unit's panel has its first row put on its second, and a row pressed on the panel of a linked pair, or
  written over the link, reaches the other row; the unit announces neither copy, and the other row's read can keep answering what it
  held, so neither a notify nor a read brings it in. The session models the copy (`withLinkCopies` and the link
  notify path in `main.ts`) and holds the copied row over a read until the unit announces it or takes a write to
  it. A pair a scene recall links keeps its rows, and the unit does not announce that link, which the app reads
  at the recall's bulk notification instead (see "SCENE > [Recall Safe]" under "SIM view (the unit's LCD)").

Which case a parameter falls into is settled on the unit rather than assumed: the change is made on the
unit and the *other* parameters and readouts are observed — especially those downstream of the one being
operated — before either behavior is implemented.

### Event timing while Live sync is up

While the session is up, four kinds of event move values, each on its own window: an **edit made in the app**
(a view, the inspector, a tuning screen, or an incoming MIDI message), a **device-side change** arriving as a
notify, the **internal re-bases** those two schedule, and the **display update** that shows the result. What is
*not* sent, and what is dropped rather than queued, is as much a part of the contract as what is; the notes and
the two tables below name where. Every interval quoted is the constant in the source: `DEBOUNCE_MS`
(`control/live.ts`), `RECONCILE_DEBOUNCE_MS` / `IDLE_FULL_MS` / `MAX_CONCENTRATION` (`control/follow.ts`),
`REFLECT_MIN_MS` (`main.ts`), `FEEDBACK_DEBOUNCE_MS` (`ui/midi.ts`). The defects this timing exists to prevent,
and the harness that measures them, are in [live-race-harness.md](live-race-harness.md).

#### An edit in the app → the device

```mermaid
sequenceDiagram
  autonumber
  actor OP as Operator
  participant V as View<br/>graph, console, inspector
  participant P as plan
  participant L as LiveSync<br/>control/live.ts
  participant D as Device

  OP->>V: fader drag, first step
  V->>P: write the value
  V->>L: markChanged, then schedule
  Note over L: opens a 120 ms window<br/>a trailing throttle, not a re-arming debounce
  OP->>V: further steps, roughly 25 ms apart
  V->>P: overwrite the same key
  V->>L: markChanged, then schedule
  Note over L: the window is already armed<br/>the edit joins it and nothing re-arms
  L->>L: flush translates the whole plan and diffs it against the snapshot
  loop every command whose value differs from the snapshot
    L->>D: write paramId x y value, through the control package where it owns the setting
    D-->>L: ack
    L->>L: snapshot.set, so this address is now device truth
  end
  L->>D: each name the name snapshot does not already hold, through the package where it writes the name
  L->>V: onSent count to the status line
  Note over P,D: the drag's intermediate values were overwritten in the plan<br/>before the window closed, so no command ever carried them
```

Every edit funnel reaches `markChanged`, so a graph drag, a console fader, an inspector field and a mapped MIDI
control all enter here — the `WriteSource` argument only changes what the trace ledger attributes. The same
call schedules the MIDI feedback pass (120 ms, `FEEDBACK_DEBOUNCE_MS`) and opens the undo entry, which closes
at the next gesture boundary rather than here ([Undo / redo](#undo--redo)).

One window costs a whole-plan translate plus a diff — 0.20 ms for the URX44V default plan, 782 commands — so
flushing per window rather than per gesture is 0.2% of a core. A re-arming debounce sends *nothing* while
a drag is in motion: the device only ever hears the end of a move.

A snapshot entry is written after its own `vdSet` returned, so a flush that stops at a failure leaves every
unsent address a diff. The failure itself ends the session ([Aborting on failure](#aborting-on-failure)).

The command list is translated once, at the top of the flush, but the snapshot each command is diffed against
is not frozen with it: the follow side writes into it from inside those awaits — `noteDirect` for a direct
notify, `capture()` for a reconcile's whole re-base. Both bump a counter the loop checks between commands, and
a flush that sees it move **re-takes the translate** and reads its remaining values from that. Without it the
loop would reach an address the device has just moved and send the value the plan has stopped holding — the
device's own previous one, back over the hand still on the knob, with the idle safety net then reading that
reverted value into the plan. Only the values are re-taken: the order stays the flush's own (a type selector
types the array after it), an address that grew during the flush stays out (it is an app edit, and its own
`markChanged` scheduled the trailing flush that carries it), and one that left the plan is skipped.

#### A device-side change → the app

```mermaid
sequenceDiagram
  autonumber
  participant D as Device
  participant F as DeviceFollow<br/>control/follow.ts
  participant L as LiveSync snapshot
  participant H as follow hooks<br/>main.ts
  participant P as plan

  D->>F: param notify, address and value
  alt Follow USB
    F->>H: intercept updates the badge and consumes the notify
    Note over F: no settle window — the address has no owner node,<br/>so letting it through would escalate every change to a full re-read
  else LCD selection
    F->>H: intercept consumes the answer to our own write, or shows the selected stereo channel's side
  else HOME's Sends destination
    F->>H: intercept consumes the answer to our own write, or shows the destination chosen on the unit on the SIM view
  else a CUE flag, or an instance the unit sets beside one
    F->>H: intercept consumes our own write's answer and a mirror, or applies a press on the unit to the cue set and re-reads the flags 300 ms later
  else the value equals the snapshot
    F->>F: an echo of our own write, dropped
  else a fresh device-side change
    F->>L: lookup resolves name, owner node and follow kind
    alt follow direct, a node-local scalar
      F->>H: applyDirect
      H->>P: decode the value straight in, no read-back
      H->>L: noteDirect patches that one snapshot entry
      H->>H: absorb those keys into the history baseline, then requestReflect
    else scoped: EQ, dynamics, structure, sideEffect
      F->>F: remember the owner node for the settle
    else unknown address, or more than 3 controls in one window
      F->>F: force a full reconcile
    end
    Note over F: settle timer re-armed to 300 ms<br/>idle timer re-armed to 900 ms
  end
  Note over D,F: 300 ms with no notify
  alt a read is needed: forced full, or the remembered owner nodes
    F->>H: reconcileAll, or reconcileNodes
    H->>D: read the whole device, or just those nodes, into a private clone
    D-->>H: values
    H->>P: merge, device truth first and edits made during the read over the top
    H->>L: resync from the copy the read ran against
    F->>D: re-register the writable address set when the plan's shape changed
  else the window held direct notifies only
    F->>H: requestReflect, since the values are already in the plan
  end
  Note over D,F: 900 ms with no notify: one full reconcile as a missed-notify safety net
```

Which branch a parameter takes is the catalog's `follow` flag, not a guess at the notify: `direct` is the
node-local scalar set (fader, pan, on, level), everything else is read back so a scoped read can never drift
from a full one. A parameter flagged `direct` that `applyDirect` cannot actually place falls back to the scoped
branch rather than being dropped.

More than `MAX_CONCENTRATION` distinct controls inside one settle window is not two hands on the unit but a
scene or preset recall, which changes more than a scoped read would catch — hence the escalation. A reconcile
that cannot read **stops following** instead of leaving the plan claiming values the device does not hold: the
notify already fired and nothing re-triggers the read, so the next converge would write the stale value back
over the operator's own move on the hardware.

**A reconcile waits while a flush is writing** (`DeviceFollowHooks` `deferReconcile` → `live.isWriting`): from the
edit that schedules a flush until that flush, and any queued behind it, is done. A read taken earlier answers an
edited address with the value the edit replaces — the flush has not sent it yet, or the unit still answers the
pre-write value — and the merge takes a read's value wherever the plan holds what it held when the read was issued,
which an edit made before the read does; what the merge protects is an edit made during the read. An edit waiting in
the flush window survives the re-read an ordinary device change takes (`t1b-overtake.spec.ts` pins it). Once the
wait ends every edit has been sent and acked, and the read's
settle waits out their announcements. A converge runs inside a flush, so the wait covers it too, for two further
reasons: a converge rewrites the whole write scope round after round, so a read taken there is a read of a device
the app is part-way through changing, and the two readers interleave on the link for as long as the round runs,
which is what the race harness reports as invariant 4. A read already running when an edit is made is not stopped:
the flush that edit schedules goes out beside it, and the merge keeps the edit. The window is **kept, not spent**:
every node the burst named is still re-read, on the settle timer's own re-arm, which is also what ends the wait —
nothing in `follow.ts` hears a flush finish. A pass deferred past `IDLE_FULL_MS` stays the full sweep rather than
being downgraded by the timer that retries it.

**A reconcile also waits while a Track Count read after an undo or a redo is still to land** (`rereadTrackCount`,
"Sample rate and Follow USB"). Until that read lands, the plan's count is the entry's prediction, and the unit may
hold another one. A reconcile that read the unit first would bring the unit's count in beside the change the unit
made, as part of that change, and a reconcile that brings in anything but the rate drops both undo stacks. Waiting,
it finds the count already taken, and keeps the history wherever the unit itself changed nothing else.

#### A write is not readable when it is acked

A write is acked before the unit will answer for it, **and the window is not small**: a GET of a just-written
address answers the value that write REPLACED until that write's own change notify arrives. The notify is the
boundary rather than an estimate of it — a read before it never answers the new value, and a read after it never
answers the old one. The ack tells nothing about the window, and it is always the ack that lands first. The
parameter's class is irrelevant: a `sideEffect` head, a `follow: "direct"` scalar, plain storage and the PEQ band
gains behave the same. Two consequences bound any repair. What a `sideEffect: "refetch"` head makes the unit recompute
goes readable within a few milliseconds of the head's own notify — **1-2 ms after** it for the EQ 1-knob LEVEL, 2-4 ms
for the preset its TYPE loads, and announced behind the head within a millisecond for SSMCS Morphing, Sweet Spot Data,
the COMP 1-knob and its Level, and the insert-FX drivers (the multi-band compressor's 1-knob and Level, Pitch Fix's
MIDI Control), while the EQ 1-knob ON recomputes no band — so no separate wait is needed for what those writes make
the unit recompute; and a write of a value the unit already holds emits **no notify at all**, so a wait for one has to
be able to end on a timer.

`core/control/settle.ts` is that wait, and the whole of it is one sentence: **the answer for an address this flush
wrote is the value the DEVICE ANNOUNCED for it, never the value that was sent.** An acked write the unit silently
discarded is indistinguishable from one it took, so answering from the send would put a value on the unit's behalf
that the unit does not hold — with plan and snapshot then agreeing, no diff left to retry, and the unit never
speaking about it again. It is also why a write the unit quantised, clamped or refused needs no case of its own: a
notify is a confirmation whatever value it carries, and that value is the answer. An address the unit has said
nothing about is simply absent from the result and comes off the device like any other, which is an ordinary blind
read and the one answer that cannot enshrine a divergence.

`DeviceFollow` registers its notify subscription with the settle and feeds it every notify **before** the echo and
intercept filters — the answer to our own write IS an echo, so a settle fed after those would never see the one
message it waits for. A notify counts as OUR write's announcement only if it arrived after that address's own
`vdSet` was issued, so the mark is taken **per address** rather than once per flush: the loop awaits per command, so
a device-side notify for the fader can easily land before the fader was reached. A notify that lands after our
write was issued and before that write's own announcement reports a value the write replaces, since the unit
announces changes in the order it makes them: the follow layer does not put it into the plan
(`LiveSync.hasUnannouncedWrite`, and `hasUnannouncedName` for a rename, which `DeviceFollow` asks as
`isSuperseded`) and re-reads that node instead, and a notify that predates the write leaves the address to be read
off the unit. The re-read is held until no write a notify in its window stands behind is still unannounced: until
then the replaced value is the last thing the unit said about the address after the mark, so the settle would
answer the address with it, and a read of the address answers the pre-write value. What keeps the merge right when
the attribution is wrong is that held re-read; the mark buys one fewer spurious reconcile. The board keeps the
operator's value throughout, and no flush sends the replaced value back; `t1b-overtake.spec.ts` ("a device value our
in-flight write replaces is neither shown nor written back") and `t1d-name-window.spec.ts` ("a rename our own rename
in flight replaces is neither shown nor written back") pin it.

Two ways the wait ends, and which one an address gets is decided by what the snapshot held:

| | The snapshot held | The wait ends at | Because |
| --- | --- | --- | --- |
| class (a) | a DIFFERENT value | that address's own notify | the unit must change, and a change is announced |
| class (b) | NO entry | the bounded window | the write may be a value the unit already holds, and a no-op emits no notify at all |

Only the addresses inside the read's own scope may hold it open (`mustSettle`); a collateral write to some node this
read does not touch names no boundary it needs and would cost the drag that produced it a window. Those outside the
scope are still judged: one the unit was OBLIGED to announce (class (a)) and did not is a write that went nowhere,
and the settle reports it — at the bound, not when the wait happened to end on some other address — to whoever
registered as its notify source. `follow.ts` is that source, and its repair is to arm the **existing** idle full
reconcile. Widening the read instead would undo the reason it is scoped, and class (b) must never arm it: a
legitimate silence would order an ~800-read sweep every time.

Nothing is withdrawn from the handle the flush passes over, and nothing needs to be. The read is answered from what
the unit announced and **the last announcement wins**, so an address the operator moved on the board after our write
comes back carrying THEIR value. A `capture()` landing inside the flush needs no answer either: it re-authors the
snapshot from a device read, and a device read cannot contradict a later word from the same device.

**The name path has the same window, and the numeric repair cannot reach it.** A channel name read just after it
is written answers the PREVIOUS name. `writeOverlay` answers an address
out of what the unit ANNOUNCED for it, and no name announcement can reach it: names are not emitted by
`planToCommands` but written on the name path (`deviceWriteName` through the control package, or `vdSetStr`), and
that loop records a NAME in nothing the
overlay is built from — it records a mark for a catalog string write (the SSMCS preset, as `boundaryMarks`), and a
name is not one, so a name address is never in the `PendingWrites` handle. A settle on one would always spend its
whole bound, and answering from the send is what this section forbids. The notify itself does arrive —
name addresses are in the registration set because the follow carries a device-side rename, which is the
paragraph below; an address in no registration has every notify dropped by the transport, which hands one only to the tokens that registered it. So the refetch does not read names at
all: the read exists to collect what the unit RECOMPUTED, and no parameter write makes the unit recompute a name.
Leaving it in could only do harm — a rename flushed in the same window comes back as the name it replaced and
goes into the plan and the name snapshot together, so they agree, no diff remains, and the rename is reverted
with nothing left to retry. Unlike a numeric revert it does not oscillate, so nothing draws attention to it. A
rename made on the unit still arrives: every other read path (device follow's reconciles, Fetch, compare, the
self-test) runs the same pass with no pending set and still reads names.

Registering them is what the follow costs, and it is small: **17 name addresses on a URX44V and a URX44, 15 on a
URX22** (mono channels differ), against the ~800 the numeric set carries — and a name notify only fires when
someone renames, so there is no steady-state traffic at all. The set comes from `nameControl` over every node the
model has, not from what the plan currently holds: a node the operator has not named yet is registered all the
same, and a stereo pair is registered at both of its `instances`, so both are real addresses rather than an
extrapolation from a numeric sequence. `planToNameWrites` is the write side of that same identity and is
deliberately not the same set — it skips a node the plan holds no name for, and it carries one string that is not
a name at all: the SSMCS Sweet Spot preset. That one **is** registered, and separately, because it is a
catalog row rather than a name — it resolves through the numeric index to its owner node, so a preset changed on
the unit takes that node's scoped read instead of a direct placement, and a write of it can end its settle on the
unit's announcement. Not the write that PUTS it there: the mode change's own flush writes the preset on the string
path ahead of its converge, and the registration that covers it is posted at the end of that same flush — after
the settle has spent its bound. It is registered only while the plan carries a preset, i.e. while the channel is
in SSMCS mode.

**The set is re-registered by the flush that changes it.** `capture()` is what rebuilds the set, and a flush
reaches one only through a `sideEffect` param's converge or refetch epilogue — a COMP/EQ mode change does, and
nothing without such a head does. So the flush also **compares the emitted set against the follow list before its
first await**, and rebuilds the list (not the snapshot — nothing has been read) when they differ. That comparison
has no reachable trigger today, and the inventory below is why it exists rather than why it does not: `SEND_LEVEL` /
`SEND_PAN` / `SEND_ON` / `SEND_TAP` carry no `sideEffect`, so a wire edit is the shape that would move the set with
no capture behind it — but **every connection the default plan carries is fixed routing the graph refuses to cut**,
and of the **310 routes** the model would let an operator draw, the emitted set moves for **none**. The property
holds by construction instead of by that inventory staying true.

Without a request from the flush, an address a mode change adds would stay unheard until the next reconcile
happens to run. The flush asks the follow layer to re-subscribe at its END, never inside itself: a
re-registration replaces the subscription, registering the new set's addresses and releasing the old set's one at a
time on the worker that carries the flush's writes, and doing that mid-flush would put those requests between the
writes and the notifies the refetch's settle is waiting for. It is a replacement and not an unsubscribe followed by
a subscribe: an address both sets hold stays registered throughout, where unsubscribing first would leave the unit
unheard from until the new registrations were in, and a Console Lock or a scene recall made in that gap would never
reach the plan. `DeviceFollow.refresh` compares the set's identity and returns without touching the broker
when it has not moved, so an ordinary flush costs one comparison and no traffic; it is deliberately not `begin`,
whose generation bump is how an in-flight registration tells a dead session from a live one. Registrations run one
at a time within a generation: `refresh` is fire-and-forget from a flush and shares no lock with the other two
callers, and two of them in flight under one generation each install a handle and a settle source over the
other's. The overwritten handle costs nothing (`vd_params_unsubscribe` takes no argument and acts on the
connection, so either handle releases the stream); the overwritten settle source is a sink left in `writeSettle`'s
module singleton that `end()` cannot reach, which is the pairing this section's own registration invariant states.

**A registration belongs to the session that asked for it**, and two places have to say so rather than read the
generation when they run. A queued call waits for the one in front of it, and that wait outlives its session
whenever `end()` lands inside it — reading the generation at its turn would make an ended session's re-registration
run as the NEXT session's, alongside the one that session already has on the wire, which is the pile-up the queue
exists to prevent. And a rejection leaves the registration by exception, so it never reaches the post-await
generation guard: `refresh`'s catch compares the generation it started with before it stops anything, or a refusal
arriving after its session ended stops the live one instead, with nothing to restart it. A reconcile's catch
(`runReconcile`) and a flush's catch (`LiveSync.flush`) compare it the same way, and neither holds the next session
back: a reconcile still running for an ended session does not make the next session's reconciles wait behind it,
and a flush asked for in the next session while an ended session's write is still out is sent once that write is
answered.

**Follow-only cases join for the same reason as the names**: an address the app only READS is in no
registration unless it is listed here, so the unit's announcement would reach nobody and the value would catch up
only at the next full read. The first two announce a front-panel change, which is what separates them from the
addresses that genuinely stay silent — D.Gain
and the FX / insert-FX engine arrays emit nothing when the panel moves them, and for those a registration would be
useless for that purpose. **A device-side RECOMPUTE is a different trigger and does announce**: writing an FX
delay's Sync, Note or BPM makes the unit recalculate the delay time from BPM and the note value and notify the
array address it wrote. So the silence is about the front panel, not about the address.

| Address | When and why the app does not write it | Which node's scoped read repairs it |
| --- | --- | --- |
| CH → FX send tap | PRE cannot be written over the control link (`sendTapWritable`) | the **channel** — its scoped read re-reads `params.tap` for every bus it sends to |
| microSD Rec Track Count | over the control link it can only be set to "two tracks" | **`out.sdrec`** — the node Track Count lands on, and the only address that read touches |
| the FX delay time the unit computes (slot 6 of the FX effect's parameters) | while tempo Sync is on the unit derives it from the BPM and the note value, and a write takes the delay time off the note (`fxRowOwners`'s `computed`) | the **FX channel** — its scoped read takes the EFFECT TYPE and the whole parameter array back |
| a jack's +48V / A.Gain / Clip Safe / HI-Z | no channel reads the jack, so the write leaves it out ([the input stage](#the-input-stage-on-the-jack-and-the-source)) | the **MIC/LINE node** — its scoped read re-reads both jacks, even for A.Gain, which a read jack follows directly |
| a channel's HPF frequency | while the plan holds a stop outside 40 … 120 Hz: the unit's knob sets 20 … 600 Hz, but a stop outside 40 … 120 Hz cannot be written over the control link, so the emit sends nothing there (`hpfFreqSent`) | the **channel** — its scoped read re-reads `hpfFreq` |
| STREAMING source select | while the plan holds no STREAMING wire: its list on the unit has no None, so the emit sends nothing there rather than NONE (`leavesUnsourced`) | **`bus.stream`** — its scoped read takes the source back with the node's DELAY |
| both halves of an output's source select — MAIN / LINE, a USB output, MONITOR, STREAMING — and both tracks of a microSD Rec track pair | while the plan's wires into it carry lanes: no write sends such a receiver anything, and the unit keeps the halves it holds ([An output's halves held apart](#an-outputs-halves-held-apart)) | **the receiver** — its scoped read takes both halves, or both tracks, back |

The third is not a read-only ADDRESS at all, which is why the heading above says cases. Slot 6 is written like
any other parameter while the operator owns the delay time; it moves to this list only while tempo Sync is on,
and back out when Sync goes off. So it takes the PLAN as well as the model — whether slot 6 is present here is a
function of the effect type and of the Sync switch — and its pair is a SUPPRESSION rather than an unwritable
address. The other two are addresses the app could never write; this one is written whenever the unit is not the
one deriving it, which is what makes the emitted set and this one exact complements.

The fourth has the third's shape: STREAMING's source is written whenever the plan holds a STREAMING wire and joins
this list only while it holds none, so it too takes the plan as well as the model. The unit announces a source
picked on its own panel there, as it announces a write (see "A plan that names no STREAMING source").

An output's halves have it too: they are written while the plan's wires into the output are ordinary and join
this list only while those wires carry lanes. The unit announces a source picked on its own panel there, which puts
one source on both halves, and the read that follows takes the output back as an ordinary wire.

The HPF frequency has that shape as well: it is written while the plan holds one of the twenty stops from 40 to
118 Hz and joins this list only while it holds a stop outside them. The plan keeps that stop as the unit's knob
set it; a write names the channels it left out on its status line (`hpfFreqLeftOut`), and during Live sync the
Inspector offers only the stops the session can send.

All of them are enumerated by `planToFollowOnlyAddrs` in `translate.ts`, beside the emit decision they mirror, so the
registration and the write suppression cannot drift apart; `live.ts` consumes that list the same way it consumes
`planToCommands`, **including its write scope**. That scope is not symmetry for its own sake: under *Scene only* a
whole-device read puts the plan's scene-external values back after reading (`applyDeviceStateScoped` →
`core/scene-scope.ts`, which names `sdRecTrackCount`), so a follow that pulled Track Count in would be the one path where
that preference does not hold — the notify-driven read and the full read would disagree about one value under one
setting. Track Count is `sceneExternal` and drops out under *Scene only*, as MONITOR's source and the record tracks do;
STREAMING's source, the other outputs' and the send taps are scene state and stay. **The index entry and the readback gate are one decision, not two.** Naming an owner node is
correct only while `readback` reads that address on a scoped read of that node — Track Count is gated on
`want("out.sdrec")` for exactly this reason, and the full-read behaviour is identical either way because `want` is
`only === undefined || only.has(id)`. Were that gate `only === undefined`, every front-panel Track
Count turn would take a scoped read that never touches it: the follow runs, the read succeeds, and the value does
not change. The opposite mistake — leaving the owner node off — works, at a whole-device read per turn. Sample
rate keeps `only === undefined` because `plan.sampleRate` is a plan-level scalar no node owns, which is a
difference in kind rather than a convention to copy.

**What covers the addresses that stay silent is a read in front of the write, not a registration.** A converge
re-reads its whole write scope and re-sends whatever differs, so it is the one thing that puts the plan's copy of
those three families onto the unit at addresses no edit named — and for them that copy can be arbitrarily old,
since nothing announced the hand that moved them. So a converging flush reads them first (`live.ts` `parkSilent` →
`readback.applySilentState`), into the plan it is about to clone, and what the converge sends is the unit's own.
Two things bound it. It leaves out what the heads this flush wrote have RESET (`ParamSpec.resets`): the head write
is what made the unit hold that value, and the converge is what puts the operator's back, so a read there would adopt
the reset and the restore would never go out. Per FAMILY and not per node — a channel carries a COMP/EQ type and an
insert effect at once and only one of them is ever the head's, so leaving the NODE out took a family the head never
touched with it, and the converge would then write the plan's copy of that engine array over whatever the panel had done to
it. A head that resets an ANNOUNCED bank names nothing at all: COMP/EQ, bus type and pan are device follow's, and the
park never reads them. And it answers with the PLAN's value wherever the unit is still holding what this session last sent
(`live.holdsSent`), which keeps it off an edit sitting in the plan waiting for the next flush — the merge protects
an edit made DURING a read, and that one was made before it. That answer is the plan's own emit, and an emit is LAID
OUT by the plan's copy of the layout heads — an FX channel's EFFECT TYPE, a node's insert-FX selector. So each head is
read from the unit ahead of the raws behind it and the emit is taken from a plan wearing the unit's: where the two
disagree, one address means one parameter on the unit and another in the plan, and answering there hands the read a
value of the wrong parameter. A read that fails ends the session rather than letting
the converge write over values it could not confirm ([Aborting on failure](#aborting-on-failure)). An ordinary
flush takes no park at all, so a drag pays nothing for it.

**A flush takes a SECOND park, in front of its own head writes, where one of the heads it is MOVING resets a
silent family.** The one above is behind them and exists for the converge; this one is for the write itself — a
head that resets a silent family refills it with the incoming type's factory values, so what the unit is holding
is the outgoing effect and nothing announces it. The flush reads exactly the families its heads reset
(`ParamSpec.resets` again, `only` this time), then derives its commands from the plan again, so what goes out
carries what the read merged. Taken at the boundary rather than at the control that moved the head, one read
covers every writer: both EFFECT TYPE selectors, an undo of either, the insert-FX selector, a MIDI mapping, a
plan load. The plan's own heads are left standing there (`keepHeads`) — the operator has already chosen the
incoming type, and the values are filed under the keys the head the UNIT is on owns.

**A flush takes a THIRD park, in front of a D.Gain this session has not sent.** A source's D.Gain is written only
while a channel reads that source, and the unit announces nothing when its panel moves one, so the plan's copy of a
source no channel read can be stale. A flush whose commands carry a D.Gain address the snapshot holds no entry for —
a channel routed onto a source after the session started, or back onto one the snapshot dropped — reads that
source's D.Gain first (`only`, the source's `dGain` family) and derives its commands again, so what goes out is
what the unit holds ([the input stage](#the-input-stage-on-the-jack-and-the-source)). A jack needs no such read: its
panel moves are announced, and a jack no channel reads is registered for follow.

**How many parks a flush takes is 0 to 3**, the three conditions being independent: the converge's runs where
the flush converges at all (`sideEffect`), the head-write one where a head it is moving declares `ParamSpec.resets`,
and the re-entry one where its commands carry a D.Gain the snapshot does not hold. An
ordinary edit takes neither. A converging head that resets no silent family takes the converge's alone — a
COMP/EQ type, a bus type, a Signal Type and a PAN/BAL are the converging heads whose banks device follow already
hears — and the head write is then already on the unit by the time that park runs, which is what decides what a
failure there costs ([Aborting on failure](#aborting-on-failure)). An FX EFFECT TYPE or an insert-FX selector
takes both. Whichever it takes, they and the converge are one reading phase for device follow, which holds its
reconcile off across all of it (`live.isWriting`, which answers for the whole flush): two readers on one link is what the race harness catches
as invariant 4 (channel-tuning.md, "FX EFFECT").

**The converge loop is deliberately left out of all of this** and keeps its blind 300 ms. What it re-reads is not
the address it wrote but what that write made the unit reset. What a `sideEffect: "converge"` head makes the unit
reset behaves as a `refetch` head's recompute does on a URX44V: it is readable once the head's own notify has
arrived, at most about 180 ms after the write, and no read taken after that notify answers a reset value's old one. That bound is
for one head switched on its own, not for a flush that moves several. And the loop's
round also sends `roundCommands`, whole groups, so a wait that ended at the read diff's own notifies would return
while the rest of a group was still inside its window.

**What the wait costs: the settle ends at the device's own notify, well inside the bound**, so the wait is not a
flat cost on every flush. Two things follow. Lowering `SETTLE_TIMEOUT_MS` cannot make a
drag faster, because what ends the wait is the announcement and not the bound — the constant governs class (b)
alone. And the added latency IS the device's announcement window, so the only ways to remove it are not to read at
all (which leaves the plan's band gains stale for the whole drag, and the EQ plot then draws a curve the unit is not
producing) or to read inside the window, which is the defect this exists to prevent.

#### The internal re-bases: the snapshot and the history baseline

```mermaid
sequenceDiagram
  autonumber
  participant L as LiveSync<br/>control/live.ts
  participant D as Device
  participant H as readback hooks<br/>main.ts
  participant P as plan
  participant HI as PlanHistory

  L->>D: vdSet a param the unit answers by moving others
  alt converge: the unit reset values the plan authors
    L->>L: freeze a clone of the plan
    Note over L,D: 300 ms blind between rounds<br/>a round re-sends whole groups, not only what the read named
    L->>D: re-read the write scope, re-send what diverged, repeat until settled
    L->>L: capture from that frozen clone
    Note over L: an edit that arrived during the converge is still a diff<br/>baking it in here would drop it in silence
  else refetch: the unit authored values the plan only mirrors
    L->>H: refetchNodes for the owner nodes, with what this flush just wrote
    H->>H: clone the plan, with the write witness the flush opened as it took its values
    D-->>H: the notify for each write inside this read's scope, or 300 ms
    H->>D: read those nodes into that clone, answering an announced address from the announcement
    D-->>H: values
    H->>P: merge
    H->>HI: absorb exactly the device-authored keys
    H-->>L: the clone the read ran against
    L->>L: capture from it
  end
  Note over L: the next schedule asks the diff whether the same is about to happen again<br/>while it would, the 120 ms window re-arms rather than firing, for 500 ms at most
```

The split between the two is who owns what moved: **converge** pushes the plan's own values back at a unit that
reset them, **refetch** reads the unit's back because pushing would fight it (the EQ 1-knob's four bands). A
failed write inside a converge round is routed into the same teardown a direct write failure takes — otherwise
the next `capture` would record the plan as device truth and leave those parameters diverged with no diff left
to retry them.

The refetch carries one extra thing across: **what the flush that triggered it just wrote** — the addresses, the
notify position each was sent from, and which of them this read is going to ask the unit about. The values sent are
deliberately not in it; they are not an input to any answer the settle gives. Both halves of what the handle buys —
the wait and answering an announced address from the announcement — happen **inside** the read, after
`readIntoPlan` has cloned the plan and opened the write witness. Taken outside, the wait would be a window in which
an operator edit lands in neither, and the merge would revert it. The witness itself opens earlier still: the flush
opens it before its first write whenever the values it takes then hold a refetch head, among the numbers or the
names (`watchEdits`), and hands it to the read, because the read covers the whole node and an edit made to any of it
while the flush's writes are on the wire is carried by none of them. A head that turns up only after sending began —
in a re-take after a device-side change, or in the list the name loop takes for itself — while no watch is open goes
out with the next flush instead, which watches from its own start. A converge sharing the flush leaves such a
head alone — one held for the next flush, one sent at a value the plan has since moved past, and one at an address
that first appeared while the flush ran — and the snapshot goes on holding what it held there (nothing, for a new
address), names included, so the next flush still finds it to send: sent from the
converge, it would have the unit recompute what it drives with no read behind it, and the converge would then write
the plan's older copies of those values back. A head the operator did not move stays the converge's to restore. A
flush with no refetch head opens none. That does widen the window undo is refused in,
since the wait sits inside the same in-flight set as the read it belongs to; kept that way deliberately, because
committing an entry against an open clone and witness would freeze this read's own writes into it, and the refusal
is a deferral bounded by the settle's own window.

Nothing is withdrawn from that handle before it travels, and nothing needs to be: the answer is the unit's own
announcement and **the last one wins**, so an address the operator moved on the board after our write announces
THEIR value. A `capture()` landing inside the flush needs no answer either — it re-authors the
snapshot from a device read, and a device read cannot contradict a later word from the same device. What the
whole mechanism exists for is real: answer a written address
from OUR value and the merge reverts the operator's move on the hardware, the `capture` after it records our value
as device truth, plan and snapshot agree, no later flush finds a diff, and only the idle reconcile heals it.

Every re-base takes its values from **the private clone a read ran against**, never from the live plan, and the
snapshot's *shape* from the live plan: an address the operator moved during the read then holds their value in
the plan and the device's in the clone, so it stays a diff and the next flush sends it. An address the plan only
just grew is absent from the clone and is left out of the snapshot entirely, for the same reason. A scoped read — a
reconcile of some nodes, or a refetch's read of the nodes its heads drive — re-bases only the addresses of the nodes
it covered, names included; everywhere else the snapshot keeps what it held, holding nothing included, because the
read says nothing there and a value the plan holds that the unit was never sent is still owed to it. The refetch's
read carries each node's body and not the node's own name, so the same holds for every node's name there, the nodes
it read included; a reconcile reads the names of the nodes it covers and takes them.

| Event | Live snapshot | History baseline |
| --- | --- | --- |
| Session start | `begin` from the starting read's clone | `reset` |
| App edit, `markChanged` | per address, as its own write returns | entry opened, closed at the gesture boundary |
| Device notify, direct | that one entry, `noteDirect` | `absorb` of the keys that notify wrote, diffed around the apply; an entry the operator has open stands, and an entry already recorded takes a nested `nodeParams` / `connParams` leaf only where its `before` AND its `after` both hold what the read measured from — both sides then take the read's value, and a whole field is never folded |
| Reconcile readback, scoped or full | `resync` from the read's clone — a scoped read takes the nodes it covered and keeps the rest — then the direct journal's entries stamped after the read was issued | `reset`, in the reflect, when the read authored at least one key besides the sample rate (`followAuthored`); a read that moved the sample rate alone is taken into the baseline at its hook, and takes the rate out of the undo entry whose move the unit took back, or the redo entry whose move the unit made (`followAuthor`, `PlanHistory.takeBackRate`) |
| Side-effect refetch | `capture` from the read's clone for the nodes it read, their names excepted since the read carries none, then the same journal replay | `absorb` of the device-authored keys only |
| Converge round | `capture` from the frozen clone, keeping what the snapshot held for a refetch head the flush did not send and for a switch the unit turned on at its own panel, then the journal replay for the notifies stamped after the freeze — less an address a converge write the unit accepted has replaced since | untouched |

#### The display update

```mermaid
sequenceDiagram
  autonumber
  participant S as follow direct, reconcile, refetch
  participant R as requestReflect<br/>main.ts
  participant G as graph
  participant C as console
  participant I as inspector and tuning screen
  participant M as meter stream

  S->>R: requestReflect
  Note over R: coalesced onto one timer, at most one per 50 ms<br/>a knob sweep delivers ~10 notifies per second in ~30 per second IPC batches
  alt a readback landed in the window
    R->>G: refresh, re-adopting the plan-backed view state and keeping the viewport
    R->>C: syncRateUi re-applies the rate constraints, rebuilding the strips
    R->>I: the same call refreshes the inspector, and the tuning screen refreshes
  else direct notifies only
    R->>G: repaint just the touched nodes
    R->>C: refresh just the touched strips
    R->>I: inspector and tuning screen only when the change names a node they read
  end
  Note over G: while the graph is the hidden view its work is deferred<br/>and done once on the way back
  Note over I: the inspector defers the same way while the console view hides it
  M->>C: meter readings, about 10 per second per address
  C->>C: paint loop capped at 30 fps, stopped while every meter rests<br/>bars driven by compositor transforms, numeric readout on every 5th frame
  Note over M,C: a meter reading never enters the plan<br/>nothing about it is written back, undone or sent
```

The reflect is coalesced across *producers*, so it cannot know what the device authored — which is why the
history is settled at each producer's own site (see the table above) and not here. Its full branch calls
`PlanHistory.reset` when the reconciles behind it authored at least one key (`followAuthored`), because such a
readback re-authored the plan's values and no earlier entry describes a state it can return to; a reconcile that
agreed with the plan at every key leaves both stacks as they were, and one that moved the sample rate alone takes it
into the baseline at its hook (`followAuthor`) and leaves them as well. Where the unit took the rate back to the value
the newest entry carrying the rate moved it from — a rate written under Follow USB on, which the unit returns to the
rate it ran before — the rate leaves that entry, and an entry left with nothing leaves the stack (`PlanHistory.takeBackRate`),
so the rest of it undoes and redoes during the session without the refusal a rate entry meets there. The redo side
is read the same way: where the unit moved the rate to the value the newest redo entry carrying it would move it to,
the rate leaves that entry too.

#### What is discarded, and where

| What | Discarded at | Why |
| --- | --- | --- |
| A drag's intermediate values | the plan itself — the next step overwrites the key inside the window | only the final value of an address ever becomes a command |
| An address whose value equals the snapshot | the flush's diff | the device already holds it |
| A notify whose value equals the snapshot, a value an acked write is still waiting to hear announced, or the value a write still on the wire carries | `isEcho`, before the settle window | our own write coming back is not a change, whether it arrives after its ack or ahead of it, and whether the send loop or a converge round sent it — a converge sends from a copy frozen after the loop's writes, so it can carry a value the loop never sent; the match retires the writes queued before it, so the unit moving back to one of their values is still a change |
| A notify for Follow USB | `intercept`, ahead of node resolution | host-owned and outside the plan; it would otherwise force a full re-read |
| A device read whose plan was replaced | `readIntoPlan`'s identity guard, after the read resolves | its values belong to a document nothing shows |
| An undo taken while a device read or a file flow holds the plan | `PlanHistory.blocked`, before the open entry is closed | it is deferred, not consumed, so the retry is exact |
| An edit made while a Fetch's or Live-sync start's read carries a model switch | on the board, before it writes anything (`planTakesEdits`); everywhere else `markChanged`, which puts the plan back to the state the read began from; both say so (`busySwitchRead`) | the plan on screen is the one the switch discards ([Aborting on failure](#aborting-on-failure)) |
| A gesture still in progress on the plan a switch replaces | the surface holding it, as the plan is replaced — the board (`Graph.setModel` handed another plan), the inspector (rebuilt past its gate, its actions answering only for the plan the panel was built for), a tuning screen (`refresh`) and the CONSOLE (`render`, which hands keyboard focus on only across a rebuild of the same plan) | the plan the gesture began on is gone, so a pointer or a key still held writes nothing into the one that replaced it |
| A `sampleRate` patch while the rate is locked (any device action but a live session that takes the rate — the whole device in scope, Follow USB off) | refused whole, with the wording naming what holds the rate (`rateHold`: a device action, the Scene only scope, Follow USB) and chosen by whether the entry touched anything else | a partial undo would leave a state no gesture produced |
| An undo / redo whose result would put an HPF frequency outside 40 … 120 Hz while Live sync is up | `patchBlocked` on the peeked entry, over the state the patch would create (`hpfFreqLeftOut`, for a channel whose frequency the entry moves) | the session sends what the plan holds and the control link refuses a write there, so the plan and the unit would part; offline the plan keeps such a stop |
| An undo / redo whose result would leave an output's L and R held apart differently from now while Live sync is up | `patchBlocked` on the peeked entry, over the state the patch would create (`splitReceiversMoved`, inside the session's write scope) | the session writes no output whose wires carry lanes, so the plan and the unit would part; offline the plan keeps such lanes |
| A deletion on the board that would leave an output's L and R held apart differently from now while a session holds the device link, its start included | the board's `rewireRefusal`, asked of the plan the deletion would leave (`splitReceiversMoved`) | the same: the session would write nothing for the halves the deletion moved; a source drawn onto the output, or the SIM view's None, leaves it one source or none and is taken |
| An undo / redo whose result would leave +48V and HI-Z both on for a jack | `patchBlocked` on the peeked entry, over the state the patch would create | the app never turns one of the two on while the other is on, and an undo turns one on as much as the gesture it reverses did |
| An undo / redo whose result would leave an input that takes one source with two, or STREAMING with none | `patchBlocked` on the peeked entry (`wireShapeBroken`), over the state the patch would create | the board never draws either — a drop onto an occupied input replaces its wire — and replaying an entry after a device read moved that input's source under it would |
| An ON of +48V / HI-Z made while a device read was in flight, on a jack where that read finds the other one on | `readIntoPlan`, after the merge (`readRefusedSwitches`): the switch and the keys the witness saw the same edit write go back to the read's values, and the edit leaves the undo stack (`PlanHistory.retract`). In a live session, an ON its flush already sent is on the unit and is not refused (`SwitchSession.holdsOn`), and an ON the flush held back that the merge replaced with the read's value is reported and retracted the same way (`unsentRefusedSwitches`) | the surface asked the rule of a plan that had not heard what the unit holds; the unit's own switch is what the read found, and it stays |
| A +48V / HI-Z ON the unit would receive while holding the other one on, and the +40 dB A.Gain a held HI-Z ON lowered | the live flush's send loop (`onExcludedBy` against the snapshot, what the unit announced since, which a follow read has not yet brought into the plan, and a read of the other switch taken just before the ON goes; `carrierOf` for the A.Gain) and each converge round (against the round's own read) | left in the plan, not dropped: a read that finds the other one on takes it back, and a later announcement or capture asks the flush again |
| A live converge's write to a +48V / HI-Z the unit announced it turned on at its panel, and to the other switch on that jack | the live flush, before its converge (`exclude`, joined by an announcement that arrives while it runs, which each later read and round send of the converge asks again); the capture behind it keeps what the snapshot and the announcements held there | the switch is the unit's until the follow read the announcement scheduled brings it in, and the plan's older OFF would write it off |
| A MIDI message arriving under those same latches, or during a self-test / `--prepare-modified` run | the engine's gate, before any receive bookkeeping | a refusal must consume no pickup, timestamp or 14-bit pair state |
| A device-authored key the app has moved since | `absorb`'s per-key context check | the plan holds the app's newer value, so the device is echoing the app's own write back on it |
| A read's value for a key the app wrote while that read was in flight | `readIntoPlan`'s authorship filter, before the patch is applied | the operator authored it after the read sampled the address; comparing values instead would take an edit that returned to where it started for one that never happened |
| A meter reading | never enters the plan at all | display only, and the stream stops with the session |

#### When propagation may be left to the follow layer

The wholesale repaint on the timers above is a repair for **device-originated** changes only, and an author
deciding whether to write propagation code has to ask where the change comes from rather than how long it
takes. Three bounds, not one:

| Origin of the change | What repairs it | Bound |
| --- | --- | --- |
| A device notify for a param that is **not** `follow: "direct"` | the scoped reconcile → `followFull` → `syncRateUi` → `applyRateConstraints` → a full repaint of every view | `RECONCILE_DEBOUNCE_MS` after the burst settles |
| A device notify for a param that **is** `follow: "direct"` | the idle net — a direct-only window reconciles nothing at the settle, it only re-bases the snapshot | `IDLE_FULL_MS` after the device goes quiet |
| An app write the unit was obliged to announce and did not | the same idle net, armed from the write side by `writeSettle`'s announcement watch | `SETTLE_TIMEOUT_MS`, then the idle net |
| An app edit, a MIDI apply, an undo, a file load, or anything at all while Live sync is **off** | nothing | never |

The last row is the one that decides most cases. The unit's answer to our own write is an echo, and `onNotify`
returns on it **before** arming either timer, so an app-originated change schedules no repair of its own: every
view it touches has to be repainted at the site that made it. That is why the direct branch's per-view repaints
in `reflectFollow` are load-bearing rather than a latency optimisation — external MIDI reaches all of them and
arms nothing.

Two things this rule is **not**. It is not a licence to leave a continuous control lagging: a swept fader or
pan repaired only by the idle net is a defect whatever the origin, which is what `follow: "direct"` exists for.
And redundancy against the app's own coalesced reflect (`requestReflect` → `reflectFollow`, `REFLECT_MIN_MS`)
is a separate and far tighter argument than redundancy against either timer — that is what makes a second
repaint beside a MIDI apply unnecessary, since `graph.repaintDirtyNodes` ends in `redrawWires`.

### One device address, more than one owner

An insert effect's parameters live in **one engine array per effect family**, addressed `engine:0:slot` with no
channel axis (`control/insert-fx-effect.ts`). Two nodes holding the same family therefore write the same
addresses with their own values.

The user guide's Effect list gives each effect a "Number of simultaneous uses", and the compander's is "MONO
IN channels: 1 slot; output channels: 1 slot", with the Supported-channels row adding that it "cannot be
inserted into two mono channels". The 1-of slot rule in `control/params.ts` (`InsertFxSlot`) is that documented
constraint, not an app policy, and the inspector and the console are defined over it (`insertFxMenu`). **The
unit's control link does not enforce it**: with one MONO IN channel holding the compander, a second channel
selecting it is accepted, both channels switch the effect on, and both point at the one engine array. The plan
loader warns about a file that carries the collision and opens it on the operator's word (`planProblems` in
`core/plan-validate.ts`), and a Write of such a plan puts the unit into that state. A **device readback** and a
`.urxf` import deliberately do not validate, so reading a unit in that state produces the two-owner plan — and a
refusal at the loader would make Fetch → Save → reopen impossible for the app's own document.

A **STEREO-linked MONO IN pair** is one holder, not two, and the census counts it as one: on the unit,
a linked pair's two members mirror the selector both ways and point at a single engine instance, and the link
transition clears the effect on both. The census reads `stereoLink`, not PAN/BAL: the mirror holds in
both modes. Counting it as a collision would lock the pair's own menu against a selection the app itself
authored (see the pair rules above).

The **input stage** has one owner per address by construction: a jack's and a source's values are held on the
input node, so several channels reading one jack or source send one command for each of its addresses, and no
collision arises there ([the input stage](#the-input-stage-on-the-jack-and-the-source)).

The collapse below is an invariant on the app's own emission rather than a repair of what a read reports:
`Plan` is free to hold two owners for one address — nothing in its type prevents it, and a hand-edited file, a
read of a unit holding two or a future family that shares an engine would — and **a command list with two values
for one address is never correct to send**, whatever put them there.

The emitted set therefore collapses a repeated address to its **last** command, kept at its own position
(`collapseSharedAddrs` in `control/translate.ts`):

- **Last wins** is what an ordered send already leaves on the unit, so the device's final state is unchanged
  by the collapse.
- **At its own position**, never hoisted to the first occurrence's: a type selector repopulates the engine
  array it binds with that type's defaults, so a hoisted survivor would be written *before* the later owner's
  selector and erased by it — the unit would end up holding neither owner's value.
- **Before the scope filter**, so the scene subset stays `all.filter(pred)`.

Because one owner's values are dropped, the collapse is a salvage, and a silent salvage is what the abort rule
forbids. It is reported on three surfaces: the **live status line** (once per distinct owner set, not once per
flush — the identity is the owner set, so a drag does not re-report), the **Write confirm** (prefixed to the
question, and appended to "nothing to write" when the losing owner's change was the only pending one), and the
**Compare report** (a "Shared device settings" section naming kept and dropped nodes). A Fetch or a `.urxf`
import authors no commands and so says nothing.

The live line's latch re-arms in **`capture()`** — every device-truth re-base — and not only in a flush that
finds no collision. A device-follow reconcile reads the shared address once and assigns it to both owners,
erasing the divergence, then re-bases through `resync()` *without running a flush* (follow funnels through
`planValuesChanged`, which unlike `markChanged` schedules none). Without the `capture()` clear, the operator's
obvious next move — the value snapped back, so redo it — is a second loss reported nowhere. It is deliberately
not re-armed by elapsed time: the emitted list carries a standing collision whatever is being edited, so a
timed re-arm would repeat the sentence during unrelated work.

The honest limit: the dropped owner's values are on **no address of their own**, so nothing can write them.
Only changing one of the nodes' effect, or re-reading the unit (which makes both nodes report the same value),
resolves it.

### Connection generations

Only one connection is installed at a time (`VdState`), but the lifecycle of two actions can overlap: replacing the
plan (loading a file, switching model) tears the live session down with a *fire-and-forget* `vdDisconnect`, and a
later action (e.g. write) opens its own connection before that teardown has run. To stop a delayed teardown from
closing the wrong connection, every connection carries a generation (`epoch`): `install` increments and returns it
on connect, and `disconnect(epoch)` only closes when the current generation matches — a stale teardown of an earlier
session is a structural no-op. Each frontend owner disconnects with the epoch it connected with (`withDevice` and
self-test from their local `device`; the held-open live session from the `liveEpoch` it captured at connect). This
makes the ordering of an un-awaited disconnect against a later connect harmless instead of relying on call-order
discipline.

### Cancelling a long operation

Fetch, write, self-test, and compare each round-trip the whole device serially over one connection, so a stalled
link can take minutes. Each therefore holds an `AbortController` and toggles its menu item to a "Cancel" label while
running (a second click calls `abort()`). The signal is checked between round-trips in the readback
(`applyDeviceState`) and the diff/send (`diffPlan` / `sendConverging`); the in-flight round-trip is allowed to
finish (leaving the device consistent) before bailing. A cancel surfaces through `withDevice` as `status.canceled`.

### Compare with device (experimental)

A read-only check that reads every parameter the plan implies, records the device's value beside the plan's, and
**writes nothing** — the automated counterpart to eyeballing an imported settings file. Import a `.urxf`, connect the
unit it came from, and compare: a faithful import shows no differences. `comparePlan` reads each planned command's
device value and keeps every one (matched or not); `compareNames` does the same for CH SETTING names against the
device's actual name. Unlike a write it does not stop on the first read failure: the audit wants every parameter it
can still read, with the unreadable ones listed as gaps that leave the comparison incomplete.

**Its scope is what the plan would write**, since it walks `planToCommands` (plus the names) — with the input
stage of every jack and source the plan holds, read by a channel or not (`everyInputHolder`), where a write
carries only the ones some channel reads ([the input stage](#the-input-stage-on-the-jack-and-the-source)). Two kinds of
parameter fall outside it: the ones the app reads and never emits — the microSD Rec Track Count and the CH →
FX send tap — and the device-wide settings that are not in the plan at all (`planExternal`: Follow USB and the
fourteen SETUP > GENERAL addresses, which the unit's own settings screen reads and, all but the knob bank,
writes). Neither kind can ever be
reported as a difference, and neither is in the compared count. That is a different silence from the read failures
above, which are listed as gaps: here nothing was read, and nothing says so.

The report (`formatCompareReport`, shown in the shared `#load-report` modal) is **always shown, even on a full
match**, and carries a compared count, the differences, and a **full per-parameter log** — because a comparison that
returns "matches" instantly is otherwise indistinguishable from one that read nothing. The status line states the
count and the elapsed read time (`status.compareMatch` / `compareDiff` / `comparePartial`), so ~500 serial
round-trips reading in a fraction of a second, or a suspiciously instant verdict, is visible rather than trusted.
Behind experimental mode and, like fetch and write, disabled while Live sync holds the connection.

### Reporting a drop or partial failure

A link that drops *during* a command surfaces on the next operation as a broker error, but a held-open connection
sitting **idle** (live sync with no edits) would go unnoticed. Unplugging *only the URX* is also invisible to a
socket check: the broker socket stays up and keeps ACKing writes (a success reply with no unit attached), so neither
a socket drop nor a write error reveals it. The shared transport closes both gaps: its reader watches the link for
(a) a socket that closes or fails and (b) the `/vd/synchronize` frame Device Center spontaneously sends at the moment
of disconnect (`sync_status` flipping away from `online`), and either ends the connection, failing the command in
flight and every one waiting. It records which of the three it was (`Connection::lost_link`), and `vd.rs` words them
apart: `device-lost` for the unit going away, `broker-closed` for a link the broker closed, `broker-io` for a socket
error. Discovery and the opening are worded the same way: their failures carry how the link was lost
(`LinkFailure::lost_link`). The worker checks the connection's end between commands too, so an idle session is noticed: it pushes a single
`LinkEvent` to the frontend (`vdWatchLink`), and the frontend tears the live session down. The end is permanent for
that connection: the `/vd/synchronize` push arrives exactly once, and the broker would otherwise keep ACKing writes
with no unit attached and answering reads from its cache. Every later command fails with the same code until a
reconnect, and the worker stays up to answer them, so an action with a dialog open between its connect and its first
command reports what happened to the link rather than
`control-worker-gone`.

### Reset chains, and what a converge round sends

Some device parameters reset others when written. Emit order handles that for a whole send — `planToCommands` puts a
type selector before the array it types, and the EQ 1-knob before the values it discards — but a **converge round
re-sends only what still differs**, and that is where order alone stops being enough.

The case in point is the EQ 1-knob, on a URX44V. Writing ON discards the type back to Intensity; writing the
type discards the level to that type's neutral point (Intensity 50, the presets 0). Three links. When a
COMP/EQ bank switch resets all three at once, a loop that re-sends only what differs walks the chain one link per
round: round 2 re-sends ON and un-sets the type, round 3 re-sends the type and un-sets the level, and the level
lands only in a round of its own — each link spends a round of the budget, and a budget spent before the last link
reports the level as a residual the device had in fact accepted every time it was written.

`VdCommand.group` names the chain, and `roundCommands` (client.ts) expands a round to **every member of a group any
differing command belongs to**, in emit order. One round then lands all three. The plan is re-translated only when a
group is actually involved, so a write with no 1-knob difference pays nothing.

The same group carries the 1-knob's base curve between the type and the level, while the 1-knob is on at Intensity,
and its tail is a dependency of another kind: the base gains discard nothing, but the unit computes the bands from
them only at a level that changes, so a level written at the value it already holds leaves the bands computed from
the old base. A member's `resend` handles that. The base gains name ON and the type, either of which makes the unit
replace the base, so a send in which either went out ahead of them sends them too; the level names the base gains
and carries a `lead`, a neighbouring level written to the same address just before its own, so that the level
changes. `sendConverging` writes the lead, and Live sync's flush (`live.ts`) sends a member whose `resend` is due
whatever its snapshot holds, with the lead first. The plan keeps the base under a node key of its own,
`eqOneKnobBase`, beside `eqOneKnob`: it is the unit's to write, as the bands the knob computes are, and a refetch that
brought it into the key an edit of the knob writes would put a write of the app's and one of the unit's on one key
inside a single gesture (the race harness's invariant 13, [live-race-harness.md](live-race-harness.md)).

The other `sideEffect` heads (`COMP_EQ_TYPE`, `INSERT_FX` and the two output selectors, `FX_EFFECT_TYPE`,
`SIGNAL_TYPE`, `PAN_BAL`, `BUS_TYPE`) carry no group. What settles them is the loop's budget, which is not fixed: **a round
that sent a `sideEffect` head is followed by another round**, past `maxRounds` and up to twice it. A head's rewrite
lands after the writes that follow it in the same round — on a URX44V a Signal Type change applied 85-125 ms after
its write, and inside a self-test restore values written more than a second after the unlink were still replaced —
so what it moved is put back only by a round of its own, and one head can move another: unlinking a pair drops the
secondary's COMP/EQ type, and re-sending that type rebuilds its SSMCS bank. A round that sends no head and still leaves a residual ends the loop at `maxRounds`, and
a head that never settles stops at the cap. `translate.test.ts` pins which heads carry a group, so a new
`sideEffect` param fails the test until someone records which side it is on. `SIGNAL_TYPE` and `PAN_BAL` reset
addresses owned by *other* nodes, which a group cannot express — their ordering is pinned separately.

A MIX bus's `BUS_TYPE` and `PAN_LINK` are ordered per MIX and ahead of every channel pan and send: BUS Type first,
since writing it turns the MIX's Pan Link off, then Pan Link. While it is on, the unit sets every send pan into that
MIX to its source's PAN / BAL, keeps it there as the source moves, and moves the source when a send pan is written —
none of it announced. **No send pan into a linked MIX is emitted
at all**, the self-test restore's device-driven values included: the unit derives them from the source pans, and
one written there would move its source instead, so a converge that sent the plan's copy back swung the channel
between the two values round after round. The plan keeps those send pans where the unit holds them, so what the
connection panel, the CONSOLE's SEND PAN knob and a MIDI control show is the unit's value. Each of them turns
it as the unit's SEND TO screen does: the value lands on the source's own PAN / BAL (`routing.ts`
`panLinkedSendPan`), which is what the write then sends, and the send pans follow it. When Pan Link turns
on or off — in the panel, on the unit through device follow, or found by a device read — every send pan into that MIX
is set to its source's pan (`routing.ts` `sendPansToSources`); turned off, the unit leaves them there, so what the next
write sends is what the unit already holds. While it is on, an edit that moves a source's position — the inspector,
the CONSOLE, MIDI, the mirror of a STEREO-linked pair, a PAN / BAL change device follow places — sets that source's
send pans into every linked MIX to it (`alignLinkedSendPans`). The edit funnels name the keys these write, since a value
that lands on the one already there is one the plan's diff cannot name. A device read takes the sends it reads from the
unit and sets only the ones it did not: switching BUS Type to FIXED on the unit's own screen turns Pan Link off without
announcing it, and the follow read that BUS Type's notify starts reads the MIX alone. The idle full reconcile that
follows reads every send anyway, so what the read's own setting covers is the window between the two: a write in it
would otherwise send the send pans the plan held before the link. A document loaded from a file, a `?plan=` link or a
drop — a scene-scoped one opened over a plan included — has each send pan into a linked MIX set to its source's value
before it opens, and the status line says how many (`plan-validate.ts` `linkedSendPanProblems`, a send the document
omits added with that pan): a document from elsewhere is under no such discipline, and the knob, the MIDI feedback and
the next save read what the plan holds. It counts an absent pan, send or main path as 0, the way the emit does, and it
does not run on a device read or a `.urxf` import, which bring the unit's own values. None of these send pans is written
while the link is on. Being ahead does not make the switch-off land first: it lands after the send pans written behind it in
the same round, so a write whose plan turns Pan Link off while holding send pans of its own moves each of their
sources to that send's value, and the round after reads the source back as a residual and puts it back: the source
holds the send's value when the round is read back, and a second
round settles it. Writing BUS Type also resets the MIX's send bank, and that reset lands after the sends written behind
it in the same round, so being ahead of them does not spare the round after: the converge a BUS Type write takes
reads the bank back and re-sends it there, which is where a Write that changes BUS Type settles.

A round's budget only works if the residual it measures is real, so **the seed read waits out the writes that
preceded it**. The caller that leaves the diff to be seeded — Live sync's converging flush — has just written the
device, and the unit answers a GET with the pre-write value until each write's own notify arrives
([above](#a-write-is-not-readable-when-it-is-acked)). A seed read taken inside that window reports differences that
are not there (a redundant selector write repopulates the engine array it binds with type defaults) and misses the
resets this loop exists to settle: an empty residual exits before the first re-read, and `live.ts` then records the
plan as device truth with no diff left to retry.

The flush therefore hands `sendConverging` the same `PendingWrites` handle the refetch gets, and the loop holds the
seed read until the unit has spoken for **every** address it wrote — the whole set, not one node's worth, because
the seed read asks about the whole write scope. The wait does not cost a flat +300 ms on every `sendConverging`:
it ends at the device's own notify, and the 300 ms bound is the fallback rather than the price. Callers that hand over `initialDiffs` — the Write button — never seed and are
untouched. The reads *between* rounds stay blind, for the two reasons in that section.

Seeding the loop from the flush's own send list instead would be wrong — those values freeze at send time,
so an address the operator moved on the unit during the flush's awaits would be written straight back off the board.

### Aborting on failure

On the device link a failed operation **aborts the operation**, rather than continuing on a premise the link just
failed to establish. `diffPlan` / `diffNames` report an unreadable parameter and leave it out of the diff, and the
write handler stops there with a report — writing a parameter whose current value was never confirmed, over a link
that just demonstrated it is unreliable, is the case with the least justification for proceeding. `sendCommands`
stops at the **first** failure and marks the rest `skipped`, because order binds meaning: a type selector precedes
the array it types (FX type, insert-FX engine), so continuing past a failed selector writes slot values the device
reads under the wrong type. `sendConverging` ends its loop on a failed round or an unreadable re-diff instead of
re-sending the whole plan over a broken link. Name writes are held back until the numeric phase has reached the
device intact. The SSMCS Sweet Spot preset goes out between the two, followed by a second converge
(`sendPresetsAndReconverge`): the unit rebuilds the strip a preset drives once the preset lands (123-155 ms after the
write on a URX44V), replacing the plan's strip values with the preset's, so the strip is converged again, reading
the unit only once that rebuild has landed. It cannot go ahead of the numeric phase: a Signal Type change in that
phase puts each member's own preset back when it lands. A refused preset stops the write there, with the presets after it unsent and the nodes whose preset was accepted named in the report as not confirmed — their strip was rebuilt and nothing read it back — and the write is offered again as any stopped write is. A cancel once a preset has gone out — between two presets, or inside the converge behind them — stops the write there as well, and the report still names those nodes as not confirmed. A read that fails inside either converge comes after something was sent, so it is reported as a write the app could not confirm rather than as written or as nothing written, with the same offer. The self-test
restore puts the captured presets back the same way, stops at a refused one (exception 1 below), and counts in its residual a name or preset still differing afterwards
and a node an accepted preset left unconfirmed. A write that stops part-way leaves the device holding some of what was confirmed, so the handler
offers to **run it again** rather than print a breakdown nobody can act on — the retry re-diffs, so whatever landed
drops out by itself.

The read paths draw the line differently, by what the result is used for. **Fetch tolerates a partial read** into
the plan on screen: the count goes to the status line (`fetchPartial`), the nodes that failed carry `unreadNodes` provenance, a Markdown
report is offered (`formatReadbackReport` / `formatWriteReport`, after the connection is released), and nothing
arms a write on it. **Live sync does not**, because its snapshot would enshrine the plan's defaults as device truth
and the first sideEffect edit would converge them onto the hardware unconfirmed — so an incomplete read refuses to
start the session and merges none of what it read into the plan (`readIntoPlan`'s `accept`), leaving the undo
history as it was, and a reconcile that cannot read stops following instead of letting the next converge write a
stale value back over the operator's own edit on the device. **Every read that goes through `followRead` is held to the
same rule** — the two reconciles, the side-effect refetch, the silent-address park and the recorder's track count
after a rate change: one that comes back incomplete merges nothing, so the plan, its undo history and the
`unreadNodes` provenance stay as they stood before the read. **A silent-address park is the same rule with the write
still ahead of it**: a read that fails ends the session, and it is the flush's own generation check that stops the
write behind it, the read being for exactly what that write would replace (channel-tuning.md, "FX EFFECT"; which
parks a flush takes is under [Event timing while Live sync is up](#event-timing-while-live-sync-is-up)). **What the
failure costs is therefore the park's, not the flush's.** The head-write park has the head itself behind it, so a
failure there sends **no type at all** — and that is the guarantee for a head that resets a silent family, which is
the only kind that park runs for. The converge park has only the converge behind it, so a failure there sends no copy
of the values it could not confirm; where the flush took no head-write park, the head write has already reached the
unit by then and is not what is being stopped. A cancelled fetch leaves the plan it started from untouched — its
read runs against a private copy (`readIntoPlan`) — so a cancel means nothing happened rather than leaving an unlabelled mixture of old and device values. The
model is part of that: a switch to the unit's model that a fetch or a Live-sync start offered replaces the
plan only once a complete read into the new plan has landed, so a cancel, a failed read or an incomplete one
leaves the plan and its model as they were — a fetch included, whose partial read is kept only when no switch
rides on it; such a fetch's status line says the read was incomplete and nothing was switched
(`fetchSwitchIncomplete`) rather than giving a count. While that read runs, the plan on screen is the one the switch discards, so an edit to it from any
surface, an undo / redo and an incoming MIDI change are refused for the read's duration, the status line saying
so (`busySwitchRead`): the edit funnel (`markChanged`) puts the plan back to the state the read began from.
The board is asked first (`planTakesEdits`), because it writes a node's place as the pointer moves and reports
the move only when the drag ends: a node drag, a wire, a note, a shelf move and Arrange are refused before they
write anything, and a drag already moving when the read begins is ended there and reported as the edit it is. A
gesture still in progress when the switch applies ends at the switch, so a pointer still held writes nothing into
the switched plan: the board drops it, the inspector is rebuilt past what its gate holds — an open picker, a
composition — with its actions answering only for the plan the panel was built for, a tuning screen
rebuilds without waiting for a press held on it, which then writes nothing until it ends, and the CONSOLE
hands no keyboard focus on to the switched plan's strips, so a key still held reaches none of its controls.

An undo whose write fails is not a special case: the flush's failure ends the session as any edit's
would. The plan keeps the undone state and the entry stays **consumed** — re-pushing it would make the
stack a claim about hardware. The remedy is re-arming Live sync, whose starting read clears the history
anyway ([above](#undo--redo)).

The live session's two registrations — the device-side notify stream and the link watch — are awaited before the
session counts as started, and the worker replies only once every address is registered with the broker, so a
refused registration ends the attempt rather than starting a session that cannot do its job. A THIRD registration
can be refused in that window and is not awaited by anything: `live.begin()` runs first, so a structural edit can
flush while the notify stream is still being registered, and that flush asks the follow layer to re-register. Its
refusal stops follow and reports through `stopLiveOnError`, which tears nothing down while the session is not yet
up — so the session checks that follow is still following immediately before declaring itself started, and fails
the attempt when it is not. Without it the app reports "Live sync on" over a follow that discards every notify for
the rest of the session. The live half is checked the same way. A flush can fail in that window, and so can the
read a head write parks behind; inside the start's window `stopLiveOnError` records the first such failure and ends
the live half at once, so a flush waiting behind a failed read stops at its generation check and the head it was
in front of is never sent. The start then fails with the recorded cause instead of declaring a session whose edits
would go nowhere.

Everything **outside** the device link keeps a softer rule — salvage what can be salvaged, but never in silence. A
failed MIDI feedback send drops the engine's sent-cache so the next pass re-sends (a one-off heals; a port that
keeps refusing is given up after `FEEDBACK_FAIL_PASSES` passes — closed on both sides and reported on the status
line, because dropping the cache is what makes every following pass re-emit every mapping), boot port restore
reports to the status line instead of leaving the panel showing a
controller that was never opened, and a file write goes through a temp file and a rename so a failure cannot
destroy the copy already on disk.

**Four exceptions are permanent**, and each is a place where aborting would be the weaker behavior. They are
listed here so they are not proposed as gaps:

1. **The self-test aggregates instead of stopping.** It is the diagnostic, not a user action: its job is to
   report every parameter that failed a round trip in one pass, so a partial capture still runs the sweep and
   the restore rather than leaving the unit perturbed. **A refused Sweet Spot preset is the one refusal that
   stops the restore**, as it stops any write on the link: the strip that preset's predecessors rebuilt was
   not read back, so the restore writes nothing more — the addresses it would have written back from the
   pre-sweep read are only read, the names are not sent, and whatever still differs counts in
   `restoreResidual` beside the nodes the accepted presets left unconfirmed. A cancel once a preset has
   gone out ends the run as a cancel anywhere in the restore does, with those nodes still named. **Its restore reaches past what the plan implies, and
   its verdict says where it stops.** A plan emits an address only under the mode that owns it, and the sweep
   runs in every mode, so a pass writes addresses the captured plan has no command for — and whose absence the
   residual cannot see either, being a diff over those same commands. Three families do it: the 4-band PEQ,
   which the app never authors while EQ 1-knob is on because the unit drives it; the insert-FX ON switch,
   emitted only while an effect is selected; and the SSMCS GATE/COMP/EQ section toggles, which exist only in
   the other COMP/EQ order. The first is handled by the restore asking for it (`EmitOptions`), the other two
   by reading them off the unit before the sweep and writing them back after — and whatever still differs
   joins `restoreResidual`, so a unit that insists on its own value is reported rather than passed over. Both
   rest on how the unit behaves: a band written while 1-knob is on is accepted and still holds 1.5 s later, and what
   matters is the order — the 1-knob chain before the bands, which is the emit order.

   **What it still cannot restore is what the plan does not carry.** A run also perturbs the unit's 1-knob base
   curve — the gains it copies a channel's bands into when 1-knob goes on or Intensity is written as the type. The
   plan carries those gains only while 1-knob is on, and the app writes them only at Intensity, so the restore
   writes them back, and counts them, only on a strip the capture held with 1-knob on at Intensity. A base under a
   1-knob that was off, or on at another type, stays as the run left it. `diag` reports what a run could not send;
   that base is outside even that.

   **And what a pass writes is not only values.** Every MONO IN pair's Signal Type is swept: the run is
   two blocks, unlinked first and STEREO-linked second, because a linked pair is a different device state
   rather than a variation of one — it holds a single set of channel values between its two members and
   mirrors a write to either onto the other. A run that kept whatever the unit was captured in would leave
   the other state unwritten, and where the capture was linked it could not give a channel an insert effect
   its neighbour does not have: the pair has one selector, so such a document describes no state the unit can
   hold and the converge alternates to its round limit. **That is the pair's rule and not the selector's**, so
   the linked block mirrors the primary's values onto the secondary through `mirrorLinkedPair` — the app's own
   answer to what a pair shares, which leaves each member's polarity invert and, outside BAL, its pan alone — the
   input stage sits on the jacks and sources, outside the pair's node params. A capture
   taken while the pair was UNLINKED is free to disagree about any of the rest, and that is exactly the capture
   this block has to be able to write. The capture carries the unit's own Signal Type and
   PAN/BAL and the restore writes them back, so a run that finishes ends where it started — PAN/BAL as read
   (`EmitOptions.asRead`), BAL on an unlinked pair included, which a write otherwise sends as PAN: put back
   after the pans instead, it would centre them. A run that does
   not finish leaves the pairs in the block it died in, with the pans the unit slams at either
   transition — a perturbed pair structure, not only perturbed values.

   **One selector a partial capture leaves alone instead: STREAMING's source.** A capture that did not read it
   (`ReadbackResult.sourceUnread`) keeps no STREAMING wire in the plan it restores from, so no pass and not the
   restore write that selector — the unit keeps the source it held — and the report says so among its issues.
   Every other address of a partial capture is still swept, and **put back from the unit's own value rather
   than from the plan's default**: a read the capture could not make leaves the captured plan's default there
   (no source on a selector, unity on a fader, -inf on a send), which the restore would converge the unit
   onto. So before the sweep the captured plan is diffed against the unit, and every address it finds
   different or cannot read joins the ones the restore has no command for — read before the sweep and
   written back after the restore, with an address that cannot be read then refusing the run (`diag.captureUnheld`
   lists them). **A head is not put back that way: the run refuses instead** (`refusal: "sideEffectUnheld"`).
   **So does a unit holding an HPF frequency outside 40 … 120 Hz** (`refusal: "hpfFreqUnwritable"`): the
   write carries no command for a stop the control link refuses, and the linked block has the unit copy a
   pair's primary onto its secondary, so a pass could move it and nothing could write it back. **So does a
   unit holding an input gain between whole dB that the run writes** (`refusal: "inputGainUnwritable"`): the
   control package writes a gain in whole dB, so the restore would round it. The captured plan is a read of
   the unit, so a gain it would send on another step than it holds (`VdCommand.exact`) is one the unit holds
   between whole dB — the diff before the sweep takes the unit as holding it ("A channel's processing: through the
   control package") — and a gain only the
   write-back writes is checked at the value read before the sweep. **So does a unit holding an A.Gain above
   +40 dB at a jack with HI-Z on that the run writes** (`refusal: "hiZGainUnapplied"`): the unit takes such a
   value over the control link and keeps it without applying it, so the gain the jack plays at is one no read
   shows, and writing the held value back would not put it back. The gain and HI-Z are each taken from the
   read before the sweep where the run made one, and from the captured plan otherwise. **So does a unit holding a channel
   processing value between the steps the control package writes it on** (`refusal: "processingUnwritable"`),
   checked the same way.
   When an address bound for that write-back is a `sideEffect` param — an insert-FX selector, Signal Type, a
   COMP/EQ order, an EQ 1-knob switch — on a node the capture could not read, writing it after the restore
   would refill or reset values that nothing then compares, so the run declines before the sweep, writes
   nothing, and the status line says which refusal it was. That covers a head the captured plan sends nothing
   to as well as one it holds a default at: a capture that missed CH 1's strip leaves a plan that sends no
   Signal Type or PAN / BAL there, while the passes do.
2. **`translate.ts`'s value coercion clamps instead of refusing.** It is the last line before the hardware, and
   a coerced in-range value is a better outcome than an out-of-range one reaching the unit. The clamp is
   deliberately NOT applied to the readout beside it: the panel shows what the plan holds, which after a
   device read is what the unit holds, and the unit can hold a value this app's own range excludes. One
   readout cannot answer both "what is the unit at" and "what would the next write send".
3. **The transport's frame reader drops a line that is not JSON.** The vd protocol is one JSON message per
   line, TCP has already settled byte integrity underneath it, and a stray line is noise rather than a failed
   operation — so dropping it *is* the salvage. The reader reads past it, and a reply that never comes still
   fails loudly, as `broker-timeout`.
4. **MIDI unplug is not detected at all.** midir has no hot-plug notification, and a virtual port (Stream Deck
   and its kind) outlives the hardware behind it, so polling cannot tell a live port from a dead one even in
   principle. The lists are re-enumerated on demand instead, and a port that fails to open reports it.

Errors are surfaced by meaning. An **operation that did not complete** (a failed load, save, image export,
fetch, write, self-test, connect, or live-sync start, plus a link drop during live sync) is shown as a
**modal** so it cannot be missed
(`errorDialog` → `showError`, which clears the status line first so a stale "Connecting…" does not linger behind
it). The native alert is raised at the warning level, not the error level: the dialog plugin draws an error-level
message as a critical alert, and while a critical alert's sheet is up macOS's own quit request — the one a restart or
a log-out sends — is answered "cancelled" and the app stays, where a warning sheet is closed by the system and the
quit goes through. A restart quits Device Center ahead of this app, which drops a live sync session, so a drop's
alert was up whenever the restart reached the app. A link drop during live sync does not take the native alert at
all: it goes to the in-page box (`ui/error-box.ts`, below), with the status line cleared the same way, because
nothing the operator did is waiting on that answer. **Routine progress, info, cancellation, and partial successes** stay on the status line at the bottom. What an
operation writes there leads the line until anything else takes it: during Live sync the session's own sync and
follow status (`→ device (N)`, `← device…`, `← device (N)`) is printed behind it rather than over it (`ledBy` /
`setSyncStatus`), and a line too long for the bar is cut with "…" in its lead and never in that status
(`printStatus`), the whole line staying in its tooltip. The live region beside it announces only what the line
did not already say. Two sites take that
clearing back, and what they have in common is the rule: a dialog raised AFTER an action has written its outcome
would clear a line that is not stale — an action that changed the plan says so on it and nowhere else, while the
dialog names something else. The write's recorder re-read is one (it runs in a `finally`, after the write's own
line), the offer to save a failure report the other (it runs after `withDevice` returned). Each reads the line at
the moment the dialog goes up rather than earlier, so a refusal written in between — an undo declined because a
device read holds the history — is what comes back; and the write's does it only where the write ENDED — every path that
returns writes a line and a cancel is answered with one, so what is left is a throw nothing answered, which
leaves a progress message, and that is what the clearing is for. **A dialog that cannot be raised at all** —
the shell's own command can reject — puts its message in `ui/error-box.ts` instead, a queued box on its own rung
above the decision gates: the status line is one transient slot, so a failure written there is taken by whatever
the app reports next, and the two have to be readable at once. A live
runtime error can arrive from several sources at once (live / follow / link watch), so they funnel through
`stopLiveOnError`, which uses the `liveSessionUp` flag to drop the connection and show the error box exactly once —
the second and later calls return early because `deactivateLive` clears that flag synchronously.

### Sample rate and Follow USB

The sample rate is a plan value the device can accept and then undo by itself. With **SETUP > Follow USB**
on, the URX slaves its clock to the USB host: a rate written then is accepted, re-clocks the hardware, and roughly
0.4 s later the device goes back to the rate it was running before the write (on a URX44V). Writing straight through would report success
for a change that did not last.

Ahead of any of it, a plan holding +48V and HI-Z both on for a jack stops the write where it stands: whichever
of the two went out second would turn one on while the other is on, so no emit order makes it legal, and the
refusal is taken before the link is opened rather than inside the send (known-issues.md "The unit lets +48V and
HI-Z be on together; the app does not"). Every converge round then asks the same rule per command against what its
own read found, in send order (`withoutExcludedOns` in `client.ts`), so a round that turns the other switch off
first still sends the ON behind it. That is what the live flush's converge needs: it re-sends a plan the unit's
panel may have moved since, and a plan holding both on from a read would otherwise put a switch the panel turned
off back on beside the other one. The live flush also leaves out of its converge a switch the unit has announced it
turned on at its panel and no read has brought in yet, with the other switch on that channel, since the plan's
older OFF would otherwise go out over it. An announcement that arrives while the converge runs joins that set, and
each later read and round send asks it again (`exclude`); a round whose sends were already chosen goes out as chosen.

`Write to device` therefore reads the device's clock state — Follow USB and the running rate — before
the diff, and settles the rate before anything is sent (`settleSampleRate` in `main.ts`, `readClockState` in
`client.ts`). Matching rates proceed unchanged. With Follow USB **off**, a mismatch is a plain confirm, since the
plan's rate is the one that sticks. With it **on**, a modal (`ui/rate-choice.ts`) offers the two real answers —
write at the device's rate, or turn Follow USB off and write the plan's — rather than guessing which was meant.
A failed read cancels the write, per the rule above: the rate decides which parameters the write may even contain.
Both are read through the control package, so a rate outside the unit's set, or a Follow USB that is neither on nor
off, is such a failure.

**The plan follows the recorder's ceiling, one way.** `trackCountCeiling` (`core/constraints.ts`) is the single
statement of what a rate can carry, and `setPlanSampleRate` (`core/plan.ts`) is the only way the plan's rate moves:
it lowers the stored Track Count to fit and never raises it back, because the unit does not either. Every path that
moves the rate takes it — the picker, adopting the unit's rate, a device read, a fresh plan, and a LOAD, where it
also normalises a document naming a rate and a count that cannot both be true. During a session an undo or redo that
moves the rate holds to it as well: the count stays where it is, under the ceiling of the rate the entry lands on,
rather than coming back to the one the entry recorded (`unitHoldsTrackCount` in `ui/history.ts`), and once the
session's writes have settled and the unit has announced the rate the entry left — or the settle's bound has passed
without it, where the rate never went out — the unit's count is read back and taken (`rereadTrackCount`), with device
follow's reads waiting until it is ("A device-side change → the app"); a rate
chosen while it waits is the one the count then follows, so the wait starts again for that one. The unit acks a rate
before it runs at it, and what the entry
leaves is a prediction: an undo that reaches the unit before the rate it reverses did leaves a unit that never
lowered its count. Away from a session the count is the plan's own and an undo restores it. Applied when the rate CHANGES rather
than when the count is read: a read-time clamp would hand 16 back the moment the rate came down, and the plan would
then describe a recorder the unit does not have. The Inspector offers only the counts the rate allows and says why
the menu is short, and the graph gates the recorder's track slots on the ceiling as well as on the stored value, so
no plan can offer a slot to wire against a track the unit has no room for. A rate pick redraws the board when the
slots it gates move even where the rate-disabled set does not (48 to 96 kHz moves only the slots), and a selection on
a node or wire the rate took off the board is dropped with it — with the CONSOLE view up too, so the Inspector and
`Delete` are never left holding a wire the board no longer draws (`setDisabledNodes`, `hasDisabledNodes`).

**A rate change made as an edit also takes off the inserts it rules out**, as the unit does: above an insert
effect's own ceiling the unit puts that channel or bus on No Effect, and lowering the rate does not put it back.
`changePlanSampleRate` (`core/plan.ts`) is how the picker and the three-way's ADOPT arm move the rate: it sets each
insert `insertsAboveRate` names to No Effect, then moves the rate as `setPlanSampleRate` does. A load and a device
read keep `setPlanSampleRate` — a loaded document's inserts stay as written, and every surface holds them read-only
at that rate; a read brings the unit's own selectors. The picker names what came off on the status line and undo puts
it back with the rate; during Live sync the re-clock confirm names it before anything is written; the three-way names
it on the ADOPT arm's own line (`#rate-choice-adopt-note`) and leaves the insert line out of the shared note while it
does, since that note says the plan keeps what the rate leaves out.

**A bus on Flex12GEQ goes back to 4band PEQ the same way.** Above 48 kHz the unit offers no Flex12GEQ: it puts a bus
running one back to 4band PEQ with every GEQ band at 0 dB, and returning to 48 kHz leaves it there. The same
`changePlanSampleRate` does that to the plan (`geqOffAtRate`, `core/geq.ts`), and the same three places name the
buses before or after the change, from `geqAboveRate`. A load and a device read leave the type as written or read; at
that rate the Inspector holds the EQ Type and the GEQ screen holds every row, and the write sends no GEQ value.

**The rate settle also names what the change costs the microSD recorder**, which, with taking an insert off (the
paragraph above), is a rate side effect the unit ACTS on rather than merely refuses: it lowers its own Track Count
to fit a rate it cannot carry (16 tracks at 44.1 / 48 kHz, 8 at 88.2 / 96 kHz, 2 at 176.4 / 192 kHz), lowering the
rate again does not raise it, and Track Count cannot be raised back over the control link. So this is not a
feature left out of one write like the >96 kHz family — it is destroyed, and the notice belongs in front of the
decision. `trackCountCeiling` / `trackCountDrop` (`core/constraints.ts`) decide it and `client.ts`'s
`readTrackCount` supplies the count, read from the DEVICE rather than the plan: an offline plan's count is whatever
was last authored, which would both miss real drops and invent false ones. A count that already fits is silent,
because a loss notice shown to someone losing nothing is how a notice stops being read, and a read that fails
cancels the write, as a failed clock read does. Three paths carry it — the plain re-clock confirm, the three-way's
RELEASE arm (its own element above the actions row, worded to name the release arm, since adopting the device's rate
costs nothing and the shared note speaks for both arms), and the Follow USB toggle, which gets the numberless form
because the host's rate is not something this app can read. **URX22 has no recorder and is silent throughout.**
Afterwards the write's own epilogue re-reads the recorder node: the unit does the lowering itself, and whether it
announces one has not been checked here, so the plan is refreshed rather than left waiting for a notify that may
never come. The epilogue is armed from the rate send as it RESOLVES — everything but an explicit refusal, since the
shell sends before it waits and a write whose answer never came may have landed and taken the count down with it —
rather than from the outcomes the call returns, which a cancel between two sends throws away.

**A rate is not written while the microSD recorder holds a file.** The unit publishes the recorder's state — stopped,
playing, playback paused, recording, record standby, recording paused — and while
it is anything but stopped the unit keeps its own SETUP > GENERAL [Sampling Frequency] out of reach. A rate written
over the link then is still accepted. During a playback the unit shows its Loading screen, the RECORDER screen comes
back with no file names, and the playback stops; during a recording the RECORDER goes on showing the old rate and
recording, and once it is stopped SETUP shows the new one. So the rate settle reads that state (`readSdRecorderHold` in
`client.ts`, a model with a recorder only, which tells a playback from a recording) once it knows a rate would change,
and both arms that write the plan's rate — the re-clock confirm and the three-way's RELEASE arm — stop the write with
nothing sent, naming the playback or the recording the operator has to stop; ADOPT writes no rate and stays open. A
read that fails stops the write, as the Track Count read does. While any other link is up the rate picker, the SIM
view's rate and an undo that would move the rate are locked, and during Live sync with Follow USB off they ask first
and are refused the same way while the recorder holds a file (`confirmLiveRate`), so no path writes the rate then
without being stopped.

The check lives at the **write boundary**, not where the rate is chosen. The picker and plan loading both happen
with no device attached, so there is nothing to compare against until a connection exists.

Follow USB is deliberately **not** part of the plan or `planToCommands`: it is a device-side clock policy rather
than a routing choice, and emitting it would make every Live-sync flush re-assert it. It is read as a pre-check and
written with a single write, through the control package where its write reads nothing first (see "Device controls,
integration and panel selection: through the control package", which also has what the rate written after it waits
for). Live sync registers Follow USB for notifies alongside the plan's writable set and
**intercepts** it ahead of node resolution (`DeviceFollow`'s `intercept` hook) — an address with no owner node would
otherwise escalate every change to a full device re-read. The **FOLLOW USB** badge beside the Rate picker shows and
toggles the state. Before any device has been read it is drawn as a dashed "unknown" (clicking it then reads the
state rather than toggling), never as "off", and in the desktop build it is never hidden — hiding it until a device
action would mean the warning only arrives once the operator has already committed to one. It is session-scoped
rather than persisted, since a remembered value would be a claim about hardware that may not even be attached. For
the same reason it goes back to unknown whenever the plan switches to another model, whichever entry switched it —
the model picker, File > Open, a drop, a recent row, or the switch a Fetch or a Live-sync start offers. During Live
sync the Rate picker locks while Follow USB is on: the unit accepts a rate written then and goes back to the rate it
was running about a third of a second later, so the rate would show and vanish. It stays locked as well for a session
whose device scope is Scene only, which writes no rate. Wherever it is locked, the field it sits in shows why as its
tooltip — the connection, for a link held by anything but a Live sync session, and during one the Scene only scope
(naming the Preferences Scope that puts the rate back in) or Follow USB — the reason the SIM view's Sampling
Frequency gives too (`rateHoldReason`). With Follow USB off and the whole device in scope it opens, and a rate
chosen on the picker, on the SIM view or by an undo / redo goes through `confirmLiveRate` before the flush writes it
— refused while the microSD recorder holds a file, and otherwise confirmed with the re-clock and what it costs the
recorder's Track Count, the questions the write's settle asks. The held connection survives the re-clock: a
connection the rate was written over kept answering reads, online, on a URX44V and a URX22. The badge stays live:
toggling Follow USB did not re-clock a URX44V whose host ran another rate, and the connection stayed up across the toggle (a URX22's host follows the device, so the two rates do not differ there).

Above 96 kHz the device drops whole features (stereo channel EQ, insert FX, the FX2 bus), but it still **accepts
and holds writes to their parameters** — on a URX44V at 192 kHz, for the stereo CH EQ, FX2's fader,
send and effect type, and the insert FX selector. "The feature is unavailable" does not mean "the parameter
is unwritable": only the DSP is gone, the stored value survives. So the write set is not gated by rate: a gate
would prevent no non-convergence (there is none to prevent), it would only stop the plan
from reaching the device, which would leave settings the plan never asked for in place once the rate came back
down. The UI still reflects the functional limits (`channelEqUnavailable` / `insertFxMenu` lock the EQ and
INS FX chips and their tuning screens, `nodeRateDisabled` holds FX2's strip, its sends, its Inspector panel and
its tuning screen read-only), because those features genuinely do not run at those rates.

`SAMPLE_RATE` is emitted **first** so the rest of the write lands on a device already clocked the way the plan
says. Confirmed on hardware: a rate-changing write completes, with the commands after the re-clock all arriving.

### Console Lock

System firmware V1.5 adds **[Console Lock]** to the unit's SETUP menu: the panel locks until it is unlocked on
the unit. The unit publishes whether it is locked, and a lock or an unlock on the unit is
announced. **The unit goes on taking writes over the link while it is locked** — a self-test against a locked unit
passes — so it is the app that holds its own writes back (`core/control/console-lock.ts`). The app reads that state and
never writes it: an unlock written over the link unlocks the unit whatever password is set, and a lock takes effect only
while the unit shows its Console Lock menu. The password beside it is stored as plain text and is never read.

**During Live sync** the starting read takes the lock state with the cues, and its notify is registered with the session's
follow set. A lock that arrives between that read and the registration is announced to nobody, so the lock state is read
again once the registration is made, and the session sends nothing until it has (`LiveSync.hold`); a notify that
lands while that read is out is the newer of the two, and the read is not taken over it. Both reads go through the
control package, and a lock value that is neither locked nor unlocked fails the start; one announced during the
session stops it, as any announced value of the unit's settings the package does not read does. While the unit is
locked:

- The strip above the board (`#lock-strip`) says the unit is locked and that edits are put back.
- **An edit that would change what the session writes is put back** with nothing sent, and the status line says so
  (`status.consoleLockedEditPutBack`). It is decided in `markChanged` once the funnel that called it is done —
  the session's writes, names included, are compared between the undo baseline and the plan (`sameDeviceWrites`),
  and so are the values of the rows the unit drives that an edit writes on its own — the delay time under tempo
  Sync (`fxHeldWrites`), which the plan's writer leaves out — so
  every surface is covered at once: the board, the CONSOLE, the Inspector, an incoming MIDI message, the SIM view,
  undo and redo, a `.urxf` import and the rate. What is put back is the open entry, taken back to the history
  baseline (`PlanHistory.discardOpen`); a value the unit put into the plan is in that baseline already, since every
  follow-side writer settles the history at its own site, and a reconcile's patch is absorbed at once while the lock
  holds rather than waiting for the coalesced reflect. An edit that writes nothing — a node moved, a note, a
  colour — stands. An undo or redo whose entry would change the writes is held back the same way
  (`status.consoleLockedUndo`), and MIDI and the SIM glass refuse before anything is applied.
- **An operation outside the plan that would write** — a cue, Clear CUE, CUE Mode, a stereo channel's displayed
  side, the Device setup screen, Follow USB, HOME's [Sends] destination, Software Integration, a RECALL SAFE
  selection — is refused with
  `status.consoleLockedNotSent`.
- **What a flush had not sent when the lock arrived** is read back from the unit: `LiveSync.setLocked` cancels an
  armed flush and stops a running one — its send loops and its converge alike — at its next command, a command
  waiting on the unit before it goes (a Clip Safe OFF behind its A.Gain) included,
  `LiveSync.unsent` names the nodes whose writes the snapshot says the unit was not sent, and those nodes are
  reconciled (the whole unit, when a converge head went out without the converge behind it, and a node, when a head
  went out without the read of that node behind it). A hold taken as the lock arrives (`LiveSync.hold`) keeps every
  send back until that read is done, so a lock taken off before it ends sends none of the edits behind it. An edit
  made once the lock is off is not read back, and goes out when the hold is let go — on a node the read covers as
  well, since the keys written from the lock on are watched (`PlanWriteWitness.watch`) and the read leaves them as
  the plan holds them; an edit the lock put back has moved nothing by then. Read-backs that a lock coming again asks
  for run one after another.
- Reading goes on: the session follows the unit, and the meters run.

**Outside a session**, a write — Write to device, Device setup's Apply, the Follow USB badge — takes the control
package's Console Lock guard right after connecting (`watchConsoleLock`, `withDevice`'s `writes` option): it
registers for the lock state's notify first, then reads the lock once, strictly, and a locked unit is refused with
`error.consoleLocked` before the write asks anything; a lock value that is neither locked nor unlocked is a failed
read, and the write does not start. A lock that arrives while it runs aborts the write's controller with
`consoleLockAbort` — and a value at the lock the guard reads as neither, on which it latches its stop as well, with
`consoleLockUnreadAbort`, which the app takes as a lock's stop — and that stops it at its next command the way a
cancel does;
the status line says how many writes the unit took (`status.writeLocked`), and writing again once the unit is
unlocked compares the unit with the plan again and sends what differs then. The self-test and `--prepare-modified` connect on their own and take the same watch through
`watchRun`, after the model check — so a unit of another model is still neither read nor written. A stop the watch
has told of decides how the action ends, whatever the call in flight then comes back with: once a lock or a loss of
the notifications has been heard while the watch registers or reads the lock, the write ends on that stop whether the
registration or the read then fails or the read says the unit is locked or unlocked — only a start that heard no stop
refuses a unit locked at the start — and the self-test and `--prepare-modified` return their report with it; a
write's step that fails after the stop ends on the stop and what was sent. A lock announced inside a registration that
then fails is the one exception: the guard that heard it goes with the failed registration, so the start ends on the
registration's failure, holding nothing.

**A self-test the lock stops** — or a loss of the connection's notifications, under which a lock would go unheard —
once a write of it may have reached the unit (one has gone on the wire, counted as it goes) leaves the unit changed;
one stopped before that keeps nothing to restore. What its restore needs — the captured
plan and the addresses read before the sweep — is kept on the report as `pendingRestore`, the app holds it in
memory, and the Device menu shows **Restore after self-test** while it does. That runs the restore alone
(`restoreSelfTest`): it refuses a unit still locked or of another model, keeps `pendingRestore` for another try
until a restore has put the unit back — one refused, stopped or cancelled, and one that ran to its end with writes
refused or a read failed, alike — and never runs the sweep again. A new self-test is refused while a restore is
waiting, since it would capture the state the stopped run left as the one to restore. Quitting the app drops it.

**The write gate.** While the app knows the unit is locked, `holdDeviceWrites(true)` makes `vdSet` and `vdSetStr`
reject with `writes-held:` before the command reaches the shell. Every write passes there, so a writer the handling
above does not name still sends nothing; each path that can meet it takes it as the lock's stop rather than as a
failed write (`stoppedByConsoleLock`), and a live session goes on through it.


## The link ledger

A Live sync session records what it asked of the Device Center broker, and what the broker failed to answer.
The counts are collected in the worker (`src-tauri/src/vd.rs`, `LinkCounters`), tracked per session in
`src/core/control/link-stats.ts`, appended to a log file, and — in experimental mode — shown at the right
end of the status bar with the full ledger behind a click (`src/ui/link-stats.ts`).

The bar carries **two** of the ledger's rows, `Link up` and `No answer`: the two whose value is in being
glanced at, on a strip it shares with the message text. It prints them with the panel's own labels and the
panel's own figures — `LINK_BAR_KEYS satisfies readonly LinkLedgerKey[]`, and one `ledgerValue` for both
surfaces. That is not tidiness: with a shorter vocabulary of its own, a reader would have no way
to tell that a `cmd` on the bar and the panel's `Sent` are one number.

### What it records, and what it deliberately does not

| Value | Where it is counted |
| --- | --- |
| Link up | The frontend, from the connect |
| Sent (`set` / `get`) | The worker's connection: the parameter writes and reads the transport reports it wrote whole (`Connection::sent_frames`), read at each reading, so a command counts once it is on the socket and one the transport refused before sending — the session already over included — is not counted |
| Subscriptions (params / meters) | The worker, per subscription command — including the session's first, which is why the row is not called "re-subscribes": a healthy session opens at 2 and that is not churn. The churn is the row below, where a first registration has no `unregist` beside it |
| Registration frames (`regist` / `unregist`) | The worker's connection: the frames the transport reports it wrote whole (`Connection::sent_frames`), read at each reading, so a frame counts once it is on the socket, whatever answer the call that sent it gets — a registration refused at the second address counts two registrations and its cleanup's one unregistration, and an unsubscribe still waiting for its answers counts the unregistrations it sent. The close's own unregistrations go out after the session's last line is written, and are on no line. The transport's address union decides which addresses go out at all: a new subscription's that no other subscription (the one it replaces included) holds, and an old one's that no remaining one holds. Subscription is per-address, never a bulk post |
| Full reads | The frontend: a whole-device readback is a decision this side makes, and the broker only sees the ~800 commands it decomposes into |
| No answer | The worker, as each command's outcome comes back from the transport, a subscription's registrations and the release of the set it replaces included. Two figures with different tenses: the count is the session's total, and `n/1 to cutoff` is the CURRENT run. The transport ends the connection on the first response deadline (N1), which `vd.rs` reports as `broker-unresponsive` for every command after it, so the run is 1 once a deadline has ended the session and 0 before |

Round-trip latency, queue depth, notify and meter rates, and the share of notifies the address filter drops
were all considered and **left out**. The first four measure how the link feels from this side, which is not
evidence about the broker's internal state: it can answer promptly right up to the moment it stops answering.
The drop share is worse than merely weak — it cannot measure what it looks like it measures. An address nobody
moves emits nothing however many times it is registered, so a registration piling up at the broker is invisible
in the inbound stream.

What is left is the set of quantities this side can count exactly and that describe what it *did*: causes,
not symptoms.

### Why a file, and what its lines mean

A link problem can need reading **after the app is gone**, so a reading that lives only in the
status bar is missing exactly when it is wanted. Each session appends JSONL to `link-ledger.jsonl` in the
app's log directory (`append_link_log`): one line when the session opens, one a minute while it runs, and one
as it ends carrying `end: "off"` or `end: "error"`. An `error` line also carries `cause`, the failure the session
ended on: the shell's code and its detail (`broker-io: notification overflow`) rather than the sentence the dialog
shows, so it reads the same in either language. A start that fails after the connect writes its `cause` the same
way. No other line has the field.

The path comes from the **bundle identifier** and does not vary by build profile
(`~/Library/Logs/com.semnil.urx-router/` on macOS, `%LOCALAPPDATA%\com.semnil.urx-router\logs\` on Windows), so
`pnpm tauri dev` and the installed app append to the **same file**. Every line therefore carries `build`
(`dev` / `release`, from `debug_assertions` — the binary that opened the socket, not the frontend bundle) and
`version`, or a diagnostic run and ordinary use would interleave with nothing to separate them.

**Lifecycle.** The file rotates at 2 MiB, keeping one previous generation (`link-ledger.1.jsonl`), so the whole
record is bounded at roughly 4 MiB however long the install lives. 2 MiB is on the order of ten thousand lines
— over a hundred hours of continuous session — so the run before an incident is still on disk. An age cap
would need every line parsed on every append, and truncating from the front would rewrite the file
each time; one rotation is the cheapest thing that bounds it. Nothing in the app deletes the log: it is the
record of the sessions before this one, which is the only thing that makes it useful.

There is deliberately no `end` value for "the app exited". A dying page's IPC is not guaranteed to leave before
the webview is torn down — the same reason the session teardown is native (below) — so the app's own exit is
identified by its **absence**: a session whose last line carries no end reason is one that nothing closed.

A log line that cannot be written does not stop a device session. It is reported once on the status line and
every time to the console — salvage, not abort (see "Aborting on failure"): the failing-operation-aborts rule
covers the device link, and this is not on it.

### Session teardown

Every way out of the worker loop lands on one epilogue, the transport's `Connection::close`: it unregisters
every address the session may still have registered (once each, stopping at the first failure, and nothing at
all once the link has ended), then shuts the socket down and waits for the connection's threads, all within
one teardown budget (2 s, or what is left of the exit wait below). A replaced connection, an explicit
disconnect, a dropped command channel, a link that has already ended and the app's own exit therefore all
leave the same way. Each unregister is a request with its own answer, so the close knows the frames landed
without reading the socket on to the peer's EOF.

On the app side the same is true of the connection: `releaseLive` in `main.ts` is the one release, so "read the
ledger's final counters, wait out a follow read and the session's own flush still on the wire, drop the link,
then hand the holder back" is
a property of the code rather than a rule each of the three exits re-implements. The wait is what makes
`abandonFollowWork`'s split hold at the link as well as in the plan — a session that merely ends lets its read
finish, so the link it reads over has to outlive the session — and the holder going last is what stops another
action connecting over that read.

The app's exit is the case that needs more than telling: `lib.rs` builds the app and runs it with a
`RunEvent::Exit` handler that calls `vd::shutdown_blocking`, which **waits** (bounded, 1.5 s) for the
unregisters and the close to reach the wire. The worker is handed the instant that wait ends, and the close's
teardown budget ends at that instant, however the broker answers. Everywhere else the worker outlives the caller and finishes on its
own; at exit it does not, and "told to close" and "closed" are the same thing only when something outlives the
telling. An update install is the one exit that does not reach that handler on every platform — on Windows the
updater ends the process from inside its install command — so the frontend calls `prepare_for_exit` before the
download: it saves the window geometry and its scales and runs the same `vd::shutdown_blocking`, which is what
the exit handler would have done: the call rewrites both geometry files with the window's rectangle and,
with a session open, drops its connection to Device Center before returning; commands after it answer
`not-connected`.

**A page load is the other teardown, and it is scoped to what that page owns.** `on_page_load`
(`PageLoadEvent::Started`) shuts the worker down, closes both MIDI ports and releases the idle-sleep hold:
everything the frontend held goes with the page, including the connection epoch `vd_disconnect` needs, so a
session that outlived it would be an open broker socket and an open MIDI port nothing can name again. It is
native rather than a `pagehide` handler in the page, because the IPC a dying page posts is not guaranteed to
leave before the webview is torn down. It ends **what that page holds, and nothing else**: each hold records
the webview that took it (`vd::shutdown_owned_by`, `midi::close_owned_by`, `keepawake::release_owned_by`), so
the question is answered by the hold rather than by a rule about which windows exist. The app has two
webviews, and the MIDI control window owns no plan, no session and no port. Were its own load to end everything,
it would end the main window's session and close the MIDI input that window had already restored, and nothing
would tell the frontend: the port would go on showing as selected, and re-picking the same entry fires no
`change`, so the only way back would be picking "none" and the port again. Opening MIDI control would then
leave MIDI learn unable to receive anything at all, which is what a control window is opened to do.
A third window inherits the right behaviour without anyone remembering to add it to a list.

### The parameter watch (dev builds)

A dev build (`pnpm tauri dev`) records a handful of parameters the app does not write for as long as
Live sync is up, so that an intermittent change on the unit can be put beside what the operator was doing when
it happened; the list is `WATCHED` in `src/ui/param-watch.ts`. The watch reads every one of them itself, as the
items below describe. One is the subject, and nothing else in the app reads it; the other three — the operation
mode, the current scene and the row the SCENE LIST cursor stands on — are its context, and the SIM view reads
them as well.

- **A subscription of its own.** `vd_probe_subscribe` registers the addresses as a second parameter
  subscription in the worker, beside the one the follow layer reads, so the live-sync set stays exactly what the
  plan names. A notify goes to the channel of each subscription that holds its address: to the watch's channel
  only for an address the live-sync set does not hold, and to both for one it does. Registration is per address,
  never a namespace-wide post. An address both subscriptions hold is registered once and stays registered while
  either holds it, across the live-sync set being replaced.
- **A read once a second.** Each watched address is also read with a GET, one round of reads a second after the
  previous round ended, so a change the unit does not announce still lands — registration and notify emission
  are decoupled on this protocol (above). A value read is applied only when no notify for that address landed
  while the read was in flight, so a notify is never overwritten by a read that started before it. The reads
  queue on the session's link like any other command, behind a full readback when one is running, and show in
  the ledger's `Sent` row.
- **The clock as liveness.** The unit's clock parameters are registered too and counted rather than
  recorded. That count is a liveness signal on the URX44V and URX44 only: the URX22's clock stays at
  2020-01-01 00:00:00 and announces nothing, so its count is 0 every minute.
- **Read-only.** Nothing it does writes to the unit; `src/ui/param-watch.test.ts` holds the shell functions it
  imports to the read side.

It starts once the session is declared up and stops in `releaseLive`, before the link is dropped. Every failed
read is handed to `main.ts`, which ends the session through `stopLiveOnError` when the failure is one the shell
latches (`device-lost`, `broker-unresponsive`, `broker-closed`, `control-worker-gone`): a device-lost push is
consumed by whichever command is reading when it lands, and the shell sends no link event then, so the watch's
read can be the command that finds the link dead. A page load
ends the session natively (below) with no `releaseLive`, so a session closed that way has no `stop` record: the
next `open` is what marks it. Records go to
`param-watch.jsonl` beside the link ledger, one JSON object per record carrying `ms` (epoch) and `at` (local time
with its UTC offset), batched 250 ms at a time and rotated at 2 MiB keeping one previous generation.

| Record | When |
| --- | --- |
| `open` / `start` | The session's model and the watched list, then the first reading of every watched address |
| `notify` | Every notify on a watched address, with the value it replaced — an announcement of an unchanged value included |
| `poll` | A read that found a value other than the last one known, by notify or by read |
| `bulk` | The broker's namespace-wide change push (a scene recall) |
| `alive` | Once a minute: reads, failed reads, watched notifies and clock notifies since the previous line, and the current values |
| `poll-error` / `poll-ok` | The first failure of a run of failed reads, and the read that ended it |
| `subscribe-error` | The registration was refused; the reads carry on without it |
| `stop` | The session ended (`off` / `error`), with the last values known |

On a URX44V or URX44, an `alive` line with `clock: 0` is a minute in which the notify stream delivered nothing, so a change missing from
that minute's `notify` records says nothing about whether the unit announced it; `pollErrors` above zero is a
minute in which the read path failed. In the running app `window.__urxParamWatch` (`records()`, `report()`,
`flush()`) prints this page's records from the Web Inspector, and `flush()` makes the file current before it is
read from outside.

It is a dev build's diagnostic on both sides: `import.meta.env.DEV` drops it from the bundle (`ci.yml` greps
`dist` for `__urxParamWatch`), and `debug_assertions` makes `vd_probe_subscribe` and `append_watch_log` refuse,
so an installed app neither registers the addresses nor writes the file.

## Device setup (the unit's SETUP > GENERAL)

`Device > Device setup` opens the settings that belong to the **unit** rather than to a routing plan:
`Brightness`, `Power Management` (Auto Power Off enable and time), `Date/Time` (time zone and the date
and time display formats), `Language`, `Peripheral` (USB Main's generic-driver channel suppression, and
the URX44V's HDMI HDCP and Input Audio Channels), and the 16 `User Defined Knobs` assignments.

Section and control names come from the unit's own menu and stay in English in both app languages — the
Japanese user guide keeps them in English too — so a row here reads as the row on the hardware. Only the
explanatory notes are translated.

**Outside the plan, deliberately.** `core/control/params.ts` catalogs the addresses (it is the one place
an address may be written down) and flags them **`planExternal`** — no `translate.ts` group emits them and
no `readback.ts` group reads them, so `sceneExternal`'s write-scope filter is inert for them. The flag is
what the contract test derives its "never emitted" guarantee from, rather than a hand-copied name list
that fails nothing when someone forgets to extend it; Follow USB carries it too.
`core/control/device-setup.ts` is their whole surface, in the same shape as Follow USB: one read or write
each, through the control package ("Device controls, integration and panel selection: through the control
package"), no diff engine, no snapshot. The reason is that a plan travels — as
a saved file, a recent-files entry and a `?plan=` link — and `planToCommands` writes absolute state, so
carrying these would push one operator's screen brightness, menu language, power-off timer and knob
assignments onto another operator's hardware. Two smaller consequences fall out of the same choice: the
self-test's perturbation walk (which nudges scalars by +1) never reaches values like brightness 10 or a
20-minute power-off timer, and `scene-scope.ts` needs no new branch.

The complement is what makes a plan worth keeping, and it is easy to lose sight of while reading the list
above. Everything a **device scene** leaves behind — monitor routing and levels, phones, the output / USB /
microSD patches, streaming, the oscillator and the sample rate — *is* in the plan, so a saved file or a
`?plan=` link carries it across sessions and across units, which a scene recall on the unit does not. What
the URX itself excludes from a scene is listed in [known-issues.md](known-issues.md); the "Scene only" device
scope in Preferences is how the app draws the same line the other way.

**Batch, not live.** Unlike Preferences, which applies each change immediately, this screen is read →
edit → apply:

1. Opening connects, confirms the firmware, refuses a model mismatch, reads the whole set, and
   disconnects. The set includes the User Defined Knobs bank the unit is on, and the knob tabs open on
   it. A read failure — that bank's included — leaves the screen **unopened** — a half-established
   baseline would invite applying a diff against values that were never read (see "Aborting on
   failure"). A value the control package reads as an invalid response is such a failure: a Time Zone
   index past the city list, an Auto Power Off time outside 2 to 20 minutes, a choice off a row's menu, a
   bank outside 1 to 4.
2. Edits accumulate in the modal. A row whose value differs from what the device reported takes the
   accent dot, and the footer counts the pending settings. Each edit and each bank tab rebuilds the
   modal, keeping the focused control and the grid's scroll offset as Preferences does. The screen
   holds the reading **as the unit reported it**: a knob Function string the unit stores verbatim and the
   catalog does not have, or a Monitor / Phones knob's Parameter 1 off it, is offered as `unknown (…)`
   rather than shown as the nearest
   entry, and the diff compares the draft against that reading. An edit coerces only the field it sets,
   so a value off the catalog is written only once the operator picks something for that row.
3. `Apply to device` connects, sends **only the differences**, and disconnects. Only a clean apply moves
   the baseline, and only to the draft it sent; after a failure the draft still differs from what the
   device holds, which is what a retry needs. The rows stay editable while the apply is in flight, and an
   edit made then is not part of what was sent, so it stays pending afterwards.

Closing with unapplied edits asks first. The entry disables while Fetch / Write / Compare holds the
connection. **While Live sync is up it stays open** and works over the session's connection: opening reads
the set behind every unit write the session has queued, and applying writes the differences the same way —
a read or a write that fails ends the session, as any other session read or write does.

**Model gating.** The URX22 has no `Date/Time` menu (it has no microSD recorder for the clock to stamp)
and the `HDMI` sub-page is URX44V only. Those rows render **locked with a dashed model tag** rather than
disappearing, the idiom Preferences uses for a desktop-only row, and they are neither read nor written.

**What the screen cannot do.** The unit's clock is not settable from a computer and does not follow a USB
host's clock, so there is no clock row and no readout of one — only the formats and the time zone. The
`Time Zone` value is an index into a list of city names held in the unit; `core/control/timezones.ts`
reproduces that list, checked against hardware at a few points only, so an entry may name the wrong city
(the unit shows the city it actually selected — pick again). The array is fixed data: it is **not**
strictly alphabetical (`La Paz (Mexico)` precedes `La Paz (Bolivia)`), so sorting it shifts every index
from 76 onward.

**User Defined Knobs.** Banks 1–4 × knobs A–D are one flat `y = 0..15`. Each assignment is a triple of
free-form strings (`Function` / `Parameter 1` / `Parameter 2`) that the device stores verbatim and never
validates, so the app owns the exact user-guide spelling: picking a function re-seeds both parameter
columns from the catalog, and all three are always written together, as the control package's one knob
assignment, which takes only the seven triples the user guide's functions make. A partial write is not
reconciled by the device — it would leave the unit showing a triple no menu could have produced. A knob's
read is its three strings, one read each, and a failed read of one of the three fails the screen's. The
bank tabs open on the bank the unit is on (read on every model with the rest of the set). That address is
read and never written: the catalog flags it
**`readOnly`**, which keeps it out of `WritableParamName` and so out of every setup write, and moving between
the tabs is the screen's own and changes nothing on the unit.

## One running instance

**One instance of the app runs at a time, per user.** The installed app, `pnpm tauri dev` and a binary run
straight from `src-tauri/target/` resolve the same data, config and log directories from the bundle
identifier, and reach the same unit, Device Center and MIDI ports, so two of them running together would
share all of it. A start takes an exclusive lock on `<app data dir>/instance.lock`
(`src-tauri/src/instance.rs`) and holds it until the app exits; a start that finds the lock held ends there.

**The lock holds between builds that take it.** An installed version from before the lock takes none: it
does not refuse a start, and a build that takes the lock starts beside it. The two then share everything
above, so quit such a version before starting a build that has the lock.

**A refused start has touched nothing else.** The lock is taken in the setup of the first plugin registered.
Plugin setups run in registration order and the windows are made after all of them, so a refused start has
made no window and no webview, has not read the window geometry, and on a start with `--reset-storage` has
cleared nothing. The lock file, and the data directory when it was missing, are all it makes.

**It says why, where whoever started it is looking.** The process prints
`instance: URX Router is already running.` and exits with status 1. A development binary
(`debug_assertions`) stops at that: it is started from a terminal, and a launch flag run from there has to
end rather than wait on a dialog. The installed app has no terminal, so it also shows a native dialog and
exits once the dialog is dismissed. The dialog carries the line in English and in Japanese: which language
the app is in is the page's to know, and a refused start has no page. A lock that could not be taken for
another reason — the data directory or the file cannot be made or opened — ends the start the same way, and
the line names that cause instead: a start without the lock is a possible second instance.

**The lock is given up as the last step of the app's exit**, after the window geometry is saved and the
broker session is closed (`RunEvent::Exit`), instead of being left to the end of the process. A restart —
the one that follows an installed update — starts the next process while this one is still alive, and that
process has to find the lock free. Any other end of the process releases the lock with the process. The exit
waits, bounded, for the broker session to close ("Session teardown"), and a start inside that wait is
refused like any other.

## Window geometry

Two OS windows exist: `main`, declared in `tauri.conf.json`, and `midi`, built on demand by
`open_midi_window`. Three rules apply to both, and all three live in the shell — nothing about where a
window sits reaches the frontend.

**Where each window was is remembered.** `tauri-plugin-window-state` keeps a position, a size and the
maximized flag per window label in `<app config dir>/.window-state.json`, written when a window closes and
when the app exits. `VISIBLE` and `FULLSCREEN` are deliberately outside the saved set: restoring a window
that was hidden at quit as hidden is an app with no window and no way to ask for one, and fullscreen is a
mode entered for a session rather than a place a window sits. Both windows are remembered the same way,
in one place. **An entry with no width or no height keeps its position and its maximized flag, and takes its
size from a first launch.** The plugin enters a zeroed entry for a window when it is created; a move records
the position alone, and a close or an exit records the size only while the window is neither minimized nor
maximized. So a window minimized or maximized before its size was ever recorded is saved 0x0, which,
restored as it stands, brings the window back at its minimum size. It opens at the size it is built with,
at the position a move recorded — where it would open on a first launch when none was, which is how
(0, 0) reads — and maximized if it was.

**A window is never placed outside a display.** `winfit.rs` corrects a remembered rectangle against the
work areas of the attached displays — each monitor minus its menu bar / taskbar. The whole window is
brought inside: moved first, and shrunk only when it is larger than the work area itself. The display it
belongs to is the one it overlaps most, or — when it overlaps none, which is what unplugging that display
looks like — the one whose center is nearest, so a window comes back to the side of the desk it was on.
This exists because the plugin's own guard is weaker; `winfit.rs`'s header states how, and against which
version of it. The arithmetic is a pure function over rectangles (`fit` / `host_display` / `at_least`) and
is covered by `cargo test`. The work area is whatever the platform reserves, from any edge: on Windows,
with a desktop band reserved on any of the four sides — the taskbar itself can no longer be moved off the
bottom in Windows 11 — a window saved outside it comes back inside.

**All of that arithmetic runs in one coordinate space, and which space that is depends on the platform.**
`winfit.rs` calls it the *desk*, and `physical_per_desk` is the single place the platform is consulted.
On **Windows** the desk is in physical pixels: `rcWork` comes from `GetMonitorInfoW` in virtual-screen
coordinates, which are real pixels laid out coherently across displays for a per-monitor-DPI-aware
process. On **macOS** the desk is in points, because a "physical" rectangle there is points times the scale
factor of *the object it belongs to* — a monitor by its own, a window by its own — so displays at different
scales are not reported in one space at all. With a built-in panel at 2.0 beside an external display at 1.0,
the two work areas **overlap where the displays themselves share nothing**. Arithmetic in physical
pixels would feed that overlap into the decision about which display a window belongs to, and into the
clamp into that display's rectangle afterwards: monitors and windows are both reported in physical
pixels, which is not the same as being reported in one space.

**A restored window is also raised to its own minimum, measured on the display it is going to.** The
remembered size is in desk units and the configured minimum in logical pixels, so the two agree only where
one logical pixel is one desk unit. Nothing downstream puts a too-small window back — on Windows
**a programmatic size is not raised to the minimum**, because the platform enforces one through the
message a user drag goes through and a programmatic move does not, and AppKit's `contentMinSize`
constrains a drag rather than a `setContentSize:`. `at_least` therefore raises the rectangle, and the host
display is chosen **before** it does, for two reasons: the minimum is only a number of desk units once a
display is known, and a rectangle already inflated to a minimum overlaps the displays differently from the
window that was actually there — a 1400x900 window on one display, inflated to 1920x1280, names the
*other* display as its host. Each window passes its own minimum in:
the main window's is read from the running configuration, the MIDI window's is the one constant its builder
also uses. A window whose minimum exceeds the work area still ends up smaller than that minimum — fitting
wins, its top-left corner is pinned, and there is nothing better to do.

**What scale a remembered rectangle was measured at is recorded beside it**, in
`<app config dir>/.window-scale.json`. `.window-state.json` holds a rectangle in physical pixels and says
nothing about the display it came from, so on macOS the numbers cannot be interpreted at all afterwards:
1234x813 saved on a 1.0 display and 617x407 saved on a 2.0 one are the same rectangle to a reader that does
not know which it is looking at, and applying the first while the window sits on a 2.0 panel halves both
its position and its size. The plugin's schema belongs to the dependency, so the missing field is a file of
our own, written at the two moments the plugin captures a rectangle — a window closing and the app exiting
— both of which re-read the live window, so the pair cannot drift.

For a state file with no recorded scale, the scale is **derived by trial**: assume each display
in turn, convert with its scale factor, and accept the display the result lands inside. The trial finds a scale under
which the rectangle fits a display attached now; a single acceptance does not prove that it is the scale the rectangle
was saved at, which is the reason the value is recorded rather than only derived. A rectangle inside the region both
displays' desk rectangles cover is consistent either way. One that does not fit its own display's work area —
overlapping the Dock, or on a display that has since moved or gone — can match nothing, or can fit another display
under that display's scale factor and take that scale. The ambiguous case and the no-match case fall back to the
window's own scale factor. An entry with a position and no size is tried the same way with the size the window is
built with, taken at each display's own scale factor, since that is the size it would have on that display.

**The correction is applied to numbers, not to a window.** At startup a window cannot be read back: a
`set_position` issued from the setup hook is queued, and both that hook and `RunEvent::Ready` still report
the position the window was BORN at. A read-then-correct at either
point is therefore worse than nothing: it finds the birth rectangle, declares it fine, and the restore
moves the window off the display afterwards. So **both** windows' restores are taken away from the plugin
(`skip_initial_state` for each), and a saved rectangle is read from the state file, corrected, and applied
once — one `restore_window`, called from the setup hook for `main` and from the end of `open_midi_window`
for `midi`. What is left of the plugin is the half that works: the saving, which re-reads the live window at
each capture. Keeping the plugin's restore and correcting the result afterwards
cannot work — the restore has already lost the rectangle by then, and a correction can only enforce "inside
a work area", not recover what was intended. The MIDI window's call goes at the end of `open_midi_window`,
where the move has landed by the time `build()` returns. The other places tried do not see it: the setup
hook and `RunEvent::Ready` above, and a plugin hook of our own registered behind the window-state plugin so
that any future window would inherit the treatment — **does not work**, since inside a
`window_created` hook the window still reports the position it was born at, a `set_position` issued from
one being queued exactly like one issued at startup. A hook on the MIDI window's page load, or a command
that page calls, has not been tried. A third window built that way has to make the same call.

On macOS, across a built-in panel at 2.0 and an external display at 1.0, a remembered rectangle on a display
that is still there comes back exactly, whether its scale was recorded or derived by trial, and in both
directions across the scale boundary; one on no display, or overlapping the Dock, comes back inside a work
area; and with nothing saved at all (the `fit_window` path) the window opens inside a work area. The rectangle
on no display is the case the recorded scale is for: the trial alone would bring it back at half its size. A
graceful quit rewrites the rectangle and the scale in the same instant. The frame is **(0,0) on macOS**: the
remembered inner height, the frame height on screen and the height saved back are all the same number, which a
title bar inside the frame would separate.

Which display a window is born on is **not** the one carrying the menu bar — AppKit centres a new window on
`NSScreen.mainScreen`, the screen holding the key window, so it follows wherever the operator was working.
That is why the birth display cannot be a premise anywhere in this: it is the reason the scale a rectangle
was saved at has to be recorded rather than inferred.

**On Windows the placement runs twice, because the first pass cannot know the display it is aiming at.**
The desk being in physical pixels there means the arithmetic above is unaffected, but the *size* a restore
applies lands before the window moves: `set_size` runs while the window is still on the display it was born
on, and the move that follows can cross a DPI boundary, at which point the OS resizes the window to preserve
its LOGICAL size (`tao`'s `WM_DPICHANGED` handler; on Windows 11 it applies the rectangle Windows suggests).
Two things are wrong in that one step, between a 100% and a 150% display: the size comes
back multiplied by the ratio of the two scale factors — a window placed at 1516x1004 becomes 2274x1506 on a
work area 1008 tall, and in the other direction a remembered 1296x839 collapses to 868x571, below the
configured minimum — and the window *frame* is a different thickness at the other DPI, (16,39) against
(22,56), which also makes the minimum be raised against the wrong number.

Neither can be predicted from the departure display. The frame is not reachable at a DPI the window has not
visited, and scaling it by the ratio does not give the answer (1.5 times (16,39) is (24,58.5), not (22,56)).
So the pass is simply **repeated once the move has landed**, where both are readable, and the size is applied
a second time in the destination's own pixels. A placement is therefore stated as a position and an INNER
size, never as an outer rectangle: an outer rectangle can only be built by adding a frame, and until the
window has moved, the only frame anyone holds is the departure display's. Building it in the caller loses
the difference between the two frames at *every* launch, so the window shrinks a little each time. The rescale
is synchronous (Windows sends `WM_DPICHANGED` inside the move's `SetWindowPos` and `tao` resizes from within
that handler), so the second pass sees the new state immediately. Waiting for the `ScaleFactorChanged` event
instead would not work at all: the main window is placed from the setup hook, before the event loop delivers
anything, and **the event never arrives there** — it does arrive for the MIDI window, which is
built while the loop runs, which is exactly what makes it useless as the trigger.

The same holds on Windows across displays at different scales: a rectangle remembered on the 100% display
and restored onto the 150% one lands entirely inside its work area and reproduces byte for byte on later
launches, and the reverse direction returns the remembered rectangle exactly. On macOS the desk is in points
and the scale factor does not change, so the loop runs once there, and the macOS cases above hold with it.

**The MIDI window is an owned window on Windows and an independent one on macOS** — the `.parent(&main)`
call sits behind `#[cfg(target_os = "windows")]`. On Windows that ownership is what keeps the panel in
front: an owned window is always above its owner in the z-order. On macOS `addChildWindow` would do the
same, at the cost set out below, so the relationship is not used there; what holds the panel in front
on macOS is `pin_midi_window`, for as long as a learn is armed. "Always on top" for the whole session was
deliberately not taken on either platform. `focus_midi_window` is called when learn
turns on — raising this window above another application is a different thing from ordering these two
windows against each other.

What the relationship costs on each platform — and **the two do not agree**:

| | macOS (AppKit child — **not used**) | Windows (Win32 owner — in place) |
| --- | --- | --- |
| Stays above its owner | yes | yes, with the owner activated by a real click |
| Hidden while the owner is minimized | yes | yes |
| **Composited on another display** | **no** — reported on-screen at layer 0 and alpha 1.0, drawn on neither | **yes**, drawn in full |
| **Moves with the owner** | **yes**, the same delta to the pixel | **no**, it stays where it is |

The bottom two rows are what the `#[cfg]` rests on: on macOS both are defects an operator meets, and
neither exists on Windows. The Windows answer to the last row is structural rather than incidental: the
panel is a top-level **owned** window, not a child of the main window's client area, and the window manager
only moves the latter with its parent — so there is nothing that could implement the follow, whatever
issues the move. That holds for a drag's own message sequence as well as for a plain programmatic move.

The macOS column is what the relationship costs; how the independent panel behaves on that platform is
not covered here.

On Windows the panel stays above its owner even when a program moves it down the z-order, and
`pin_midi_window` composes with that ownership rather than replacing it: the learn pin turns always-on-top on
and off without changing the order between the two windows.

`--reset-storage` clears the remembered geometry as well as `localStorage` — both files, since a scale left
behind for a rectangle that no longer exists would be read against the next rectangle written under that
label. The state file is read during the plugin's own setup, so the delete has to happen before that; it is
a plugin of its own, registered ahead of it.

## Responsive layout (mobile)

The inspector — a fixed 300px column on desktop — becomes a bottom sheet (a rack drawer that slides up
from the foot of the screen) on narrow viewports (≤720px). For nodes whose inspector runs long
(channels, etc.) the selected node's identity (heading / name / color) stays pinned as a sticky header
while the parameters group into collapsible rack-module sections (ROUTING / INPUT / GATE / COMP / EQ /
Parameters) built on `<details>` (`section()` in `inspector.ts`). GATE / COMP / EQ / Ducker light their
header led from each section's ON state and an off section folds itself away; ROUTING defaults collapsed.
The GATE, COMP and EQ sections each hold their ON toggle and a control that opens that processor's
**channel tuning screen** — a modal that puts its parameters beside the meter taps showing their effect
(spec: [channel-tuning.md](channel-tuning.md)); the CONSOLE strips open the same screens from a chip
beside each processor chip. The screen owns the broker's single meter subscription slot while open.
A node's ON/OFF (channel ON, each master, FX, MONITOR, Ducker, OSC) always leads its parameters, mirroring
the canvas OFF display.
Within a node or a connection the rows run in the order in which the unit's own LCD screen is read, top
left to bottom right. The field arrays behind the rows may be reordered freely — each entry names its
parameter, so the order decides only what is displayed first and which command is issued first — except
`EQ_BAND_NAMES`, whose index computes the parameter's offset.
A connection's parameters are changed in place and the inspector is not rendered again, so that a slider
keeps its focus. A two-button toggle therefore sets its own pressed state on the click (`selectToggle`);
without that the display stays stale until the element is selected again.
A hand-folded section persists its open/closed state per section kind to `localStorage`
(`urx-inspector-sections`), so it survives re-renders and reloads; toggling a section's ON value clears
that override so the fold reverts to following the on-state. Within a section, the INPUT toggles flow
two-up; the EQ's band editor is not here at all — it lives on the tuning screen with GATE's and COMP's
sliders, for the same reason (a second copy reads a render-time snapshot and writes stale values back). Its visibility is driven by CSS alone:
`main.ts` toggles a single `has-selection` class on `<body>` from whether anything is selected, and
`body.has-selection #inspector` raises the sheet with `transform: translateY(0)` (off-screen at
`translateY(105%)` otherwise). It is dismissed by the heading's ✕ button (`onClose` →
`graph.clearSelection()`, reusing the existing deselect path) or by tapping empty canvas. Canvas zoom
works by mouse wheel (desktop) and two-finger pinch (touch); both share one "zoom about a fixed point"
routine (`zoomAt` in `graph.ts`). `viewport-fit=cover` plus `env(safe-area-inset-bottom)` clears the
notch / home indicator.

**A wheel gesture keeps the axis of its first event.** The board reads a gesture — wheel events with no
gap longer than 150 ms between them (`WHEEL_GESTURE_GAP_MS`) — along the axis its first event moved
on: a horizontal gesture (a trackpad swipe sideways, a tilt wheel, Shift + wheel) pans the board by
`deltaX`, a vertical one zooms as above, and a `ctrl`+wheel event, which is what a trackpad pinch
arrives as, zooms whichever axis the gesture holds. An event that does not move along the axis it is
read on does nothing, so a `deltaY` of 0 is no longer a step out. Per event the deltas cannot decide
it: in macOS's WKWebView one two-finger swipe, sideways or vertical, delivers events whose larger delta
is on either axis, and some with the two equal, while its first event lies on the swipe's own axis; a pinch
arrives as `ctrl`+wheel with `deltaX` 0; a tilt wheel carries `deltaX` alone.
The 150 ms sits between the longest gap inside one trackpad gesture, momentum included
(78 ms), and a deliberate second flick after the first has visibly stopped, which
arrives 250 ms after the first one's last event.

**A press ends at a mouse move with no button held.** A pan, a node drag or a connect drag on the
board follows the pointer only while a mouse button is down: a mouse `pointermove` whose `buttons` is
0 ends the press there — a pan stops, a connect drag draws nothing, a moved node is reported once —
so a release lost on any route leaves nothing running. The same move ends every other press the app
tracks, through one predicate (`mouseMovedUnpressed` in `ui/dom.ts`): the undo history's press
([Undo / redo](#undo--redo)), the Inspector's press hold
([above](#the-inspector-repaint-versus-an-ime-composition)), the CONSOLE's fader, send-column and knob
drags, and the tuning screen's cap and plot drags and the refresh its press defers
([channel-tuning.md](channel-tuning.md)). A move with the button held is still a drag, and the move ends only the
press that mouse made: each of these tracks its press by pointer id, so a finger or a pen still down — the cap
dragged by a finger while the mouse moves — is left to its own release. The native context menu is the route
that needs it: in macOS's WKWebView a right press on the empty board delivers `pointerdown` (button 2),
`gotpointercapture` and `contextmenu`, and no `pointerup`, `pointercancel` or `lostpointercapture` follows.
Without this rule, the pan that press started goes on following the buttonless cursor after the menu is
dismissed, until the next click, and only a window `blur` stops it (`endAllPointers` in `graph.ts`); in the
Inspector the same route leaves the press standing, so `Cmd+Z` is refused with "Finish the current drag
before undoing". WebView2 differs at the first step: the right press's `pointerup` (button 2,
`buttons` 0) reaches the page just before `contextmenu`, so the press is over before the menu opens.

**A select takes the comfortable target as a height.** The same breakpoint gives the rack's and the
inspector's controls a 40px minimum height, and a `<select>` does not take it that way: WebKit keeps these
selects at the platform's own height whatever `min-height` says. It does take a `height`, and keeps the
platform control while doing so — the computed `appearance` stays `auto` — so the breakpoint gives the
rack's two pickers and every inspector select `height: 40px` instead. At phone width that gives them 40px in
WebKit, Chromium and iOS Safari alike, and in the macOS WKWebView the desktop build renders in.
`e2e/chrome.spec.ts` holds the target in both Playwright
engines (the case is tagged for `app-webkit`). Above the breakpoint nothing sets it, so on desktop a
parameter select stays at the platform's height beside a text input's 26px — 19px in WebKit, 28 in
Chromium.

## Node graph rendering constraints

Four constraints on the SVG canvas do not read off the code, and an obvious change reintroduces each
of them.

- **Hit testing runs on enlarged transparent overlays, and their fill must be set as an inline
  attribute.** The drawn jack circles (r=6) and wires (2–3.5px) are too thin to click reliably, so
  every port carries a transparent `PORT_HIT_R` circle and every wire a transparent `WIRE_HIT_W`
  band, with the drawn shapes set to `pointer-events:none`. Moving that transparent fill into CSS
  **breaks image export** — PNG/PDF render a clone of the same SVG without the page's stylesheet, so
  the default black shows up. Only the hover affordance belongs in CSS.
- **Never filter a wire in `objectBoundingBox` units.** A horizontal wire (input source ↔ channel)
  has a geometry bbox of zero height, the filter region collapses, and **the element stops being
  drawn at all**. Selection and emphasis glow use an underlying halo (a thicker, low-opacity stroke
  in the same colour) instead. Jack pins are circles, so a filter is fine there.
- **A `pointerdown` that calls `preventDefault` suppresses the browser's `dblclick`.** Node and port
  presses do call it, so anything relying on a `dblclick` listener is **dead on the desktop build**
  (easy to miss: dispatching a synthetic event in a preview still works). Double presses are
  detected in-house from the previous press's timestamp and id.
- **`fitView` breaks on the transient size it sees from the constructor.** It measures the viewport
  with `getBoundingClientRect`, so measuring before the webview has settled its stylesheet and
  layout clamps the zoom to its lower bound and leaves the nodes tiny and pushed off the top. It
  never shows in the browser (Chromium, inline CSS) and **reproduces every time on the desktop**
  (WKWebView, external CSS link). The fix is a `ResizeObserver` plus an `autoFit` flag: re-fit once
  the real size lands and on window resize, and drop `autoFit` on a manual pan or zoom. Showing the
  graph again (leaving the CONSOLE) re-fits it at once while `autoFit` holds, after the deferred
  refresh has brought back what an undo there un-shelved: a fit taken while the host was hidden
  used the fallback size, and would otherwise stand until the next resize callback. **The
  toolbar has the same desktop-only failure** — without `white-space:nowrap`, a flex child wraps CJK
  text at any character boundary, so buttons and labels grow to two lines at narrow widths. Any new
  width-sensitive control follows the same `nowrap` + `flex-shrink:0` pattern.

This class of desktop-only rendering difference reproduces without launching Tauri: serve a
`pnpm build` `dist` with `vite preview` and open it in Playwright's **webkit** engine, which stands
in for WKWebView, then compare the numbers against Chromium.

## Hiding nodes

On larger models the nodes a plan does not need take space and clutter the diagram, so **any node**
can be collapsed off the canvas — connected or not. Hidden nodes collect on a **shelf**
docked along the bottom (an HTML overlay `graph.ts` builds — kept out of the SVG, so it never shows in
an export) as rail-colored chips; clicking a chip restores that one, and "Show all" restores them all.

- The toolbar "Hide unused" shelves only nodes with *no wires at all* (fixed sends count as wires, so a
  channel sitting on just its factory sends is left in place — collapse unused channels by hand). The
  inspector adds a "Hide this node" button for any selected node.
- **Multi-select**: Ctrl/Cmd-clicking nodes toggles them into a selection without dragging. With two or
  more selected, a floating action bar (an HTML overlay, like the shelf) offers a batch "Hide" that
  shelves the whole selection. "Clear" and `Escape` drop the selection. The selection set is transient
  view state, not persisted.
- **Wires of a hidden node**: any wire (fixed or editable) is skipped while either endpoint is hidden,
  so a shelved node takes its wires off-canvas with it and rendering never leaves a wire dangling. The
  connections themselves stay in `plan.connections` — hiding is purely visual — and reappear when the
  node is restored.
- **Ducker**: hiding a parent channel hides its ducker too, and restoring the ducker restores the
  parent — a ducker is never shown without its channel. On the shelf, a parent and its hidden ducker
  collapse into one chip (the child chip is suppressed); restoring the parent chip brings the whole
  unit back.
- A hidden node also drops from the **CONSOLE view** (`console.ts` filters `plan.hidden` out of its
  strip list, and a shelved ducker drops its chip from the parent strip).
- The hidden set persists as `plan.hidden` (an array of node ids) and is restored on load. Like
  `positions`, it is pure view state and does not affect routing rules (the live hardware reflection
  ignores it).
- The hidden set is also mirrored per model in `localStorage("urx-hidden")` (a model-id → node-id-array
  map); `newPlan` restores that model's entry on startup, model switch and new plan, so the layout
  survives an app restart for the live device-control workflow. A loaded file's `hidden` wins
  (it overrides the current state), and `loadPlan` re-records it into `urx-hidden` so the current
  state and localStorage stay in sync. An undo of a hide re-records the mirror too, before the repaints
  — the graph keeps its own copy of the set and writes it back on the next commit, so a stale one would
  resurrect what was just undone ([below](#undo--redo)).
- The bulk "hide" and "show all" re-fit the diagram to reclaim space; while the shelf is open `fitView`
  frames the content above it, and a single restored node is parked at the viewport center.
- **Show all restacks a returning node that lands on another one** (`restackReturning`). Arrange packs
  a column over the nodes on the board, so a shelved node comes back to a row that has since been given
  to another node, and a member snapped beside its STEREO partner lands on whatever Arrange put below
  that partner. Such a node moves to the foot of its column — below every free-standing node standing
  across that column, advanced by each one's `rowsFor`, the step Arrange takes — together with its
  linked partner when it has one on the board (the pair keeps its slot, so a later `alignLinkedPairs`
  leaves it there). A hung child takes its place from its parent, so one that comes back onto another node
  moves its parent there with it — DUCKER 1 brought back after an Arrange that gave its row to CH 7/8 takes
  CH 5/6 to the foot of the channel column. "Lands on" is an overlap of more than the sub-pixel tolerance `inPairSlot` uses,
  and only a node that came back from the shelf is asked: a unit whose returning nodes stand clear stays
  where it is, and a Show all with nothing to restack writes no position.

## Hung nodes (ducker, microSD Rec slots)

Some nodes *ride on* a parent rather than being laid out on their own; they name the parent via
`attachTo` and are drawn **hung at a fixed gap below** it. Two kinds use this:

- A **ducker** (sidechain key-source selector) hangs under its stereo channel — its own `"ducker"`
  kind (a dedicated rail color), one child per channel.
- The **microSD Rec slots** (`out.sdrec.t1` … `t8`) hang under the SD Rec header node (`header: true`).
  A header takes no direct wire — its port is not drawn and the inspector shows no routing list — and
  owns **several** hung children stacked in order.

Shared mechanics:

- **Derived position** — a hung node's coordinates are never stored in `plan.positions`; `posOf`
  follows `attachTo` and offsets by the parent's height + gap, plus the heights of any earlier visible
  siblings (so SD Rec slots stack and a hidden one collapses the rest up). It tracks the parent even
  when the parent's note expands.
- **Moves as one** — dragging the parent moves every hung child by the same delta (`attachedDescendants`);
  grabbing a child redirects the drag to the parent, so either grab moves the unit.
- **Tether** — a single thin rail-colored line spans the gap to the parent, marking the unit.
- **Auto-layout** — `autoLayout` skips the hung children and reserves their summed height below the parent.
- **Shelving** — a hung node shelves like any node (its own chip restores it); shelving the parent
  collapses the whole unit behind one chip. SD Rec slots beyond the Track Count are *gated* (hidden
  without a chip — restored by raising Track Count), distinct from being user-shelved.

## Column layout

Nodes lay out in five columns following the signal flow, left to right: inputs → channels → mix buses
(STEREO / MIX / FX) → derived buses (STREAMING / MONITOR) → outputs. The split of the bus stage into
two columns is deliberate: STREAMING and MONITOR take only the mix buses as input, so they are
downstream and sit in their own column rather than crowding the dense channel-to-bus convergence;
OSCILLATOR is a generator that feeds the mix buses, so it joins the channel column. The result is that
every wire flows strictly left to right, with no wire doubling back through the bus column. The
per-node column index is `layoutCol` in `build.ts`, stored as `pos.col`; `autoLayout` and the default
grid both stack each column independently. Both also share one vertical grid: a default row is
`pos.row * ROW_GAP` (with `build.ts` reserving an extra row under each stereo channel for its hung
ducker), and `autoLayout` snaps each node's advance to whole `ROW_GAP` rows — so running Arrange on a
fresh board moves nothing, while an expanded note simply claims more rows. Because Arrange and the
default grid are the same grid, the row pitch is not adjustable for one of them alone. The gutter it
leaves (`ROW_GAP - NODE_H`) is working space rather than slack: a Rec Point tap rises into it and runs
across it, so a tighter pitch makes those wires hug the underside of the node above.

A node's `kind` (which drives its rail color and the channel/bus-only name field) can differ from its
layout column: OSCILLATOR is `kind: "input"` (a signal source) and the MONITORs are `kind: "output"`
(sinks), so their rail color reflects their signal role even though they sit in the bus/channel
columns. The device does not color these in CH SETTING, so — unlike the STEREO / MIX / FX / STREAMING
buses — they carry no color picker.

## Rec Point tap jack

A channel carries two source jacks, because it has two places a signal leaves it. The right-edge
output feeds the mixer stage — the bus sends and a ducker key — while the **Rec Point tap** on the top
edge feeds the direct outs (USB MAIN / SUB, and over the link MAIN / LINE and the MONITORs) and the
microSD Rec tracks, which the block diagram takes **ahead of the fader and the Ducker** (see
`device-model.md`, which records the measurement at the MONITORs and MAIN / LINE). Classifying a wire is `directOutTarget`
in `core/routing.ts`; the canvas simply draws from whichever jack the route actually leaves.

A node gets a tap when the model actually gives it such a route — read from the rules, not from its
kind — so the jack and the wires that leave it can never disagree. Today that is exactly the channels.
The jack is drawn whether or not it is wired (otherwise the drag origin would be undiscoverable) and
lit only while it carries an audible route; its wire climbs a short straight riser into the row gutter
before sweeping across. That exit is the point: a route leaving the top visibly bypasses the Ducker
hung below the channel, so the same fact the inspector states in words is also readable from the
geometry. A single cubic bent upward would dive back through the
channel's own faceplate whenever the destination sits below, hiding the exit entirely.

The two jacks are **separate origins**, not two handles on one port: a drag from the tap offers only
the direct outs and microSD Rec, a drag from the output offers everything else, and dragging back from a USB input
highlights each channel's tap rather than its output. Committing a route from the wrong jack is
refused with a message naming the one to use — but only when that route exists at all, so a target
neither jack can reach still reports plainly that there is no such route. A ducker key stays on the
output even though the device takes it at the same Rec Point stage, so the top edge means "audio taken
before the fader" alone.

None of this reaches the plan: both jacks carry the channel's `ch:out` ref, so the saved JSON, the
`?plan=` link and the device translation are unchanged by which jack a wire was drawn from. In the DOM
the tap is addressed by `data-tap` (not `data-ref`), keeping a `[data-ref]` lookup single-element.

## MONO on the analog outputs

The device carries its [MONO] switch on the MONITOR buses alone (`device-model.md` §4). MAIN OUT and
LINE OUT are pure source selectors with no parameters of their own, so whether a speaker output can be
summed to mono is decided entirely by what it is patched from: a MONITOR patch brings the switch with
it, a STEREO / MIX / STREAMING patch has none.

**Where the switch sits is read off the block diagram**, not inferred from the user guide, and the
order is what makes the whole surface true. `MONITOR 1–2 OUT` runs `Monitor Source` → `CUE Interrupt`
→ `MONO` → `ON`, and only then splits: one branch through the monitor `LEVEL` to `MONITOR n OUT`, the
other through the phones `LEVEL` to `PHONES n OUT`. `MONITOR n OUT` is in turn an input of the
`Output Patch` box that feeds the analog connectors. Three consequences follow from that one figure,
identical on every model's page:

- a MONITOR-sourced MAIN / LINE patch **does** carry the mono sum — MONO is upstream of the tap;
- **so do the headphones**: the PHONES branch is taken after MONO, so switching a pair of speakers to
  mono takes that monitor's PHONES with it. The inspector says so on the MONITOR node while MONO is on,
  and the way to keep one path stereo is the other MONITOR;
- **CUE Interrupt reaches the analog connectors too**, being upstream of both taps — **while it is
  on**, which is how it ships. With a MONITOR patched to MAIN OUT and the interrupt left on, engaging
  CUE anywhere replaces what the speakers carry. The patch wire's note says exactly that, conditional
  clause included: a statement on the same footing as the MONO row below rather than a warning, and
  unlike that row it does **not** read the switch — `sendlessNote` classifies a wire without the plan,
  by design, so the note states the mechanism rather than the current state.

What the figure does **not** give is the MONO block's gain law. It is a **power sum, (L+R)/√2**, and it
takes two states to say so:

| input | MONO off | MONO on | delta |
| --- | --- | --- | --- |
| one side alone | that side at its level, the other silent | both sides 3 dB below that level | **−3 dB** |
| both sides in phase at one level | both at that level | both **3 dB above** it | **+3 dB** |

The first row alone does **not** identify the law — an energy sum `√((L²+R²)/2)` produces the same −3 dB
there — and the second is what separates them, since an energy sum would not move. What it rules out on
the way: a straight `L+R` (0 dB on the first row), an average `(L+R)/2` (−6 dB) and a plain copy of L.

| material | when MONO engages |
| --- | --- |
| uncorrelated (a wide mix) | **unchanged** — incoherent power adds and the ÷2 takes it back |
| centre-panned (L = R) | **up 3 dB** — coherent, so the amplitudes add before the ÷√2 |
| hard-panned to one side | **down 3 dB** |

So the centre of a mix gets louder relative to its sides, which is the direction that flatters a mono
fold-down rather than exposing it. No string in the app depends on the law; a person judging mono
compatibility does.

Nothing in a plan records whether the operator *wants* mono, so this is **stated, not warned about**.
The inspector gives MAIN / LINE a standing **MONO row** — either the monitor that owns the switch and
its state, or that this patch has no switch at all, with the routing change that gets one — and the
patch wire carries the matching note. `outputMono` / `canPatchFromMonitor` in `core/constraints.ts` decide
it; the wire's wording comes from `sendlessNote` in `ui/send-fields.ts`, which feeds the hover `<title>`
and the selected-wire hint from **one** classifier, so the two carriers cannot drift apart (its union
return type also refuses a new case until that case has its own wording). The row shows on an unpatched
output too — the state a note on a wire can never reach, since there is no wire.

Because the hover goes through that classifier, a channel-sourced **ducker key** carries the same sentence
on hover as when selected, as the taps do. Nothing on screen tells whether the two carriers agree, so
`e2e/directout.spec.ts` pins it by reading the panel's hint and comparing the wire's `<title>` against it
rather than against a literal.

The row is scoped to MAIN / LINE because they are the outputs whose own source list on the unit offers a
MONITOR. A USB output and a record track take a MONITOR over the link too (`device-model.md` §6, §8), and
carry no row: `canPatchFromMonitor` names MAIN / LINE OUT and then asks the rules.

**There is deliberately no warning card**, which is where this parts company with the Ducker bypass it
otherwise mirrors. That one fires on a contradiction inside the plan (`duckerOn` true *and* a pre-fader
tap to a live output). Here there is no contradiction to find: a STEREO patch on MAIN OUT is the factory
arrangement, so a card keyed on it would fire on nearly every plan, and no tighter predicate exists —
`mono` being on elsewhere does not imply this output should carry it, since an A/B rig deliberately
keeps one output stereo while the other is summed, and a monitor bus feeding no analog output at all is
an ordinary arrangement. The cost of stating rather than warning is that the notice is read only when
the output or its wire is selected: unlike the Rec Point tap above, there is no always-visible geometry
that could carry it, because MONO is a state of the path rather than a second route out of the node.

## Node labels

The label sits at a fixed left inset and must clear the header button (its visible box starts near the
right edge), which leaves room for roughly 15 monospace characters. Longer labels are handled two ways:
a node with a `sublabel` stacks two tiers in the fixed-height header — the node name, then a dim
secondary legend below it (e.g. a ducker's `CH 3/4 · Source`); a long single-line label with no sublabel
is shrunk just enough by `fitScale` to stay clear of the button (`microSD Playback`, `HDMI (down-mix)`).
Lists and the inspector show both tiers joined via `fullLabel()` so no context is lost.

## Node notes

Each node can carry a free-text note. The note renders **inside the node frame**, below the
header, in a recessed panel; the node grows downward to contain it while the header (label, jacks,
wires) stays anchored, so routing is unaffected. Notes are part of the SVG, so they appear in PNG /
PDF exports.

- **Add** — a note-less node shows a faint pen button at the header right (`graph.ts` `makeNoteAdd`).
  Clicking it (or double-clicking the node) opens an in-place editor: a floating HTML `<textarea>`
  positioned over the panel, kept out of the export. (A sustained long-press traces the signal path
  instead, so a quick double-press and a held press are distinct gestures.)
- **Edit** — once a node is selected, clicking its open note area edits it; the header (outside the
  note) still drags the node, and an unselected node drags from anywhere. Editing is canvas-only —
  the inspector has no note field.
- **An open editor across a redraw** — a redraw of the board (`render()`: a device-follow full reflect,
  an undo, an OS appearance flip in Auto theme mode) leaves the editor open, focused and over its node's
  panel, an IME composition in it included, for as long as that node is drawn; a node shelved or no
  longer in the model takes the editor with it. Handing the board a plan (`setModel`: Fetch, the
  Live-sync read, a `.urxf` import, a file, a model switch) closes it together with the selection. A
  key pressed during an IME composition (`isComposing`, or `keyCode` 229) is the composition's, so
  `Escape` and `Ctrl/Cmd+Enter` close the editor only outside one.
- **Minimize / expand** — a noted node shows a `+` / `−` button (`makeNoteToggle`): `−` minimizes
  the note to the header, `+` re-expands it. The minimized state persists per node.
- **Persistence & layout** — notes persist as `plan.notes` (node id → text) and the minimized set as
  `plan.noteCollapsed`, both pure view state (the live hardware reflection ignores them). `Arrange` stacks each column
  by the nodes' actual heights (`nodeHeight`, expanded note included), so a note never overlaps the
  node below it.

## Undo / redo

`Ctrl+Z` (`Cmd+Z` on macOS) undoes the last edit; `Ctrl/Cmd+Shift+Z` and `Ctrl/Cmd+Y` redo it. Both
platforms accept both redo chords. On macOS the application menu's **Edit ▸ Undo / Redo** are the same
two operations ([below](#the-macos-edit-menu)); in the app's own chrome the keyboard is the only entry
point, and `ui/history.ts` exposes `canUndo` / `canRedo` / `undo` / `redo` / `menuUndo` / `menuRedo` so
a toolbar affordance can be added without touching the mechanism.

### What an entry is

One entry spans from the first edit after the previous commit to the first **gesture boundary**, and
the diff is taken at the commit rather than at the edit. That order is load-bearing: several funnels
mutate the plan *further* after calling `markChanged()` — switching a channel's COMP/EQ type resets
the destination chain to factory, and linking a STEREO pair moves the partner's position — and taking
the diff at the boundary is what puts those in the same entry as the edit that caused them.

The boundaries are global and observational (capture phase, never preventing or stopping anything).
Per-control begin/end bracketing would be twenty places to remember, and a missed
one is an edit that silently cannot be undone.

| Boundary | Ends | Timing |
| --- | --- | --- |
| `pointerup` / `pointercancel` / window `blur` / a mouse `pointermove` with no button held | Every drag and click | One macrotask later, because `click` and `dblclick` are dispatched *after* `pointerup`, so a chip toggle's edit arrives after the gesture that produced it. The next `pointerdown` lands that commit first — its own click has been dispatched by then, and a late macrotask on a busy page would otherwise merge two deliberate clicks. The `blur` is there because the window can go away while the button is still down, and neither engine ends the drag when it does — in Chromium and in the shipping WKWebView alike, the foreground moves away, `blur` fires, `pointercancel` does not, and the pointer capture is kept, so without this boundary the CONSOLE fader on the unit-facing build would go on following the pointer, and writing, while another application is frontmost. The drags in `console.ts` / `dyn-screen.ts` end at that same event, confirmed in WKWebView (the same gesture leaves the value where the window was lost). What macOS does *not* lose is the release itself — letting the button go over another application still ended the gesture — so on that platform this closes the writing done while the window is away rather than a drag standing indefinitely. Each press is tracked by its pointer id and ends at that pointer's own release, so a second pointer pressed and lifted while the first drags — the mouse clicking while a finger drags — ends nothing and commits nothing: the gesture ends, and its commit is scheduled, when the last press does, and only a pressed pointer's own move makes its press a drag. A `blur` ends every press. The buttonless move ends that mouse's own press whose release never reached the page — the native context menu takes a right press's — so a hover leaves an entry an edit with no gesture of its own left open; the rule and why it is needed are under [Responsive layout (mobile)](#responsive-layout-mobile). A wheel turned with no button held ends every standing mouse press the same way, but commits nothing: the wheel's own edit and the notches after it are one entry, which the idle backstop closes. A touch or pen press is ended by neither — the `buttons` of a mouse move or a wheel does not show its contact, so a finger still dragging reads the same as one lifted — and stands until its own `pointerup`, `pointercancel` or `blur` |
| `keyup` of an Arrow / Page / Home / End / Enter / Space key, outside a text field | Keyboard stepping on a fader or knob, which autorepeats one edit per repeat with no other terminator | At once. Nothing is dispatched after a keyup on the gesture's behalf, and the next press is a new gesture — deferring would let an autorepeat outrun the macrotask and merge two presses |
| `focusout` | The node-name field and the in-frame note editor, which edit the plan on every keystroke. Not one from inside the SIM view's LCD, which draws itself again on every step of a value and moves the focus onto the control drawn in its place: its gestures end at their pointer and key boundaries | At once |
| 300 ms idle, re-arming | A wheel-notch burst and an incoming MIDI sweep, which produce no DOM gesture at all | Only armed for edits with no boundary of their own: suppressed while a pointer is down, and while a text field has focus (its `focusout` is the boundary, so a name typed with a pause between letters must not cost an entry per letter) |

The 300 ms matches `RECENT_MS` in `core/midi/engine.ts`, the repo's existing definition of "messages
from this control have stopped arriving". The timer re-arms on every edit, the opposite of `live.ts`'s
deliberately non-re-arming debounce — live sync cannot let a drag go unsent, whereas the values are
already in the plan here and the entry only has to close before the next `Ctrl+Z`.

Character keyups inside a text field are deliberately **not** boundaries: the name field edits the
plan per keystroke, so committing there would cost one `Ctrl+Z` per letter.

A gesture that moved no value diffs to nothing and records no entry, so a mis-grab costs no `Ctrl+Z`
and leaves the redo stack alone. Switching the side a stereo channel shows is such a gesture: the side is not
in the plan, so it is no entry, and an undo leaves it where it is.

### The patch

`core/plan-history.ts` holds the reversible patch: a **diff, not a snapshot**, keyed as finely as the
funnels write — per top-level `NodeParams` key, per wire (by `from`/`to`), per record entry, with a
whole-array fallback for the unreachable case of two wires sharing one key. Wires carry the index they
held, so undoing a delete puts one back where it was rather than at the tail.

That granularity is the design's load-bearing choice, not tidiness. While Live sync is up, device-side
operations land in the same plan object outside any edit funnel (follow's `applyDirect`). A whole-plan
restore would rewind a channel the operator had just moved on the hardware, and the next live flush
would write that stale value back over them — the failure this document forbids by name in
[Aborting on failure](#aborting-on-failure). An inverse patch only ever writes the keys the app authored.

Presence is a state of its own: a slot carries a `present` tag rather than `value: undefined`, because
an explicit undefined key survives `structuredClone` while `JSON.stringify` drops it, and a
`nodeParams` entry left empty is deleted rather than kept as a husk — absence is the documented "use
the device default" state, and a husk changes what a scene-scoped save writes.

`plan.unreadNodes` is excluded by name: it is transient device provenance, never serialized, and only
ever enters the plan through a readback.

The file is a second encoding of the `Plan` interface, so two guards keep it honest: `HISTORY_FIELDS`
is a mapped type over `keyof Plan` (tsc fails on a new field), and `plan-history.contract.test.ts`
drives one real mutation per table entry through diff → apply → invert (so a field the differ does not
actually read fails too).

### Applying

The plan object is replaced on exactly one path — `loadPlan` (New / Open / drop / model switch / deep
link). Every view resolves through its `getPlan()` hook per use and so follows it, the MIDI surface
included: it memoizes nothing, because a bound control closes over the insert-FX family, the
processor and the send it was built for, and a plan is edited IN PLACE — so a memo keyed on the plan
OBJECT, the one thing an in-place edit never changes, keeps answering for an effect the node no
longer holds. An undo never replaces the object: it patches in
place, then re-derives the
view state held *outside* the plan and repaints: `graph.refresh()` (which re-derives the shelved and
note-collapse sets — `commitHidden` writes them back, so a stale set would resurrect the undone state
— and re-validates the selection), the persisted hidden mirror, the channel tuning screen, and then
either the rate UI or the inspector + console (the rate path repaints both through
`applyRateConstraints`, so stacking them would cost a second full strip rebuild). `graph.setModel` is
deliberately not used: it refits the viewport, and an undo must not reframe the canvas.

Convergence to the device goes through `markChanged()` alone, last, so the live diff measures the
settled plan. `live.resync()` is **not** called — it would re-base the snapshot to the plan and
suppress the very write the undo needs. If that write fails, the session ends by the usual rule; the
plan keeps the undone state and the entry stays consumed (see [Aborting on failure](#aborting-on-failure)).

### Refusals

An undo is refused, with the reason on the status line and **without spending the entry**, while:

- a device read or a file flow holds the plan — both re-author or replace it across awaits, so
  patching under either acts on a premise that is still moving. Every read that re-authors the plan
  counts, not only the two the operator starts (fetch / Live-sync start): device follow's scoped and
  full reconciles and Live sync's 1-knob refetch do the same. A converge round is not one of them —
  it reads the whole write scope but writes nothing back into the plan. The refusal is taken before
  the open entry is **closed**, not merely before it is consumed, so the press is exact when it is
  retried. A reconcile whose read changed a value resets the history in its reflect a moment later, so
  there the refused entry is one the operator loses — visibly, rather than as an edit that may or may
  not have reached the unit; a reconcile that agreed with the plan at every key, or changed the sample
  rate alone, leaves the entry for the retry. Those three deliberately do **not** refuse a file flow: they start on
  their own and nothing on screen names them, so the plan-replacement side is handled at the read
  instead (`loadPlan` ends the session and abandons the read; the read is bound to the plan it was
  issued for and drops its result if that plan is gone). The 1-knob refetch holds the refusal
  open for **up to 300 ms longer** than the read itself takes, because it waits the flush's writes
  out from inside the read
  ([above](#a-write-is-not-readable-when-it-is-acked)) and that wait is inside the same in-flight
  membership. Deliberate: the clone and the write witness are open for the whole of it, so an entry
  committed there would freeze this read's own writes into it — and the refusal is a deferral, not a
  discard, bounded by the settle's own window. A fetch or Live-sync start whose read carries a model switch
  names the switch instead (`busySwitchRead`), as the edit funnel does for the same window
  ([Aborting on failure](#aborting-on-failure));
- a **drag** is in progress (a press that has moved with a button held), because it holds start values
  and element references in its own closures that the repaint would rebuild from under it. A mouse
  move with no button held ends the press instead of continuing it, so a right press whose release the
  context menu took does not leave the refusal standing;
- a modal is open — none of them edits the plan, except the channel tuning screen, which is exactly
  what its sliders do, so an undo taken with that one open belongs to the plan behind it;
- the patch touches `sampleRate` while the rate is locked — any device action but a live session with
  Follow USB off, the holders the rate picker locks for and for the same reason: a write settles the
  rate once and then converges the plan it re-reads every round, so a rate the plan took after the
  settle would re-clock the unit with no confirm and no Track Count warning, and with Follow USB on the
  unit goes back to the rate it was running. A live session with Follow USB off asks first instead
  (`confirmRate`, answered by `confirmLiveRate`): the entry stays on the stack while the question is
  open, and the same press runs again once the operator agrees, while the entry still leaves that rate. A patch is
  applied atomically, so the refusal takes the **whole** entry: when the entry carries more than the
  rate, the status line says so (`undoRateLockedMixed`, chosen by whether the entry's field set is
  nothing but `sampleRate`). Either way the entry is held back, not lost — the refusal runs on a peeked
  entry and nothing consumes it, and once the action ends the same press works;
- the host refuses the state the patch would leave behind (`patchBlocked`, decided in
  `app/undo-refusal.ts`) — the +48V / HI-Z exclusion, a wiring the unit cannot hold (an input that
  takes one source left with two, or STREAMING with none; status `undoWireShape`), and, while Live sync
  is up, an HPF frequency outside the 40 … 120 Hz the control link writes (status `undoHpfFreq`; offline
  the plan keeps such a stop, so the same press works once the session has ended) or an output whose L and R
  the plan would hold apart differently from now, which the session does not write (status `undoSplit`; offline
  the plan keeps such lanes, and under *Scene only* MONITOR's source and the record tracks, which that scope
  does not write, are not asked about). The +48V / HI-Z one
  is the exclusion an entry can otherwise walk around, since its patch is applied whole and nothing
  between the edit that recorded it and this asks what the two switches end up at. Asked of the state
  rather than of the keys, because an undo turns a switch on as much as the gesture it reverses did,
  and which of the two the entry moved does not decide the answer. Held back the same way, and the
  same press works once the jack holds one of the two. What the hook is handed is the patch that
  would **land**: `peekUndo` answers with the entry's INVERSE, which is what `takeUndo` applies, so a
  caller reading one and applying the other cannot be looking at opposite values for the same keys.

### History clear points

Both stacks are dropped, and the baseline re-taken, when no earlier entry describes a state the plan
can return to: a **new document** (`loadPlan` — New / Open / a drop / a recent row / the model picker
/ the model switch a Fetch or Live-sync start offers, applied once its read has landed complete / the `?plan=`
deep link), and a **device readback of any breadth** (`rerenderPlan`, covering fetch, Live-sync start
and a `.urxf` import made with no session up; plus device-follow's reconciles, scoped or full, once their read has
authored at least one key besides the sample rate — one that moved the rate alone takes it into the baseline and
keeps both stacks, taking the rate out of the entry whose move the unit took back or made). A `.urxf` import made during a session is an edit instead: it keeps both stacks and is
one entry of its own, an entry open on either side of it closed as it stands (`PlanHistory.commit`). A side-effect
refetch only takes the keys the device authored into the baseline, keeping the entries already
recorded. A read that refuses a +48V / HI-Z ON — made while it was in
flight, or held back by a live flush and never sent — takes that one edit out instead (`PlanHistory.retract`):
the newest entry carrying each key it took back loses the key when that entry still holds the refused value, an
entry left empty leaves the stack, and the baseline takes the refusal so it is not recorded as an edit of its own.
The reads that drop the stacks anyway
leave nothing for it to find; it is the read that keeps them — the refetch a `sideEffect: "refetch"` write
takes — where the entry would otherwise outlive the refusal. A Fetch or Live-sync start whose read did not land —
cancelled, failed, stopped before its read, or incomplete where only a complete read is taken (a Live-sync
start, and a fetch carrying a model switch) — touches neither the stacks nor the baseline, an entry still
open included. One whose read landed drops and re-takes both even when it changed no value, an entry
still open at that moment included — and does so as the read lands, so an edit made after it, while the
flow is still releasing its link (a fetch) or registering its session (a Live-sync start), opens an entry of
its own that stays undoable.

The depth cap is 100 entries, oldest dropped. The unsaved flag is untouched: undo and redo set it
through the same funnel as any edit, so undoing back to the last-saved state still counts as
modified — the same false positive any round-trip edit already produces.

### The macOS Edit menu

Tauri installs a default macOS menu whenever the app sets none, and its Edit submenu carries
`PredefinedMenuItem::undo` / `::redo`. Those send the AppKit `undo:` selector, which **never reaches the
page**: a click runs WebKit's own text-field undo — on the last edited field, *even after focus
has left it*, re-focusing that field — while the plan's undo does nothing and nothing is reported. Since
the field edits the plan on every keystroke, that silently changed the plan by a path the operator did
not choose. Nothing on the page can intercept or even observe it (muda emits a menu event only for
items the app created), and a predefined item cannot be enabled or disabled at runtime.

So the pair is replaced by app-owned items (`src-tauri/src/lib.rs` `build_menu`, macOS only — no other
platform installs a menu). `Menu::default()` is rebuilt and only those two items are swapped, located by
the predefined items' own text rather than by position; a miss leaves the default menu untouched and
says so on stderr. A click arrives as a menu event the frontend routes into `menuUndo` / `menuRedo`,
which hand a **focused text surface its own undo instead** (`document.execCommand`, deprecated; it is the
route this code takes to WebKit's field undo, which works in WKWebView, a typing burst being one
unit as it is for the chord). That is what makes the menu agree with the chord instead of meaning
something different. The native side reaches the same undo.

Their enabled state and labels are pushed from the frontend (`set_edit_menu_state` /
`set_edit_menu_labels`), so they grey out with the history and follow the app's language — the rest of
that bar is AppKit's and stays in its own wording. The menu is built before the frontend loads, so the
items start disabled and in English until the first push. The accelerators are **shown, not claimed**:
the page receives the chord and the item's key equivalent never fires, so they are set only so
the menu prints the shortcut the operator actually uses. A push failure is logged rather than surfaced —
the menu is a nicety, and a dialog for it would interrupt work it is not part of.

The depth is reported only on a real transition (`notifyDepth`): `note()` fires on every edit, dozens
per drag, and each report crosses the IPC boundary to set a native item's state.

### Keyboard bindings

| Keys | Effect |
| --- | --- |
| `Ctrl/Cmd+Z` | Undo (macOS: also Edit ▸ Undo) |
| `Ctrl/Cmd+Shift+Z`, `Ctrl/Cmd+Y` | Redo (macOS: also Edit ▸ Redo) |
| `Delete`, `Backspace` | Delete the graph's selection (GRAPH view only, and not past a modal) |
| `Escape` | Clear the graph's selection; dismiss a dismissable overlay; close the note editor (not during an IME composition) |
| `Shift` (hold, or latch) | Fine-tuning mode ([above](#node-notes) — `ui/fine.ts`); not a Shift typed into a text field or pressed during an IME composition |
| `Tab` | Reaches the board through one node: the one focus last rested on or last selected, else the first drawn |
| `Enter`, `Space` (a board node focused) | Select that node, as a press does |
| Arrow keys (a board node focused) | Move focus to the next (`→` `↓`) or previous (`←` `↑`) node in the model's order, wrapping at the ends, and pan it into view |

The undo branch runs before the `Delete` / `Escape` handling and applies its own target test, because
that handler's broader "focus is in a field" bail is wrong for the shortcut: a focused range slider or
the model picker owns no undo stack of its own, and bailing there would make `Ctrl+Z` quietly do
nothing right after a slider drag. Conversely a text field, a textarea and a `contenteditable` region
**do** own one, so the shortcut is left to them and `preventDefault` is not called — on
macOS the page receives `Cmd+Z` even with the native Edit menu installed, and calling
`preventDefault` is what suppresses WebKit's own field undo. The listener is registered in the bubble
phase like the rest of that handler, which is what lets the note editor's `stopPropagation` shield an
in-progress note from the shortcut.

**The board from the keyboard.** The board's `<svg>` is a `group` named after the GRAPH view, and each node a
`button` named by its label (the CH SETTING name in device-label mode) whose `aria-pressed` says whether it is
selected. One node at a time carries `tabindex="0"` (a roving tab stop, `syncRovingNode` in `graph.ts`), so the
board is one stop in the page's Tab order however many nodes it draws. No focus listener sits on the `<svg>`
itself — the one that follows the roving node is on its HTML host — because Chromium, and so WebView2, makes an
SVG element carrying a focus listener a stop of its own. The focused node wears the amber ring as an
SVG stroke — a `.focus-ring` rect drawn last in the node, stroked by the stylesheet under `:focus-visible` and
stroke-less in an export — because an outline on an SVG group is not painted in WebKit; a node dimmed as a whole
dims its ring with it, while a badged node's ring sits beside its dimmed body. Focus is carried by node id across
every rebuild of the node layer (`renderNodes`), a single node's (`repaintNode`) and the re-append that raises the
selected node, for as long as the board draws the same plan: in macOS's WKWebView, re-appending
the focused group moves focus to `<body>`, and Tab reaches `<g tabindex="0">` with the OS keyboard-navigation setting
at its default (off). The shelf and the selection bar are rebuilt by the same renders and carry focus the same way, a
chip by the node it restores and Show all and the bar's buttons by their class (`rebuildChrome`); a chip that restores
its node hands focus to the chip that took its place, or to that node when it was the last, and Show all, which closes
the shelf, hands it to the board's tab stop.

**Wiring from the keyboard goes through the Inspector.** A node's Routing section lists its wires, and each one the
board draws is a button that selects it as a press on the wire does (`selectConnection`): focus moves into the wire's
panel, whose delete removes it, and a wire the board does not draw — an end on the shelf, an off send the declutter
toggle hides — stays a plain row. Each of the node's jacks — its input, its output, a channel's Rec Point tap — gets a
picker of the ports a drag from that jack would be taken on (`connectOrigins`, which asks the drag's own
`connectCandidates`), and the choice commits through the drag's own `finishConnect` (`connectTo`), so a source chosen for
an input that takes one source and holds one replaces the wire there, and a linked channel brings its partner onto a USB
output, as the drag does. The
picker keeps the focus across the rebuild the new wire causes (`data-focus-key`, which `inspectorFocusKey` in `main.ts`
reads in place of a control's text).

## Preferences

The toolbar gear opens the Preferences modal (`ui/prefs.ts`), available in every build. It is the
consent-box family (`.prefs-box`, `min(1180px, 100%)`, two columns), and the box itself never
scrolls: it is a fixed column with the title on top and the Close action pinned at the bottom, and
the grid between them is the only scrolling region, so a shrunken window height cannot hide Close
behind a scroll. Every change but the theme's (which the palette restyles in place) rebuilds the
box, and so do a Live sync start or end and a language switch while it is open; the rebuild keeps
the focused control and the grid's scroll offset (`preserveSettingsView` in `ui/dom.ts`, which
Device setup shares). Since every setting applies the moment
it is changed, a press outside the box or Escape dismisses the modal like the MIDI panel and the
licenses modal — the capture-phase wiring all three share lives in `ui/dom.ts` (`wireDismiss`).
Settings persist as one
validated localStorage record (`urx-settings`, `core/settings.ts`,
loaded lazily so the `?reset` clear runs first). Language and theme are the exception: they keep
their own stores (`urx-lang` / `urx-theme`), read before settings load so the first paint
is already localized and themed. Rows whose feature needs the desktop shell
(device scope, update check, firmware warning, computer sleep, recent plans, experimental features — plus the export rows in the demo)
render disabled with a dashed "Desktop app only" tag instead of hiding, so the demo still shows
what the desktop app offers.

- **Language & theme** — the UI language (a dropdown of native names, ready for more languages)
  and the three-way theme mode (auto / dark / light; see Display themes). Both rows sit here rather than
  on the toolbar, which would overflow into a horizontal scrollbar at narrow widths.
- **Device read / write scope** — one bidirectional scope for fetch, write and Live sync: "All
  supported" (default) or "Scene only", which leaves the URX's device-wide settings untouched
  (monitor / phones, the microSD record assigns and Track Count, the streaming delay's frame rate,
  oscillator, sample rate — the set a device scene excludes; see known-issues.md). The boundary is
  System firmware V1.5's, under which a scene keeps the output patches and the STREAMING source, delay
  switch and time, and colour; the firmware before it left those device-wide too. It is deliberately encoded twice:
  `sceneExternal` flags in `control/params.ts` filter the write side at the one `planToCommands`
  chokepoint (so the diff, the live snapshot / flush and the follow notify registration all
  inherit it), and `core/scene-scope.ts` names the same boundary in plan terms for the read / save
  side; a contract test pins the two together. The same chokepoint also collapses a shared device
  address (see "One device address, more than one owner"), and it does so **before** the scope
  filter, so the scene subset stays the full list filtered by ParamName. Reads stay full — a scoped fetch reads every
  parameter (reads are side-effect free) and then restores the kept values
  (`applyDeviceStateScoped` in `main.ts`), and the two reads a live session scopes to a few nodes — a follow
  reconcile and a `sideEffect: "refetch"` read — take the same keep and restore (`applyNodeStateScoped`), since a
  node read there carries scene-external values of its own (the oscillator's assign into STEREO, a MIX or an FX
  channel). The diagnostics (compare / self-test / prepare) always
  run at full scope. A session is built for one scope — its snapshot and its notify registration — so changing
  the scope while one is up ends it and starts it again once its link is given back, and the start reads the unit
  for the new scope. The control holds still while a session holds the link and is not up — while one starts, the
  one a change starts again included — since a starting session's read takes the scope it finds and its snapshot and
  registration the scope they find once the read is done. A scene-only write also skips the sample-rate
  settle: the rate is out of scope, so the device keeps its own clock.
- **Plan-file save scope** — full plan (default) or scene only, applied to file save, the share
  URL and the demo JSON download (see Persistence format below for the document shape and the
  merge-on-load semantic).
- **Application version** — the running version, the launch update-check toggle, and a manual
  "Check now". The outcome lands inline beside the version — the modal stays open, so a "no
  update" answer is seen where it was asked for — and while the check is in flight every
  dismissal locks (Close disables, an outside press and Escape are inert), for the check and its
  confirm only, which the check's request timeout and the operator's answer bound. Every control of
  the two columns is disabled for the same span, "Check now" among them, so no setting changes under
  a panel that is not redrawn, and each one wears the disabled face for it — the buttons, the
  segmented faces and the selects alike, dimmed with a `not-allowed` cursor; a row already locked
  keeps its own dim rather than taking a second one. When the check settles the modal is drawn again — a language switch
  or a live-sync lock that arrived meanwhile lands there — the outcome is written into the fresh row
  and focus returns to "Check now". Only an accepted update closes the modal, since the scrim would hide the download status, and the download runs
  after the lock is released, so a Preferences reopened during it closes as usual.
- **Warnings** — visibility of the untested-firmware confirm and the sample-rate / Ducker-bypass
  warning cards. Display-only: the behavior locks (rate-disabled nodes, the stereo-EQ force-off)
  stay on regardless.
- **Controls** — wheel steps per notch (each detent still snaps to the control's own grid), and
  the fine-tuning entry style (hold Shift, or latch — each press flips the mode).
- **Computer sleep** — hold off the computer's idle sleep, system and display, for as long as
  Live sync is running (off by default; desktop only). The scope is the session, not the app:
  editing a plan does not need the machine awake, and holding the idle screen lock off for every
  launch is a cost no editing session earns. `setLiveUi` drives it, so the toggle, a write
  failure and a link loss all release it, and the OS releases whatever is left when the process
  exits. The OS can also refuse the hold, so while a session is up the preference is stored only
  after `set_keep_awake` (`src-tauri/src/keepawake.rs`) succeeds and a refusal leaves the row
  where it was, explained under it; off-line the toggle only stores.
- **Files & export** — the PNG / PDF raster scale, the export background (active theme or a fixed
  one — the graph re-renders under the target palette just for the export clone and swaps back
  within the same task, so the screen never shows it), and the recent-plans length / clear.
- **Experimental features** — whether the app starts in experimental mode: the device self-test,
  Compare with device, the `.urxf` settings-file import, the SIM view and the Device Center link
  readout (off by default; desktop only). This row is the one way into experimental mode: no launch
  flag turns it on. The page reads the row once, as it starts (`experimentalAtStart` in `main.ts`),
  so a change takes effect at the next start; while the row and the running page differ, a note
  under it asks for a restart — to enable the features, or to disable them. The headless launch
  actions (`--self-test`, `--prepare-modified`) run only at a start with the row on; at a start with
  it off, a launch that asks for one writes nothing and logs
  `[self-test] not started: experimental mode is off. …` (or `[prepare-modified] …`), the log a
  headless run is read from. The status line says the same, naming the flags it did not start, since a
  packaged app forwards no console line; it leads the line, ahead of whatever else the start reports
  (a saved MIDI port that did not open), until the operator first acts on the page after the first-run consent.

## Persistence format

```jsonc
{
  "format": "urx-router-plan",
  "version": 7,
  "modelId": "URX44V",
  "sampleRate": 48000,
  "positions": { "ch1": { "x": 1, "y": 0 } },
  "connections": [
    { "from": "in.micline_1_2:out", "to": "ch1:in", "kind": "source" },
    { "from": "ch1:out", "to": "bus.stereo:in", "kind": "send",
      "params": { "level": 0, "pan": 0, "tap": "post" } },
    { "from": "bus.stereo:out", "to": "out.main:in", "kind": "patch",
      "lanes": { "L": "R", "R": "L" } }
  ],
  "nodeNames": { "ch1": "Lead Vox" },
  "nodeColors": { "ch1": "#4a78c0" },
  "nodeParams": {
    "ch1": { "hpf": true, "hpfFreq": 100 },
    "in.micline_1_2": { "gainL": 32, "phantomL": true }
  },
  "hidden": ["in.micline_3_4", "out.sdrec"],
  "notes": { "ch1": "Lead vox — comp + chorus +2 dB" },
  "noteCollapsed": ["ch1"]
}
```

In a browser, save and load use browser standards (Blob download / file input). The desktop build adds
native save/open dialogs (`tauri-plugin-dialog`) plus a recent-plans list; file IO uses small
app commands (`read_text_file` / `read_binary_file` / `write_text_file` / `write_binary_file`), each
`async` with the `std::fs` work on a worker thread (`spawn_blocking`, like the vd commands) and each
enforcing an extension allowlist (read text: `json`; read binary: `urxf`; write text: `json` / `md`;
write binary: `png` / `pdf`), asked of the name the dialog returned and again of the file it resolves to — a
link named like a plan does not make the file it points at one to read or write.
The shell also decides which paths those commands take at all (`src-tauri/src/fileaccess.rs`). It opens the
open and save dialogs itself (`pick_open_path` / `pick_save_path`) and remembers the path the operator picks; a
file dropped on the main window is remembered the same way; and the recent-plans list is kept by the shell, in
`<app data dir>/recent-plans.json`, rather than in the page's localStorage. A read takes a path
picked or dropped in this run, or one on the recent list. A write takes only a path the save dialog returned in
this run. Any other path is refused with `file-not-granted`, so a script in the page cannot name a file the
operator did not choose. The page may put a path on the recent list only once that path is granted, and may drop
or trim entries freely. The list an earlier version kept in localStorage is handed over once, as the page's
first request at the first start on this version: asking for the list writes the shell's file, so neither a later
request in the same run nor a later start hands anything over. The installed app and a dev build keep the same
file, and an installed version from before the instance lock runs beside a build that takes it ("One running
instance"): a change reads the file, applies itself and writes it back under a lock every process using the
file takes (`recent-plans.lock` beside it), and a read of a path is decided by the list as the file holds it then.
`--reset-storage` removes the shell's list with the rest, under the same lock. Of the dialog plugin, the webview holds only the message dialog.
A write fills a temp file and renames it into place, so a failure leaves the previous file whole. Over an
existing file it goes through to the file the path resolves to — a symlink keeps naming it — and keeps what
was set on it: the mode, on macOS the extended attributes (Finder tags) and the ACL, on Windows the ACL,
attributes and alternate data streams (`ReplaceFileW`). A symlink that points at nothing yet is followed too:
the file it names is created and the link stays a link. A directory the app cannot write fails the save;
nothing is written in place. A file with more than one hard link is replaced the same way: the name saved to
gets the new file, and its other names keep the old contents. Each of these holds on Windows, on NTFS:
an explicit ACE and an alternate data stream outlive an overwrite, a read-only file is refused with `file-denied`
and left whole, a dangling link's target is created with the link left a link, a `.json` link to a `.txt` is
refused on read and write, and a hard-linked file is replaced under the saved name only. The Windows save dialog
refuses a read-only file itself, before the app receives a path, so `file-denied` comes from a path that reached
the write some other way.
`write_binary_file` receives the PNG/PDF bytes as the raw IPC request body — not a JSON number
array — with the destination path in a percent-encoded `x-file-path` request header. The webview
itself runs under a strict CSP (`security.csp` + `devCsp` in `tauri.conf.json`): scripts from
`'self'` only, inline styles allowed,
`blob:` / `data:` images for the export rasterizer and the noise texture, and the Tauri IPC
endpoints in `connect-src` (dev additionally allows the Vite HMR websocket). Everything is
reached via `core/platform.ts` through `window.__TAURI_INTERNALS__.invoke`, so no Tauri npm package
is bundled; when not running under Tauri it falls back to the browser path. A failed save or image
export surfaces as a modal error dialog (`status.saveError` / `status.exportError`); a failed save
keeps the plan dirty. A recent-plans entry whose file no longer loads (moved / deleted /
corrupted) is dropped from the list automatically — keeping it would only reproduce the same
error — and the status line says so; declining the discard confirm attempts nothing and keeps
the entry. The `sampleRate`, `nodeNames`, `nodeColors`, `hidden`, `notes` and
`noteCollapsed` fields are optional (a file without them gets their defaults on load). `version` is the format
the file was written in (`PLAN_VERSION` in `src/core/plan.ts`): a newer one is refused (`planVersionUnsupported`),
an absent or non-numeric one is read as the current format, and an older one is migrated forward on load — a
channel's input stage included, which moves onto the jack or source it was written at
([the input stage](#the-input-stage-on-the-jack-and-the-source)). Loading (`deserialize`) is tolerant of
corrupt input at two levels. A collection that is not the right container at all falls back to its
empty default (`positions` included, symmetrically); within a collection each element is validated on
its own and a non-conforming one is dropped rather than the document refused — a wire that is null,
wrong-typed, carries an unknown `kind`, or carries `lanes` that are not a record naming its L half, its R half
or both, each with `L`, `R` or `M` ([An output's halves held apart](#an-outputs-halves-held-apart)); a node parameter leaf that is not a finite number or a
boolean; a note, name or colour that is not a string (a colour that is a string but not one the
unit has is the load funnel's, which drops it and says so); a hidden / note-collapsed id that is not a
string; a position whose coordinates are not both finite. This keeps garbled values from a hand edit,
a generator or an older build out of the plan, where they would break routing invariants or reach a
formatter that throws on them — a note written as an object would load cleanly and then take the
canvas down on its first paint.

### An FX channel the plan does not describe

`planToCommands` emits an FX channel only when the plan carries an `fxEffect` for it, and **the loader
never leaves one absent**: `fillFactoryParams` completes a document from the model's factory values, so a
channel a document says nothing about reaches the write path carrying that channel's factory effect.
Silence is therefore not a way for a plan to say "leave this channel as the unit has it". A plan that has to
keep the unit's effect carries its values: fetch the plan back, then edit.

What the write costs there is irreversible. An EFFECT TYPE write refills the engine array with that
type's defaults, and selecting the old type back does not bring the old values with it. So the decision
is put in front of the operator instead of being taken by a document's silence:
`app/unauthored-writes.ts` reports the strips a write moves at addresses whose value the operator
did not choose, and the write confirm names them. The join is `planToCommandOrigins`: the emit runs
once over a plan whose node parameters and wire params record their reads, and `rawCommand` — the one seat holding
both a command and the value it carries — writes the key onto the command as it builds it. Carried
there rather than in a table beside it, because the shared-address collapse hands back a COPY of
the command that survives it.

What names a command is the read the emit has not spent: the value is read immediately before the
command carrying it is built, and the cursor is cleared at every build, so nothing can be between
them. A helper that builds several commands and pushes them together — the EQ 1-knob's ON, TYPE and
LEVEL go out as one chain — therefore gives each its own key, which reading the pushes instead does
not. What the command CARRIES need not be what the key holds: the emit inverts (the SSMCS bank's
COMP and EQ send ON as 0), rounds and clamps, and each of those is that key's value going out. A
run of commands sending one value to every linked instance takes the name from the one before it,
matched on the parameter as well as the value — matched on the value alone, a command the emit supplies
itself would take whichever parameter had last been read carrying the same value.

Three answers, not two. A key the plan does not carry names nothing: the emit asks before it decides
whether to send one, then supplies the value itself, and that is nobody's to have chosen — except at a
routing selector, whose value is the wire into its receiver: it names the receiver when that wire is one
the app completed (see "A plan that names no STREAMING source"). A command
carrying no record AT ALL is the third, and reads as a value the note cannot vouch for rather than
as one nobody supplied — the two must not collapse together, or losing track goes out silently.

A key that merely GATES a command — a channel's insert-FX selector, its comp/EQ order — needs no
reading of its own. It owns the value of its own command, on the same node, so a write that is
actually changing the selector already names the strip through it; one that is not leaves an
engine parameter the operator dialled in as theirs. `plan_tool.py` says the same thing a step
earlier, to the author of a generated plan.

`command-origin.contract.test.ts` is what says the record is true, and it measures rather than
restates: every leaf of a factory-filled plan is moved — one at a time, both ways and out
altogether — and the addresses whose value follows it are that leaf's. A command named with a key
must be one that key really moves, and one called the emit's own must be a command no leaf moves at
all. It runs on both comp/EQ orders, since the factory one emits no SSMCS and no row of it would
otherwise reach an inverting encoder.

Once the section is present the whole channel is authored — **there is no partial FX write**. The
selector goes out whether or not the document names a type (an absent one resolves to the channel's
factory type), and every parameter slot goes with it at that type's defaults, because a type write would
refill the slots the plan left out anyway. So a section naming a single parameter resets the effect
exactly as a document naming a type does, and omitting only `fxEffect.params` preserves nothing.

**The panel and the wire agree on a document the loader completed.** `inspector.ts` reads an absent
`fxEffect` as `{}` and draws the resolved type, and the tuning screen each descriptor's own
default; the fill puts those same values into the plan, so the row and the command carry one number. Aligning the *emit* to
the panel is the other way to close that gap and it is the destructive one, which is why the plan is completed at the LOAD, where the operator can be told what it means.
Where the fill does not run the two still diverge: a node a device read could not answer for stays sparse
on purpose, and the Inspector's own stand-in for an absent value is not always the model's factory one.

### A plan that names no STREAMING source

STREAMING's source list on the unit offers STEREO, MIX 1 and MIX 2 and no None, so the app gives every plan
exactly one STREAMING wire (device-model.md §4). **A document that names none is completed at the load**
with the factory STEREO → STREAMING (`requiredSourceProblems` / `applyRequiredSources`), and the status line
says so ahead of the load's own message, since the next write sends a selection the document did not name.
Any wire into STREAMING counts, whatever kind it is stored under — the install restates the kind from the
rule table — while one the sanitiser dropped does not. A scene-scoped document carries the source, which a
scene keeps. One saved before the boundary moved (a document of version 5 or earlier) leaves the source out by
design: opened over a plan of the same model it keeps that plan's source, as it keeps every value outside
the scene it was cut along, and over another model it is completed like any other. `emptyPlan` carries the same wire, so a plan
built from nothing — a new plan, a model switch, the self-test's capture — starts with it.

The wire the load adds is recorded as the fill's: `default`, under the wire's own contest name
(`connectionContestKey`, the name an edit or a device read records a wire under). A routing command carries
no parameter key — its value is the wire into its receiver — so this record is how the write confirm names
STREAMING when the write moves the unit onto the source the load supplied (`app/unauthored-writes.ts`). It
is the one routing selector the confirm names: every other wire is on the board as the operator drew, loaded
or read it. A scene-scoped document from before the boundary moved, which carries the plan's source over, carries the record with it.

**A device read takes what the unit holds, and says what it could not take.** NONE at STREAMING's source is
a state the unit's own list does not offer and a software write does reach, and the read reflects it as no
wire in its own view and names it
(`ReadbackResult.unsourced`). A Fetch or a Live-sync start then gives the plan STEREO in its place
(`supplyRequiredSources`), records it `default` as the load's completion is recorded, and leads the status
line with a note saying the unit's STREAMING was on a state its source list does not offer. The read's own
view keeps the unit's state, so the snapshot a Live session starts from holds no value there; the start sends
nothing, the unit stays on NONE, and the flush the operator's next edit starts carries STEREO with it; Device → Write moves the unit onto it, and its confirm names STREAMING. A
Live-sync start that fails after its read keeps the completion with the rest of the read's values, and the note
stays on the status line beside the dialog that reports the failure. A
decoded source that list does not offer — a channel's slot — is not taken at all: the plan's own wire stays,
STREAMING is read as incomplete (`ReadbackResult.sourceUnread`, and the node in `unreadNodes`), so a Fetch
reports a partial read and Live sync does not start.

A follow read and a `.urxf` import that find NONE leave the plan with no STREAMING wire; an undo or redo that
would remove it — undoing a source drawn onto such a plan, or replaying an entry after a device read has
moved STREAMING's source under it — is held back instead (`undoWireShape`). The emit then sends nothing to that selector (it never sends NONE there)
and registers the address as a follow-only one (`planToFollowOnlyAddrs`). The unit announces a source picked
on its own panel at that address, one notify per half, as it announces a write there,
so that source reaches the plan through the registration.

### A value the write path normalised

A normalised write leaves the plan naming a setting the unit is not at: the write path sends the value
the control admits, the unit takes it, and the plan still holds the raw it was given. `comparePlan`
cannot report the difference, because it compares the normalised value too and finds the device agreeing.
The load path repairs a document, so the way one arrives is a device read: a Flex12GEQ band gain off the
0.5 dB steps, or outside its side's Limit, which the control package's read takes as the unit holds it. The
plan is not brought onto the value the write sent, and no line reports it.

What a converge does keep from its own reads is narrower: `ConvergeResult.held` (`control/client.ts`), the value
the unit holds where the plan's value has two forms, which Live sync records after the converge ("A value the unit
holds between the package's steps" above). It is kept CURRENT rather than rebuilt at the end of each round: every
read writes it as it goes — an address read at the plan's value goes in, one read at any other value comes out,
and one whose read fails stays as its last successful read left it — and every send that LANDS takes the address
it just overwrote back out — every address, when what landed is a `sideEffect` head, since which values such a
write moves is what this loop settles by re-reading rather than something the catalogue enumerates. What
invalidates is the send RESOLVING and not the round: a command the broker declined moved nothing, and neither did
one a cancel stopped before it went out, so what an earlier read established about every other address still
holds. Invalidating on the round being PLANNED instead would discard what a read found every time a later round's
side-effect head is refused.

**Only an explicit refusal says a write did not land.** The transport SENDS a write and then waits, so by
the time anything can go wrong with the answer the request is already on the wire. `SendOutcome.result`
carries the three-way: `accepted` (the broker answered 200), `refused` (it answered with another code —
the one failure that says the write was turned down), and `unknown` (no answer came, the link failed
while waiting for one, or the answer carried no usable code at all — a timeout, a device-lost push
mid-write, a closed link, a malformed reply). An `unknown` invalidates
exactly as an acceptance does, a side-effect head's taking every address with it, because the write may
have landed and its resets with it. The test is a single opt-out on the refusal's own code rather than a
list of the failures that are not it, so a code raised tomorrow leaves the write's fate unknown rather
than being trusted by omission. A round whose **send fails** re-reads nothing, which says nothing about the addresses no write in it
moved — what an earlier round read stays.

A value is **rewritten** rather than dropped in the loader, after validation, whose repairs are listed under `plan-validate.ts` in "Source layout". Among
them, an FX value outside what the app can write is bounded, and one there is nothing to bound is dropped: a
leaf that is not a finite number (so the selected type's own default applies rather than one type's guessed
in), a `type` no menu offers, and an `fxEffect` or `params` that is not an object. That last pair is why this
repair reaches past the leaves — the
sanitiser above keeps a boolean and a non-empty object under any key, so an unreadable effect object loads
and every reader below reads it as absent, and a truthy one is worse still, since the write path then sends
that channel's factory defaults over whatever the unit holds. Both actions are reported (`plan-validate.ts`), in
two sentences rather than one count. The same step drops a node-param value whose kind is not the factory
value's at its path, bounds every node-param leaf the write bounds to the value the write sends, by the rule
the write bounds it by (`nodeLeafRules` / `admitLeaf` in `translate.ts`), and bounds two keys of a jack whose
HI-Z is on — +48V to off and A.Gain to +40 dB (`input-lock.ts`) — counting each with the dropped or bounded FX
values. The same step rewrites a document's names and notes (`documentTextProblems`), and says so: a **node
name** is cut to **8 characters**, which is what the unit's own CH SETTING name screen takes (`ch 1xxxx`). Dropping
would lose a name for being long, and keeping one the unit could not have produced puts a label on
the canvas that runs across its neighbouring nodes. Nothing else in the stack enforces it: the control
link takes a longer name and reads it back unchanged, and the settings
file's 64-byte NUL-padded element is the container rather than the limit — reading that width as the
limit would be a mistake. The name is also the one plan string the unit is sent as a string
(`planToNameWrites`: the SSMCS Sweet Spot Data preset rides the same path, but the plan holds it as a numeric index,
and an enum string such as a send's `tap` goes out as a number). The numeric leaves have `boundRaw` and a string has
no bound of its own, so the cut is applied again at the emit site: a name reaches the plan from a device read and from a rename made on
the unit itself, neither of which passes this funnel. Notes are the app's own and stay unbounded, and a
colour is one of the unit's palette values. Before the cut, a document's names and notes lose every code
point XML 1.0 refuses (`stripXmlInvalid`): an image export serializes both into an SVG, and one such
character fails the whole export. A name read from the unit is not cleaned that way
(`normalizeDocumentName` against `normalizeNodeName`), so no write rewrites the unit's own name for it,
and the rasterizer removes the same code points from the serialized markup (`rasterizeSvg`), which is what
covers a name that reaches the board from the unit.

The cut carries a second rule, and the order between them is load-bearing: **trailing whitespace is
stripped after the cut**, never before. A leading space is kept — the unit right-aligns the numbers
in its stereo pair labels, so the factory name really is ` 5/ 6`, and stripping both ends would write
the shortened form back on the next sync. Trailing is stripped because the unit does not treat it as
padding: a name written with a trailing space is stored and read
back with it, while every path that reads a name into the plan trims one off. A plan holding one is
therefore never equal to what the device answers, and the name is re-sent on every sync — forever,
and invisibly, since the two render identically and each round reports one write that then succeeds.
Stripping after the cut is what stops the cut from creating one: a name whose eighth character is a
space has nothing to trim before the cut and ends on that space after it.

A scene-scoped save (Preferences > Plan files) additionally writes `"scope": "scene"`, omits
`sampleRate`, and strips the scene-external state (the monitor / oscillator node params, the
streaming delay's frame rate, the recorder's Track Count, and every record / monitor-source /
OSC-assign wire). Loading such a document keeps the current plan's values for that state when the
model matches — the same semantic as a scene recall on the unit.

The boundary a scene-scoped document was cut along is told by its `version`, and a load keeps values
along the same one. From version 6 it is the unit's own since System firmware V1.5. A scene-scoped
document of version 5 or earlier was saved along the boundary before it, where the output patches
and the STREAMING source, whole delay block and colour were outside the scene as well: it carries
none of them, and opened along today's boundary their absence would read as the document's own — no
output patched — and the next write would unpatch the unit. It is opened along the earlier boundary
instead, and keeps the current plan's values for them, as it did when it was saved. Version 6 exists
for the other direction: a version-5 build opens a scene-scoped document by keeping its own plan's
patches and dropping the document's, with nothing said, so a file written here is refused there.

## Opening files: drag & drop, and settings files

A file can be dropped onto the window instead of going through File > Open (`ui/dropzone.ts`).
There are two delivery paths, because the desktop shell intercepts drops before the webview sees
them:

| | Desktop (Tauri) | Browser / demo |
| --- | --- | --- |
| Events | `tauri://drag-enter` / `-leave` / `-drop` via `platform.listenEvent` | DOM `dragenter` / `dragover` / `dragleave` / `drop` |
| Payload | real file paths | `File` objects, no path |
| Consequence | a dropped plan joins the recent list, exactly as if opened from the dialog | no recent-list entry (there is no path to record) |

The DOM handlers are registered only outside Tauri, so a drop is never handled twice. On desktop the
shell raises the three drag events for the window a file is dragged onto, and the main window takes
only the ones raised for itself: a file dropped onto the MIDI control window shows no overlay and
opens nothing. Both paths
funnel into the same check: the extension has to be one the build accepts, and exactly one file may
be dropped — a multi-file drop is refused rather than resolved by guessing which one was meant.
A refused drop reports on the status line (a routine "not that file"); a dropped plan that fails to
parse raises the same modal File > Open would.

`listenEvent` drives the event plugin directly through
`window.__TAURI_INTERNALS__.transformCallback` + `plugin:event|listen`, keeping the frontend free of
npm runtime dependencies like the dialog / updater calls. Its scope is what selects the window: the
default `"any"` registers for every emitter (the Edit menu's event), while the drop zone's `"window"`
names the page's own window — the label the shell writes into `__TAURI_INTERNALS__.metadata` — as the
target, and a page with no such label is refused that registration rather than widened to every
window.

### Settings file (`.urxf`) import — experimental

The unit writes its own settings to microSD from SETUP > SAVE. That file carries **the same
parameter space as the vd broker**, so importing it needs no second device→plan inverse: `core/control/urxf.ts`
parses the file and exposes one chunk as a `ParamSource`, and `readback.ts` runs its existing
`applyDeviceState` logic against that source instead of the live device (`applySourceState`). The
source travels as a parameter: the pass and each reading helper bind their own `vdGet` / `vdGetStr`
from it, so a device follow reconcile and a file import cannot read each other's source and need no
guard against overlapping. While a session is up an import is an edit like any other: its confirm says the
imported settings go to the unit, the values land in the plan through `markChanged`, the session's next flush
writes them, and the import is one undo step. The nodes the file does not carry hold what the session read from
the unit, so none is flagged as unread, while the status line still counts them. A file that changes how the unit
is clocked is asked about before
anything is imported (`confirmImportClock`), and imports nothing when the operator declines or the microSD recorder
holds a file. A rate the file changes with Follow USB left as it is gets the confirm a rate chosen in the app gets —
with Follow USB on as well, where the unit goes back to the rate it was running after the write; a file that turns Follow
USB on gets the confirm the toolbar's FOLLOW USB gives, refused as well while the recorder holds a file; one that
turns it off is asked about its rate where that differs, and about turning Follow USB off where it does not. The
file's Follow USB is written before the rest, so the rate the session then writes lands on a unit clocked the way
the file says. Under the Scene only device scope both are outside the session: nothing is asked, the file's rate is
not taken, and the status line says the rate stayed. The recorder's Track Count stays the unit's in either scope, since
nothing writes it. What stays the unit's is answered with the plan's own value before anything is applied
(`sessionImportSource`), once the file's own value has been read, so a value the file carries wrong or not at all is
reported as it is outside a session, and the import moves none of it: a rate the file would lower the Track Count with is never set
on the plan, and under a rate the import takes, the count is what that rate leaves of the unit's. The import is refused
while any other device action holds the link (a Live sync still connecting holds it with no session up yet), and
asks again once its confirms are answered, going ahead only in the state the confirm asked about, since the
window keeps running behind them.

**The SSMCS compressor's internal Threshold and Makeup** — values no screen of the unit shows, which the Morphing
position and the Sweet Spot Data preset recompute — come off a file through the same read as off the unit. Each is
defined once (`SSMCS_INTERNAL_SETTINGS` in `control/translate.ts`), and its read, its write and the bound the load
applies to a document are all built from that definition, so a file needs no reader of its own for them. A value
outside the setting's value set fails that channel's read, from a file and from the unit alike, rather than reaching
the plan. The reads that compare the unit with a plan or keep its value for a restore — a write's check, Compare with
device, the self-test's restore — fail on it the same way (`readAddressOf` in `control/client.ts`), so no difference,
re-send or restore is built from it. The write refuses the same values, and a document holding one is bounded on load
like every other leaf the write bounds.

Format notes that shape the reader:

- **Endianness alternates by level.** Record headers and the F descriptor records are big-endian;
  block headers and every value in the D block are little-endian.
- **D is a frameless concatenation** walked only with its own F table. `Σ(elemSize × count) == D
  length` and `record bytes == F length` are the file's only integrity checks, so both are asserted. A
  descriptor with an element size of 0 is refused: it spans no bytes whatever its count says, so it would
  pass both checks while turning one descriptor into up to 65535 values.
- **Branch on `typecode`, never on element size** — a 4-byte unsigned bitmask and a 4-byte ASCII
  field are the same width, and reading either by width alone gives a wrong value silently.
- **An x axis is stored flattened onto consecutive ids** (id + band), folded back into an `(id, x)`
  address by the parameter source.
- **A chunk may declare more bytes than its two blocks fill.** The unit can write a SCENE chunk whose
  declared length runs past its D block, the rest holding no parameters, so the reader reads F and D and
  steps over the rest. Blocks that run past the declared length are still refused. The chunk lengths then
  no longer pin where the record chain ends, so a file whose chain never reaches the `#END` record is
  refused as truncated.

Two things a settings file cannot supply, both stated in the import confirm:

- **The model.** The header reads `URX` for every variant, so the values land on the model currently
  selected and the operator vouches for the match.
- **The editing layer.** No parameter holds positions, hidden nodes, or notes, so those are kept as
  they are rather than reset. (Scene names are the same kind of gap in reverse: they exist only in
  the file scaffolding, with no parameter behind them.)

One parameter — the oscillator's ON state — has no descriptor in the format at all: the unit
does not persist it and loads with it off. So the source supplies off rather than failing on it,
and a clean file imports with no failures and no unread nodes. This is a whitelisted gap; anything
else genuinely absent surfaces as a read failure.

A file written before System firmware 1.5 carries no GEQ Limit for STEREO and the MIX buses, the
firmware that wrote it having none. A URX44V on 1.5 that loads such a file keeps the Limit it holds
(the URX44 is taken to do the same, unconfirmed; the URX22 has no microSD to load a file from), so
the source reports those Limits as kept (`ParamSource.keeps`) and the import keeps the plan's; the rest
of the GEQ — the EQ Type, [GEQ], GEQ Link and the bands — comes from the file. A file written on 1.5
carries the Limits, and they are read like any other parameter.

Import is gated behind experimental mode (File > Import settings file, and `.urxf` in the drop
target's accept list), and is **read-only**: writing a settings file back is not implemented, because
whether loading a file with fewer scene chunks erases the unit's scene memory is untested on
hardware. Reading the bytes uses `read_binary_file` (extension allowlist `urxf`), which returns them
as the raw IPC response body rather than a JSON number array.

## Build and distribution

Installers are produced by `pnpm tauri build`, which embeds `frontendDist`
(`../dist`) into the binary. A plain `cargo build` artifact instead reads
`devUrl` and shows a blank window without the dev server (always verify with
`tauri build`). The app version has a single source: `src-tauri/tauri.conf.json` sets `version`
to `"../package.json"`, so Tauri reads it from the root `package.json` at build time. `Cargo.toml`'s
version is pinned at `0.0.0` because the crate is never published, so a version bump touches
`package.json` alone.

| Platform | Output | Notes |
| --- | --- | --- |
| macOS (Apple silicon) | `.dmg` + `.app` (`src-tauri/target/release/bundle/`) | arm64 only; a local build is ad-hoc signed (Gatekeeper warning) — CI release builds are Developer ID signed and notarized (see below) |
| Windows | `.exe` (NSIS) | built on a Windows host or in CI; cross-compiling from macOS is unsupported |

Windows ships NSIS only; no MSI (WiX) is built. WiX points the Start Menu shortcut's icon at
`%WINDIR%\Installer\{ProductCode}\ProductIcon`, and the ProductCode is regenerated on every build while the
major upgrade deletes the old ProductCode's cache — so every update leaves a pinned taskbar shortcut aimed at
a path that no longer exists, which the shell draws as a blank icon. An NSIS shortcut targets
`$INSTDIR\urx-router.exe` directly and takes its icon from that executable, and an update leaves it where it is:
under `/UPDATE` the uninstaller skips its unpin-and-delete block and the installer skips recreating the
shortcut, while the install directory is restored from the previous install (tauri-bundler's NSIS template,
`installer.nsi` and the includes it pulls in: the block in `Section Uninstall` that runs only when
`$UpdateMode <> 1`, the return on `$UpdateMode = 1` in `Function CreateOrUpdateStartMenuShortcut`, and
`Function RestorePreviousInstallLocation`, which `.onInit` calls). The path a pinned shortcut points at is the one the update
rewrites in place, so it cannot happen. An existing MSI install is detected by the NSIS
installer (matching `DisplayName` + `Publisher`) and uninstalled first — this runs even under the updater's
passive mode — but the install location moves to `%LOCALAPPDATA%\URX Router`, so that one migration prompts
for the MSI uninstall and elevation, and an existing pin has to be re-pinned. A copy installed from the
MSI gets there through its own updater, which was checked once on Windows with a copy installed from an
MSI release: the updater asks `latest.json` for a
`windows-x86_64-msi` entry first and falls back to `windows-x86_64`, and a release that builds NSIS only
publishes the setup.exe under that unsuffixed key. For the same reason the updater's `installMode` is never
`quiet`: a silent run skips the installer's pages, and the MSI uninstall is done from one of them.

`bundle.windows.nsis.languages` carries English + Japanese, and the installer **picks one from the OS
language** (falling back to the first entry, English). The language selector (`displayLanguageSelector`) is
deliberately off: it is `MUI_LANGDLL_DISPLAY` in `.onInit`, which — unlike a page — is not skipped in passive
mode, so it would pop a dialog mid-auto-update. The `LICENSE.txt` on the agreement page stays English.

Releases are automated by `.github/workflows/release.yml`. Pushing a `vX.Y.Z`
tag — or, for a prerelease, `vX.Y.Z-` followed by `alpha`, `beta` or `rc` and then
digits and dots only (`v1.9.0-rc1`, `v1.9.0-rc.2`; **not** `v1.9.0-rc-2`) — runs
nine jobs: `check-tag` validates the tag and fails the run on one outside those
forms, `licenses`
generates the bundled notice once (see "Third-party licenses" below),
`compile-macos` (`macos-26`) and `compile-windows` (`windows-latest`) build each platform's binary,
`build-macos` and `build-windows` package that binary with
[`tauri-action`](https://github.com/tauri-apps/tauri-action) and keep the signed
bundles as job artifacts, `create-release` — once both of them have succeeded — opens a
**draft** GitHub Release and attaches every bundle and the updater manifest to it,
`verify-draft` reads the assembled draft and fails the run
when its updater manifest is not releasable (below), and `release-gate` fails the
run when a tag ends without them. One job per platform rather than a matrix, for the reason
"What a merge waits for" gives: a platform whose job never got a runner is then its own `cancelled`
result, which `release-gate` fails on. The draft is left for manual review before publishing. A
manual `workflow_dispatch` run on a branch builds without creating a release, uploading the
bundles as job artifacts only (to verify the packaging pipeline); one on a release tag is a
release, exactly like the dispatch `tag-release.yml` makes.

**The draft is created only once both platforms have built.** A published release takes no
file afterwards — the repository has immutable releases on, so a published release's assets
can be neither added nor replaced — and the updater reads the `latest.json` of the release
marked Latest. A draft that existed while a build job was still waiting for a runner could be
published holding one platform, and that platform would then have no entry in the manifest,
which no re-run could add. So `create-release` needs both build jobs, and its condition
carries no status check function: a build that failed, was cancelled or never got a runner
leaves no draft at all. It holds no secret and runs `scripts/assemble-release-draft.mjs` alone,
which checks the manifest the bundles make with the verifier `verify-draft` uses before it
writes anything, then creates the draft — or takes the one an earlier attempt of the same run
left, replacing the files it already holds — attaches the bundles, and attaches `latest.json`
last. It names the assets and writes the manifest exactly as `tauri-action` does when it
uploads to a release itself, so an installed client reads the release as it read the earlier
ones (`scripts/assemble-release-draft.test.mjs` rebuilds the genuine v2.2.0 manifest from the
sample beside it, byte for byte), and it refuses a tag that already has a published release.
Until `latest.json` is attached the draft is titled `vX.Y.Z (incomplete)`, and it takes the tag
as its title only after that: a run stopped part-way — a timeout, a failed call, a cancel —
leaves a draft that says it is not whole, and a re-run takes that draft and finishes it. A draft
is published only once its title is the tag and the run has finished green. `pnpm test release-secrets` holds the
arrangement.

`verify-draft` reads the draft the build just assembled and refuses it when its updater
manifest is not releasable: latest.json's version and every signature's trusted-comment
version must agree with the tag, and each signature must be authentic under the public key
in `src-tauri/tauri.conf.json`. It verifies the global signature — minisign's second
signature, over the trusted comment that carries the version — with Node's own Ed25519, so
it needs no bundle download; the file signature over each bundle is the client's to check.
It also refuses a signature that is not structurally what the client parses — a 74-byte file
signature, a known algorithm, a trusted-comment prefix — so it rejects at the same point the
client does. It also asks for every entry the two build jobs produce (`--platforms`, which the job
names beside them): two builds that both succeeded can still leave one system's entry out, and
the updater then offers that system nothing while every entry that is there verifies.
`create-release` runs the same checks before it writes the draft; this job reads back what the
draft actually holds. A
draft whose two versions disagree is one every installed client refuses, so this is the
check a person once did by hand before publishing, now a red run
(`scripts/verify-release-draft.mjs`, pinned by `scripts/verify-release-draft.test.mjs`
against the genuine v1.18.2 manifest beside it). The same check by hand is
`pnpm verify:release-draft --tag <vX.Y.Z> --latest <path to latest.json> [--platforms <name,name,…>]`,
run in a checkout whose `package.json` holds the tag's version. The job holds `contents: write` only
because GitHub hides a draft from a read-only token; it holds no signing secret and runs no
build code. A release pull request therefore carries no manual draft-verification assumption.

Those forms are decided in one file, `scripts/release-tag-shape.sh`. `check-tag`
runs it on the tag it was given, and `.github/workflows/tag-release.yml` — which
turns a merged version bump into that tag — runs it **before** pushing anything.
So a version the release path would decline is refused while it is still text in
`package.json`, rather than after it has become a tag a published release could
point at and which therefore cannot be moved.

**The macOS platform version the binary records is stated in `src-tauri/.cargo/config.toml` rather
than taken from the build machine.** A `-platform_version` link argument there sets both halves of
`LC_BUILD_VERSION` — the deployment floor and the SDK version — and cargo applies it to the release
build and to `pnpm tauri dev` alike, so the two agree whatever Xcode each ran under; what the SDK half
decides is in "Display themes". `RUSTFLAGS` in the environment REPLACES that table rather than adding
to it, which would drop the argument with no other symptom than a build that succeeds, so `build-macos`
reads the values back off the packaged binary (`scripts/check-macho-platform.mjs`) and fails the
run when they disagree with the file. `pnpm check:platform <binary>` is the same check by hand. On a
runner whose own SDK equals the declared version that read-back cannot tell a dropped argument from a
kept one — the binary records the same numbers either way — so the check that can is `pnpm test
macho-platform`, which reads the repository's config on every pull request.

What the runner image still decides is which SDK the binary actually links against, and `macos-26`
is the one that agrees with the declared version, so the recorded value describes the build that
took place rather than only what the file asked for. `post-merge.yml`'s `warm-cache` matrix and
`ci.yml`'s `rust` matrix name the same image — the first so the cache a release restores describes the
build it is about to do, the second so a pull request compiles the crate under the release's SDK.
The workflow headers carry the runner-image retirement behind that choice.

The compile jobs restore their Rust cache read-only: a run can restore caches from its own ref or the
default branch only, and every tag is its own scope, so a cache saved during a release is unreachable
from the next one. `post-merge.yml`'s `warm-cache` job fills it — and the platform pnpm caches — by
building the same targets on `main` instead, which is what keeps a release from recompiling the whole
dependency tree. Both sides pass the same rust-cache `shared-key`, which the action otherwise derives
from the job name; it is a per-entry `cacheKey` in the two matrices, `release-tauri` on macOS and
`release` on Windows. On macOS the warm build goes through the same Tauri CLI the release does
(`pnpm tauri build --no-bundle`): the CLI exports `MACOSX_DEPLOYMENT_TARGET` from
`bundle.macOS.minimumSystemVersion`, and the build scripts of `objc2`, `objc2-exception-helper` and `ring`
rerun when it changes. A release-shaped `tauri build` after a plain `cargo build --release` therefore
recompiles those crates and everything that depends on them, and after `pnpm tauri build --no-bundle` it
recompiles `urx-router` alone. That build fills a key of its own because rust-cache saves nothing after a restore
that matched its key exactly, and the full key moves only with the lockfile, the manifests, the
toolchain or the `CARGO*` / `RUST*` environment. Under the key a plain `cargo build` fills, the post-merge
run restores that cache with a full match and saves nothing, so a release restoring the same key still
recompiles those crates on macOS.

A release forwards the macOS signing secrets (`MACOS_SIGNING_CERT` / `MACOS_SIGNING_CERT_PASSWORD`), the
notarization secrets (`MACOS_NOTARIZATION_USERNAME` / `MACOS_NOTARIZATION_PASSWORD` /
`MACOS_NOTARIZATION_TEAM_ID`) and the updater key to `tauri-action`. No signing identity is passed: the
Tauri CLI imports the certificate and signs with the identity it carries. The secret names are shared with
the author's other repos for reuse.
All of them are kept in the `release` environment, whose deployment rule admits `v*` tags alone, so a
run on a branch cannot read them whatever its copy of `release.yml` names. The build jobs run on a
release tag alone and name `release`. A dispatch on a branch is packaged by `package-macos` and
`package-windows` instead: jobs whose token can read the repository and nothing more (an action reaches
its job's token through `github.token` whether or not a step hands it over), which name no environment
and hold no secret. They bundle the compile jobs' binaries unsigned, with `bundle.createUpdaterArtifacts`
turned off by the merge patch `src-tauri/tauri.packaging-check.conf.json`, since the Tauri CLI refuses to
bundle the updater artifacts without the updater key. They set no Apple variable at all: one set to an
empty value makes the CLI import an empty certificate.
Those secrets reach `build-macos`'s `tauri-action` step alone, and the updater key that step and
`build-windows`'s, which signs no macOS bundle and so is handed none of the Apple material; no
third-party build code runs in those jobs. The frontend build and the Rust compile — every crate's build
script and procedural macro among them — run in the compile jobs, which hold no secret and hand their
platform's build job nothing but the binary, as an artifact. A build job starts on a VM of its own, so
nothing a compile job writes to its workspace, its install or its environment reaches it: its checkout leaves no token in the git
configuration, it restores no cache, it installs the dependencies with their install scripts off, and
it starts `tauri-action` through `scripts/tauri-bundle.mjs`, which turns the `tauri build` the action
runs into `tauri bundle` — packaging, signing and notarizing that binary without compiling anything
or running `beforeBuildCommand`. Only `create-release` and `verify-draft` can write to the
repository contents: the build jobs, which hold the signing material, hand their bundles on as
artifacts with a token that can only read, and `create-release`, which writes the release, holds
no secret and runs no build code (`verify-draft` holds that permission only to read the draft, which
GitHub hides from a read-only token; it holds no secret and runs no build code). `pnpm test
release-secrets` holds the arrangement.
The Windows console window is already suppressed in release builds by
`windows_subsystem = "windows"` in `src-tauri/src/main.rs` (it appears in dev /
`cargo build`).

Across all workflows, third-party actions are pinned to full commit SHAs with a version comment
(`uses: owner/repo@<sha> # vX.Y.Z`), so a moved or compromised upstream tag cannot change what runs
in CI. Dependabot's `github-actions` ecosystem (`.github/dependabot.yml`) bumps the pin and the
comment together. `dtolnay/rust-toolchain` is the exception: it has no version tags and its channel
branches are force-pushed, so it is pinned to an append-only `master` commit with the channel passed
as an explicit `toolchain:` input. Its comment names the branch (`# master`) rather than a version, and
Dependabot moves the pin to that branch's current tip; that update merges on its own (below).

Dependabot groups the dependencies that depend on one another: patch and minor updates of `tauri`,
`tauri-build` and the `tauri-plugin-*` crates arrive together in one pull request, and so do those of `serde`
and `serde_json`, and those of `vitest` and the `@vitest/*` packages (the `groups` in `.github/dependabot.yml`,
which say why). A major update is outside the groups. `@playwright/test` and the image the Ubuntu E2E jobs run
in arrive together as well, across the npm and docker ecosystems (the `playwright` group under
`multi-ecosystem-groups`), since CI fails while the two name different Playwright versions. For a crate it is a pull request of its own; for vitest
Dependabot reports a major as not possible and opens nothing, and while a newer major exists it offers none of
the current major's updates either, so vitest moves to a new major by hand. Neither half of the `playwright`
group has a cooldown, so that a new Playwright version and its image are offered on the same run. A cooldown
could not hold the docker half in any case: Dependabot reads an image's publication date from Docker Hub alone,
and the image is on `mcr.microsoft.com`. A run that falls after the npm release and before the image is
published offers the npm half alone, and CI fails on it. A new digest under the same tag is offered on the next
daily run.

A Dependabot pull request in which every updated dependency is a semver patch or a semver minor update
merges on its own, except for a minor update of a cargo crate below 1.0: Cargo treats a 0.x minor as
incompatible, while Dependabot labels it semver-minor. The exception is cargo's alone; a minor update of
an npm package below 1.0, such as esbuild, merges on its own like any other. So does an update of the
`vendor/urx-lcd-sim` submodule, which `.github/dependabot.yml` moves to the newest commit of urx-lcd-sim's
default branch with no cooldown: the update is a commit, and fetch-metadata gives it no semver type.
The `vendor/urx-device` submodule is the exception: it moves only to a published release, in an adoption pull
request a person or a Claude session opens, so `.github/dependabot.yml` ignores it and the workflow never enables auto-merge for it.
The `dtolnay/rust-toolchain` pin merges on its own as well: its update is a commit of the action's `master`
branch, and fetch-metadata gives it no semver type. The exception is that action's alone, and holds only while
the update carries no type; a versioned update of it is judged like any other.
`.github/workflows/dependabot-auto-merge.yml` reads each updated dependency with
`dependabot/fetch-metadata` and, when all of them qualify and the pull request is one commit — the head,
written by `dependabot[bot]`, committed by GitHub (web-flow) and with a verified signature, since the
action reads the first commit alone and an amend keeps the author —
enables auto-merge (merge commit) pinned to the head commit it read; otherwise — a major update, an update
with no version (a commit SHA) outside a submodule and the `dtolnay/rust-toolchain` pin, metadata it cannot read, a run in
which fetch-metadata fails (its check still passes, so a person can merge the pull request), or any other
commit history — it turns off an auto-merge an earlier head enabled, since a push leaves auto-merge
on and a rebase or an added commit can change what the update is. A run whose head is no longer the head
of the pull request changes nothing, and the runs for one pull request run one at a time, up to 100 of them waiting (`queue: max`; one that arrives while 100 wait is cancelled). Each call
the step makes through the GitHub CLI is made up to three times, ten seconds apart, and the step fails
when the third attempt fails: a failed run leaves a required check red, and the pull request then waits
for a person to re-run the job. Before each attempt to turn auto-merge off the step reads the head and
auto-merge again, so an attempt made after a wait leaves a newer head, and an auto-merge already off,
alone. Its
job reports `auto-merge`, one of the status checks the ruleset requires, so a Dependabot pull request does
not merge before the run for its head commit has decided; any other update stays open for a person to
merge. `pnpm test dependabot-auto-merge` runs the workflow's decision against each of
those kinds, and against a call that fails. A merge made by
auto-merge is attributed to `GITHUB_TOKEN`, and a push made with that token starts no workflow: `ci.yml`,
`docs.yml` and `post-merge.yml` do not run on that merge commit — the license gate and the cache warm
included — and the next merge's runs cover the tree that contains it. `tag-release.yml` starts from
`ci.yml` finishing on main, so it does not run either, and a Dependabot pull request does not move the
`version` it compares.

### Pull-request checks

CI is the workflows under `.github/workflows/`:

- PRs run build + e2e typecheck (`pnpm typecheck:e2e`) + the race harness's skip ledger
  (`pnpm check:skips`) + unit tests + **the ordinary E2E suite** + **`cargo test`** (only where the pull
  request changes an input of the Rust jobs, below). `windows-latest`
  runs three of its own, one job each: `cargo test`, the `scripts/` half of the unit tests, and the
  ordinary tier's layout invariants (`ci.yml`; its expensive jobs skip `**/*.md` / `docs/**`-only
  changes, except
  the skill's generated `references/model-*.md`, which `skill-export.test.ts` diffs, and except the unit
  job, the ordinary E2E tier and the job that uploads their coverage, which run on every pull request
  because `codecov/project` is required — that skip is a **job** condition, decided once by the
  `preflight` job from the API's own file list, and never a trigger filter, for the reason in
  "What a merge waits for" below) and get their formatting verified (`format.yml`: Prettier + cargo fmt
  applied to a checkout, failing on the resulting diff and never pushing a fix back — the workflow header
  carries why a required check cannot coexist with a bot push);
- the document and configuration checks are `docs.yml`, which runs on **every** PR and push
  (`pnpm check:md` + `pnpm check:assets` + `pnpm check:gates` + `pnpm check:comments`, and on a pull
  request `pnpm check:pr-assumptions` as well — seconds, no install — and running unfiltered is what lets
  `pnpm check:assets` see a moved file the documents still name);
- the live-sync race harness is its own `race.yml` (three shards + a WebKit job), whose harness jobs run
  on **every PR except one that changes nothing the harness loads, and on the version-bump PR** — what
  that leaves out is below, beside the WebKit and Windows E2E jobs, which leave out the same — a `detect` job, which
  itself runs on every PR, diffs the changed paths against the base and compares the `version` field
  across the PR, since `paths-ignore:` on the trigger would skip the whole workflow, which reports no
  check run at all, and could not ask whether the version moved — and on demand via
  `gh workflow run race.yml --ref <branch>`;
- the tiering — where each tier runs, why the boundary is cut there, and how often the trigger fires —
  lives in `docs/{en,ja}/live-race-harness.md`, and `race.yml`, `ci.yml` and `post-merge.yml` point at
  that document instead of restating it;
- the third-party license gate and the platform Rust cache warming run post-merge (`post-merge.yml`; the
  warm build keeps the next release off a cold cache — rationale in the job header);
- license generation itself is the reusable `licenses.yml`, called by both `post-merge.yml` and
  `release.yml` (once per run, its artifact feeding both platform builds);
- the desktop installers build for a `vX.Y.Z` tag into a draft Release (`release.yml`) and the browser
  demo deploys to GitHub Pages when that draft is **published** (`pages.yml`, on `release: published`);
  `tag-release.yml` is what creates that tag.

**The frontend unit shards and the ordinary E2E shards each produce coverage for Codecov,
and ci.yml's `coverage` job uploads every report once they all exist** — under the flags `unit` and `e2e`,
which Codecov merges into one reading, with its statuses held until every upload has arrived;
the race jobs upload none — **and Codecov's own behaviour is configured in `.github/codecov.yml`**: the
service's defaults fail the `project` status on any decrease at all while the E2E half of the merged
figure is not reproducible to the line, so the threshold, the readings behind it and why `patch` stays at
its default are in that file and stated nowhere else.

**The `cargo test` jobs run on macOS and Windows** (`rust-macos`, `rust-windows`), not the cheaper Ubuntu runner: this crate is only
ever built on macos-26 and windows-latest, so those are the two it is tested on, and a Linux build would
need libwebkit2gtk from the Ubuntu mirror — the same sequential apt path every E2E job above avoids, on a
platform nothing else here compiles on. **They are what compiles `src-tauri` on a pull request**, and
`cargo check` would not cover it: it does not build `#[cfg(test)]`.

**They run only on a pull request that changes an input of theirs**: the crate, the urx-device submodule
its manifest takes by path and `.gitmodules`, the files outside the crate its sources read at compile
time, `ci.yml`, `package.json` and `pnpm-lock.yaml`, old names of renamed files included.
`scripts/rust-inputs.mjs` holds that list, and `preflight` hands it the pull request's file list and writes
the answer as `rust`, which the two jobs' conditions read; a change to the frontend alone leaves them out.
`pnpm build` writes `dist/`, which the crate embeds, and no Rust test reads what it holds. Every way of
failing to read the list runs them, as it runs everything else. A push to main gives them the same answer
as every other job, so on main they still run on every change to code that no pull request's run passed
on, and save the test cache there. What this leaves to a later run is a new Rust toolchain: the stable
release `cargo test` builds with is met on the next pull request that runs the jobs, which may be one
whose change has nothing to do with it. `post-merge.yml`'s `warm-cache` job builds the crate with the
toolchain of the day on a push to main that changes more than documentation, apart from the push of a
merge the auto-merge makes, which starts no workflow, and a run a newer push cancels.

**The WebKit and Windows E2E jobs (`e2e-webkit`, `e2e-windows`) run only on a pull request that changes a
file they load, and so do race.yml's two harness jobs.** Everything is such a file except documentation
(by the rule above), the files under `.github/` other than the asking workflow itself and the actions it
uses (`.github/actions/`), and the unit-test files, `src/**/*.test.ts` and the `*.test.mjs` files under `scripts/`; old
names of renamed files count as well. `scripts/browser-inputs.mjs` decides it, as an exclusion rather than
a list of what to watch for the reason `docs/{en,ja}/live-race-harness.md` gives, and is told which
workflow is asking: `preflight` writes its answer for `ci.yml` as `browser`, and race.yml's `detect` asks
it for `race.yml`. `pnpm test browser-inputs` reads what those jobs import and what the E2E tree names,
and fails on a file the exclusion leaves out; a `*.test-util.ts` is not left out, since the specs import
some. The ordinary E2E tier loads the same files and runs on every pull request regardless, since
`codecov/project` is computed from its reports. `code` stays the shell's own answer rather than the
script's, so a change to the script still runs the unit tests that hold it. A push to main gives the two
jobs the answer `code`, as it gives the Rust jobs.

**A push to main that changes code skips the jobs a documentation-only change skips when two markers say
it would only repeat a run: the tree it lands is one a pull request's run already passed on, and the Rust
test cache is saved on main for it.** `ci-required` leaves the first marker — an artifact named for the
tree the run checked out — once the run of a pull request that changed code has passed, its Rust jobs
left out or not, and on a push that changes code `preflight` asks `scripts/tested-tree.mjs` whether the
pushed tree has one. A pull request that left the Rust jobs out landed the Rust inputs its base already
had, so the tree such a marker lets through has Rust inputs the Rust jobs have passed on; the same holds for
the inputs of the WebKit and Windows E2E jobs. A
marker counts only for a merge commit, and only when a run on the merge's second parent — the pull
request that was merged — uploaded it: a merge onto a main that had not moved since that run, which
changes nothing the run did not test. The unit job, the ordinary E2E tier and the coverage upload run on
that push as on any other, so main's coverage — what a pull request's `codecov/project` is compared with
— is read on every commit.

**The skip also waits for the Rust test cache to be saved on main.** `rust-macos` and `rust-windows` are
the only jobs that save that cache, and a pull request restores it from main, so on main they do more
than repeat a run. `src-tauri/Cargo.lock`, `src-tauri/Cargo.toml`, `src-tauri/.cargo/config.toml` and
`ci.yml` itself key it, and `ci-required` leaves a second marker on a push whose two Rust jobs passed,
named for the content of those four files. The script lets a push skip only when the pushed commit's four
files have such a marker from a run on main as well, so a push that lands a content no run on main has
built runs everything — whether the change arrived in that push or in an earlier merge by auto-merge, which
starts no run on main. Both markers expire seven days after they are uploaded, and a push that skipped
the Rust jobs leaves no second marker: once the standing one has expired, the next push that changes code
runs everything and leaves a new one. The cache key also holds the runner's Rust toolchain, which none of
the four files states: after a toolchain release the cache is rebuilt by the next push that runs
everything. A commit or a marker list the script cannot read runs everything as well.

How third-party actions are pinned, and which Dependabot pull requests merge on their own and what those
merges leave unrun, is described above.

### What a merge waits for

The branch ruleset on `main` requires these status checks — `ci-required`, `docs-required`, `format`,
`race-required`, `auto-merge`, and Codecov's `codecov/project` — and `.github/required-checks.json` is
the only place that list is written down outside GitHub's own settings. Two properties of a skipped check
shape all of it: a required context that a trigger filter skips sits at "Expected" for good, so **every
pull-request workflow triggers unfiltered and every path-dependent skip is a job condition**; and a job
skipped because something it needed failed reports success, so **the two gates are `if: always()` jobs
that read what they waited for themselves** — wired with a bare `needs:`, a gate would be skipped by its
own failed dependency and the ruleset would read a red run as green. A gate also has to wait for *every*
job in its workflow, or a new job's failure blocks nothing. **A gate passes a job on two things together:
its result is `success`, and it wrote an output named `ran`**, which a step of the job writes on every
run. The result alone does not say that the job ran: a job cancelled before any runner took it — GitHub's
macOS arm64 queue does that under capacity limits — reaches `needs` with a result that is neither
`failure` nor `cancelled`, and an output is written only by a step on a runner. The verdict is one step
with no condition of its own, so it reads every job on every run and prints what it read; it accepts a
skip only for the jobs a run leaves out by design, and only when the answer of the job that decides the
run's scope that the skipped job's own condition reads says so. In `ci.yml` that is three answers of
`preflight`: `rust` for the two Rust jobs, `browser` for the WebKit and Windows E2E jobs, and `code` for
the Windows unit job.
**A job whose entries are different platforms is a job per platform, never a matrix**: a matrix
reaches `needs` as one result and one set of outputs for all of its entries, so an entry no runner took
is hidden behind one that passed; shards on one image stay a matrix, and a shard no runner took is not
seen by the gate while another shard passes. `pnpm check:gates` holds all of that from the
workflow side, and runs in both `preflight` and `docs.yml` so a change to either one's trigger is still
caught by the other. The ruleset itself it can only check with `--ruleset` from an admin's machine:
`permissions:` has no administration scope, so **no token available to CI can read a ruleset** — and
nothing here writes one either, so the manifest and the live rule are two hand-kept copies with
`pnpm check:gates --ruleset` as the only thing that compares them. **Until that command reports every one
of them, this section describes the manifest rather than the repository**, and the check that is missing
from the ruleset is one nothing objects to merging over.

**A job no runner took fails the gate, and a person starts it again.** The gate's log names it with
`ran=''` and a result other than `success` — GitHub writes `abandoned` there — and the run carries the
annotation that no hosted runner acquired the job; the macOS arm64 queue does that after waiting about a
quarter of an hour. Nothing re-runs it on its own. `gh run rerun <run id> --failed` starts the jobs that
did not pass again, with the gate that waits for them, and keeps the results of the jobs that passed;
`gh run list --branch <branch> --workflow ci.yml` (or `race.yml`) gives the run id. A run cancelled by a
newer push to the same pull request needs nothing: the newer push's run replaces it.

Two further properties decide what may be added here. **Nothing in CI writes to a pull request's
branch**; the same rule's other half — a push made with the repository's `GITHUB_TOKEN` starts no
workflow — is what `tag-release.yml` works around ("How a release fires" below). That is why `format.yml`
verifies rather than fixes, and it is the test any "CI fixes it for you" idea has to pass. And Codecov's
statuses report only once a pull request's uploads have arrived, which is the "sometimes reports" shape
the whole arrangement is built to keep out — so `codecov/project` is required only together with the
uploads it is computed from running on every pull request, a documentation-only one included, and a
failed upload failing the job that makes it on a pull request; `pnpm check:gates` holds the first half.
`codecov/patch` stays out of the list.

One thing nothing here can catch, because it is a repository setting rather than a file: **turning on a
merge queue breaks all of them at once** — a queued pull request runs on the `merge_group` event, which
no workflow here triggers on, so every required context goes missing on the branch the queue builds.
Adding that trigger is part of enabling the queue, not a follow-up. The ruleset has no bypass actor and
requires no approving review, so all of this gates the operator's own merges as well as everyone else's.

### Time bounds on jobs and fetches

**Every job carries a `timeout-minutes`, and every step that fetches from a host outside GitHub carries
one too**. Each is sized from the job's duration with several times the headroom, because a false timeout
on the release path costs far more than a slow one. `.github/actions/install-browsers` is the one place
that carries the reasoning and the message, and its header is the one place every external fetch's bound
is explained — pnpm setup and `pnpm install`, the Rust toolchain, cargo-about,
`cargo test` / `cargo build`, tauri-action, the Codecov upload and the Windows E2E job's
`playwright install` — so each of those steps carries a bare bound that points at it.

**`pnpm check:gates` holds both halves.** A job without a `timeout-minutes` of its own fails it, except
one that calls a reusable workflow (`uses:` on the job), which has no key for one and whose jobs are asked
in their own file. And a step that uses one of those actions or
`.github/actions/install-browsers`, or whose `run:` holds one of those commands, fails it without a
`timeout-minutes` of its own, and a step `uses:` of an action the checker classifies neither as such a
fetch nor as one whose fetches are GitHub's is refused until someone classifies it — the two lists are
`FETCHING_ACTIONS` and `GITHUB_ONLY_ACTIONS` in `scripts/check-merge-gates.mjs`. **A job's `container:`
image is pulled before any step exists**, so no step bound can reach that fetch: the job's own bound is
what stops a stalled pull, and the header says so too.

**Every Ubuntu E2E job runs inside the official Playwright image**: the system-library half of
`playwright install --with-deps webkit` is far more sequential .deb fetches than chromium's, so a
degraded Ubuntu mirror can stall it past a whole job, while pulling the image costs no more than the apt
path does when the mirror is healthy, so it costs nothing in time and takes the Ubuntu mirror out of the
picture entirely. **`e2e-windows` cannot**: GitHub's Windows runners take no `container:`, so it installs
Chromium with `playwright install`, which fetches no system libraries there, and `pnpm check:gates` holds
that command to a step bound like any other fetch. **No file in this repository writes the package counts
or the timings down** — they move with the browser build and with the runner image, so a copy drifts;
that action's header keeps the ratio and the bounds. The image is pinned by tag and digest on the
`FROM` line of `e2e/image/Dockerfile`, a file no job builds and that sits outside `.github/`, where Dependabot's docker update could not open its pull request: a tag alone can be moved on the
registry while every file here stays the same. `.github/actions/playwright-version` reads that line, fails
when the tag is not `v<version>-noble` for the Playwright the lockfile resolves or the line carries no
digest — a tag that names another Playwright means a browser build the installed Playwright does not
drive — and hands it to `container:` as a prior job's output, since `container:` is evaluated before any
step of its own job. Dependabot moves the `FROM` line and `@playwright/test` in one pull request.

**What makes webkit's install fatal and chromium's survivable is that apt is sequential** — the same
request count over a parallel client is a different risk, which is why `pnpm install` and cargo — both of
which fetch a comparable number of files, concurrently — run on the runner as they are.

### How a release fires

The version lives in `package.json` alone, and a version bump touches that one file in a pull request
that carries nothing else; merging that pull request is the release, and nothing else is (the rules a
bump follows are in `AGENTS.md` "Development"). The isolation is therefore not tidiness: it is what
makes the released commit the one the checks ran on, and it is why `race.yml`'s trigger carries a version clause at all.
What that clause decides on a version bump, and why it is kept, is in
[live-race-harness.md](live-race-harness.md) "Where each tier runs".

**When the bump's own checks go red on something already on main, the fix does not ride on the bump.** It
merges first as its own pull request, the bump is rebased onto it, and what was verified before the
rebase — the checks, and anything read for the pull request body — is taken again on the rebased tree.

`tag-release.yml` watches `ci.yml` finish on main; when that push moved `package.json`'s `version`, it
tags the tested commit `vX.Y.Z` and starts the installer build. Two things about it are load-bearing and
easy to undo by accident. It triggers on `workflow_run` rather than on the push, because the installers
are built from that tag and **a tag a published release points at cannot be moved afterwards** — so it
has to name a commit that already has a verdict. And it reaches `release.yml` with
`gh workflow run ... --ref <tag>` rather than letting its `push: tags:` trigger fire, because a tag
pushed with the repository's `GITHUB_TOKEN` starts no workflow and `workflow_dispatch` is the exception.

That is why `release.yml`'s `check-tag` gates on `GITHUB_REF_TYPE` being `tag` instead of on the event
name: a dispatch on a tag must mean what a tag push meant, while a dispatch on a branch stays the
packaging check that creates nothing. A green branch dispatch is therefore no statement about the
tag-shape gate: `check-tag` checks the repository out only when the ref is a tag, so on a branch the step
returns before `scripts/release-tag-shape.sh` is read, and the one run that takes a real tag through it
is the merge of a version bump. The job is a no-op on any push that did not move the version, refuses to
move a tag that already exists, and refuses to push one at all in a shape `check-tag` would decline — the
two read the same `scripts/release-tag-shape.sh`, and asking in front of the push is what keeps a bad
channel from costing an immovable tag.

The verdict `tag-release.yml` waits for is `ci.yml`'s run on main, and a run that skips the Rust, WebKit
and Windows jobs leaves them to the pull request's run ("Pull-request checks"). A version bump merged
onto a main that has not moved since its own run, with the Rust test cache saved on main for it, is
such a push.

### Recovering from an incomplete release

A published release takes no file afterwards, and the updater reads the `latest.json` of the
release marked Latest. A published release missing a platform therefore leaves that platform's
installed copies showing "Update check failed." for as long as it is Latest. Recovery comes
first, the fix after it:

1. **Put the updater back on a complete release.** Mark the last complete release Latest:
   `gh release edit <its tag> --latest`. Then
   `curl -sL https://github.com/semnil/urx-router/releases/latest/download/latest.json` shows
   that release's `version`, and `platforms` holds `darwin-aarch64`, `darwin-aarch64-app`,
   `windows-x86_64` and `windows-x86_64-nsis`.
2. **Do not re-run the release workflow for the published tag, and do not delete its release to
   start over.** `create-release` refuses a tag whose release is published, since that release
   cannot take the files. Once the release is deleted, a run on the same tag can create a draft
   again, but publishing that draft fails, so the tag can no longer be released.
3. **Ship the content as the next version**: a version-bump pull request for the next patch
   version, through the path above. Publish its draft once its run has finished green.

A run that is red and has published nothing needs none of this: nothing is on the Releases page
until both builds have succeeded, and a draft a stopped run left is titled `vX.Y.Z (incomplete)`,
so re-running the failed jobs is the recovery. The exception is
a fault in `release.yml` or in a script it runs: a re-run, and a new dispatch on the tag, both run
the tag's own copy of them, and the tag cannot be moved, so the fix merges to main and the next
version is released. The jobs hand
each other their binaries and bundles as artifacts kept for one day; after that, re-run all jobs.

### Browser demo (GitHub Pages)

Separate from the desktop app, a browser-only demo is published to GitHub Pages. `vite build --mode demo`
(`pnpm build:demo`, with `.env.demo` setting `VITE_DEMO=1`) builds it, and `.github/workflows/pages.yml`
publishes `dist` to Pages when a **release is published** (`release: published`) — not when its tag is cut.
The tag produces a draft Release that carries the installers, and the demo goes live with the same gesture
that ends that draft's review, so the demo and the installers never describe different versions. That
depends on a person publishing the draft: a publish performed from a workflow with the repository's
`GITHUB_TOKEN` triggers nothing, and the demo would simply not deploy. The release's run deploys nothing
itself: it dispatches `pages.yml` on `main` with the release's tag, and that run builds the tag and deploys it.
GitHub Pages reports a deployment of a tag's run as a success, and goes on serving the previous demo, when the
tag's commit has been deployed before. To deploy a release's demo again, dispatch `pages.yml` on `main` with its
`tag`. To check the demo bundle locally before a release, run `pnpm build:demo` then `pnpm preview` (serves
`dist` at `http://localhost:4173`). The demo has no native file IO, so the save / load dialogs and PNG / PDF
export are hidden from the toolbar (`src/core/env.ts`'s `DEMO` flag hides `[data-demo-hide]` elements) —
though a plan JSON can still be opened by dropping it on the window (the browser drag & drop path is not
demo-gated). In
their place the demo reveals `[data-demo-only]` controls: Share URL copies the plan as a `?plan=` deep link
(also placed in the address bar as a copy-by-hand fallback), and Download JSON downloads the plan document —
identical to a desktop save — so a plan built or opened in the demo carries over to the desktop app. The
`?plan=` payload is deflate-compressed (`"z"` + URL-safe base64, via the platform CompressionStream) so even
a full device capture stays inside GitHub Pages' ~8 KB URL limit; legacy uncompressed links keep decoding.
`decodePlanParam` in `src/core/plan.ts` tells the compressed form from the older uncompressed one by the
first character (`z` against the `e` an uncompressed document always starts with), and
`encode_plan_param` in the `urx-routing-planner` skill's `plan_tool.py` writes the form the app reads.
A normal (desktop) build eliminates that branch as dead code and keeps every feature, so distributed binaries
are unaffected. No test runs that branch either — the unit suite sees `DEMO` false and the E2E suite serves a
plain build — so the lines a change touches inside it show as uncovered on `codecov/patch`, which a merge does
not wait for; how to check the branch by hand is in [local-runs.md](local-runs.md), "Checking the demo
bundle". `vite.config.ts`'s relative `base: "./"` lets assets resolve under a sub-path.
The demo build carries the desktop webview's CSP as a `<meta>` element, first in `<head>`, because GitHub Pages
sets no response headers: `demoCsp` in `vite.config.ts` takes `security.csp` from `tauri.conf.json` and removes
the Tauri IPC endpoints from `connect-src`, which the demo has none of. A desktop
CSP with no IPC endpoint to remove stops the demo build (`scripts/demo-csp.test.mjs`).

### Auto-update

The desktop app checks for a newer release at startup (Preferences can turn the launch check off,
and offers a manual "Check now" that also reports the outcomes the launch check keeps silent — up
to date, or check failed). The Tauri updater / process plugins are registered
in `src-tauri/` on desktop only, and the frontend calls `plugin:updater|check` /
`plugin:updater|download_and_install` / `plugin:process|restart` directly from `src/core/platform.ts`, the
same way as the dialog calls (no added npm runtime dependency). When an update exists it shows a confirm
dialog, then downloads, installs, and restarts. The download carries a total deadline
(`UPDATE_DOWNLOAD_TIMEOUT_MS` in `platform.ts`), passed to the plugin as its request timeout — the update
a check returns carries none of its own, so a stalled download would otherwise never settle; a download
that outlives it fails and is reported like any other. An accepted update ends the app, so it asks the discard confirm first when the plan has unsaved edits (declining
installs nothing), and it takes the device link as holder `update` for the download and the relaunch: an
install accepted while another action holds the link is refused (`status.deviceLinkBusy`, on the Preferences
note for a manual check), and no device action can start while the bundle downloads. A failure after the accept names what failed and
why: the download or install (`status.updateInstallFailed`, with the cause), or the relaunch after an install
that succeeded (`status.updateRestartFailed`, which says to reopen the app). Browser / demo builds disable this via the `DEMO`
branch, which is eliminated as dead code.

Distribution rides on GitHub Releases. Enabling `bundle.createUpdaterArtifacts` in `tauri.conf.json` makes
`tauri-action` emit signed updater bundles, and `create-release` composes the `latest.json` from them, served
from the `https://github.com/semnil/urx-router/releases/latest/download/latest.json` endpoint listed under
`plugins.updater.endpoints`. Update bundles **require a minisign signature**, with a key pair separate from
macOS code signing.

Generate and register the signing key (one-time):

```sh
pnpm tauri signer generate -w ~/.tauri/urx-router-updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY --env release < ~/.tauri/urx-router-updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env release
```

- The printed **public key** is set in `plugins.updater.pubkey` in `tauri.conf.json` and committed — a
  public key is safe to commit.
- Keep the **private key** and its password out of git and register them as the `release` environment's
  secrets above (`release.yml` forwards them to `tauri-action` on a release tag). A release run without
  them fails at the bundle step, since the Tauri CLI refuses to bundle the updater artifacts without the
  key; only the packaging check, which turns those artifacts off, bundles without them.

### Use consent (license display and disclaimer)

Because the desktop app can write settings to a connected URX — overwriting its current state — consent to
that risk is collected in two places. The **installer** shows a license-agreement page from
`bundle.licenseFile` in `tauri.conf.json` (`src-tauri/LICENSE.txt`, which folds the device-control safety
notice, the trademark statement, and the full MIT text into one file); on Windows the NSIS installer renders
the plain text as is and the user must accept it to proceed. `LICENSE.txt` is kept to ASCII — no em
dash, no typographic quotes — because a bundler that re-encodes the license under the installer
language's code page fails for the one language whose code page lacks the character. The macOS `.dmg` is a drag-install with no
agreement page, so a **first-run consent gate** covers it: `src/ui/consent.ts` shows the same disclaimer in
a full-screen modal and, once accepted, records it in `localStorage` (`urx-disclaimer-accepted`) so it is
never shown again (no re-consent after an auto-update). Declining quits the app (`plugin:process|exit`). The
gate runs only on the desktop (`isTauri()`); the browser/demo never sees it. The headless launch actions
(`--self-test`, `--prepare-modified`) wait on the same consent: at a start with experimental mode on (they do not run
at any other), a profile that has not accepted it shows the gate,
logs `[self-test] waiting for first-run consent` (or `[prepare-modified] …`), and runs nothing until the gate is
accepted — they reach the device layer with nothing on screen to press, so the inert app does not hold them.
A file dropped on the window while the gate stands is not taken either: the drop target raises no advert and reads
nothing until the gate is answered (`initDropzone`'s `ready`), so no plan opens and no path joins the recent list
behind it. The file is dropped again once the gate is accepted.

### Issue auto-assignment

`.github/workflows/issue-auto-assign.yml` adds `semnil` to newly opened issues, preserving existing assignees. Permanent feedback entry points are excluded; edits and reopenings do not assign anyone. Its assignment job holds only `issues: write` and runs no repository code. Pull requests run `.github/tests/issue-auto-assign.test.cjs` with a read-only token. An issue created using `GITHUB_TOKEN` does not trigger another workflow; that creation request must include `assignees: [semnil]`.

## Third-party licenses

The web layer ships with no third-party runtime dependency — its two runtime dependencies are semnil's own:
urx-lcd-sim, whose typeface (IBM Plex Sans, SIL Open Font License 1.1) is listed by a fixed entry in
`src-tauri/about.hbs`, and urx-device's control package — but a distributed desktop build statically links
the Tauri runtime and its Rust crates (semnil's own `urx-device-transport` among them), which carry their own open-source licenses. None are
GPL/AGPL/LGPL — the set is permissive plus file-scoped weak-copyleft (MPL-2.0), all satisfied by
bundling their notices.

The notice file is generated from the Cargo dependency graph with
[`cargo-about`](https://github.com/EmbarkStudios/cargo-about):

```sh
cargo install cargo-about            # once (or: brew install cargo-about)
cd src-tauri && cargo about generate about.hbs -o THIRD_PARTY_LICENSES.html
```

`src-tauri/about.toml` lists the accepted SPDX ids, `src-tauri/about.hbs` is the output template, and
the generated `THIRD_PARTY_LICENSES.html` is git-ignored — regenerated for distribution. It is already
wired into CI as the reusable `licenses.yml` workflow, which runs `cargo about generate` and fails if a
dependency carries a license outside `about.toml`, so a dependency change can't silently drop a notice.
`post-merge.yml` calls it as that gate; `release.yml` calls it once and hands the result to both platform
builds as an artifact. Generating it once is safe because the output is host-independent — `about.toml`
declares no `targets`, so cargo-about keeps every target's crates whatever the runner is — and it avoids building
cargo-about from source on each one. The page
also ships inside the desktop app: `bundle.resources` packages it as a Tauri resource — and `tauri-build`
copies that resource at compile time, so even a bare `cargo build` of the crate needs the file present
(which is why the `warm-cache` job, which never bundles, writes a placeholder). The
`third_party_licenses` command reads it from the resource dir, and File → "Third-party licenses"
renders it as app DOM (the entry is desktop-only; a plain browser and the demo hide it):
`ui/licenses.ts` parses the page with DOMParser — an inert document, nothing executes — into
license families (name → text variants → their used-by crates) and rebuilds it with text nodes
only as a collapsed family index — one header row per family, each unfolding its texts — released
again on close.
Deliberately no iframe: in the real engine (WKWebView), a sandboxed subframe scrolls
through a separate scroller code path that reserves an unpainted classic-scrollbar gutter, draws
only a paint-only indicator with no thumb dragging, and colors that indicator by the app scheme
rather than the page it indicates. Rendered natively, the notice scrolls as part of the main frame
like every other surface and follows the app theme. The modal is informational, so a press outside
the box or Escape dismisses it through the shared `ui/dom.ts` wiring. The generated page keeps its
own paper colors and `color-scheme` declaration for standalone uses (the CI artifact, a direct
open); the app only reads it as data.
